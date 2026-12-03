import { StreamTransport } from "./tcp-frame-stream.js";
import { TcpFlow } from "./tcp-flow.js";
import { clientFlow } from "./tcp-client-flow.js";
import { ByteChannel, browserResetReason, type ByteStream } from "./tcp-byte-channel.js";
import { cancellable, deadline } from "./tcp-async.js";
import {
  DRAIN_MS,
  MAX_OPEN_BYTES,
  RelayConnectError,
  connectError,
  encodeOpenHeader,
  parseReply,
  record,
  type TcpStream,
  type TcpTarget,
} from "./tcp-protocol.js";

export interface WebTransportLike {
  readonly ready: Promise<void>;
  readonly closed: Promise<unknown>;
  createBidirectionalStream(): Promise<ByteStream>;
  close(info?: { closeCode: number; reason: string }): void;
}
export type WebTransportFactory = (
  url: string,
  options: {
    readonly serverCertificateHashes?: readonly {
      readonly algorithm: "sha-256";
      readonly value: ArrayBuffer;
    }[];
  },
) => WebTransportLike;
export class WebTransportAttemptError extends Error {
  constructor(readonly retryable: boolean) {
    super("WebTransport unavailable");
  }
}
export interface WebTransportAttempt {
  readonly opened: Promise<TcpStream>;
  readonly closed: Promise<void>;
}
interface ConnectOptions {
  readonly token: string;
  readonly target: TcpTarget;
  readonly signal: AbortSignal;
  readonly windowBytes: number;
}

const PROBE_MS = 3000;

interface SessionHost {
  readonly revocation: AbortSignal;
  discover(signal: AbortSignal): ReturnType<typeof discover>;
  construct: WebTransportFactory;
  retired(session: SharedSession): void;
  ownCleanup(receipt: Promise<void>, terminal?: boolean): void;
}
interface Lease {
  readonly session: SharedSession;
  /** Returns the reservation once. A failed open passes true: the session closes if idle. */
  release(closeIfIdle: boolean): void;
}

/**
 * Owns one WebTransport session shared by many connects. `state` only moves forward, through
 * `close()` and the end of creation. Reservations are taken synchronously when a connect
 * selects the session and are held until that connect fails or its connection closes.
 */
class SharedSession {
  private state: "creating" | "ready" | "closing" | "closed" = "creating";
  private reservations = 0;
  private transport: WebTransportLike | undefined;
  private readonly ending = new AbortController();
  /** The ready transport; rejects if creation fails or the session closes first. */
  readonly created: Promise<WebTransportLike>;
  constructor(private readonly host: SessionHost) {
    // Creation is shared, so no single caller's abort may end it. Each caller's wait is bounded
    // by that caller's own signal.
    this.created = this.create(
      AbortSignal.any([host.revocation, AbortSignal.timeout(PROBE_MS), this.ending.signal]),
    );
    host.ownCleanup(this.created.then(ignore, ignore), false);
  }
  get usable(): boolean {
    return this.state === "creating" || this.state === "ready";
  }
  /** Aborts when the session starts closing, for whatever reason. */
  get ended(): AbortSignal {
    return this.ending.signal;
  }
  reserve(): Lease {
    this.reservations++;
    let held = true;
    return {
      session: this,
      release: (closeIfIdle) => {
        if (!held) return;
        held = false;
        this.reservations--;
        if (closeIfIdle && !this.reservations) this.close();
      },
    };
  }
  /** The only close path. Later calls find the session already closing and do nothing. */
  close(): void {
    if (!this.usable) return;
    this.state = "closing";
    this.ending.abort(new RelayConnectError("ECONNRESET"));
    this.host.retired(this);
    const transport = this.transport;
    if (!transport) {
      this.state = "closed";
      return;
    }
    transport.close({ closeCode: 0, reason: "cleanup" });
    const settled = () => {
      this.state = "closed";
    };
    this.host.ownCleanup(transport.closed.then(settled, settled));
  }
  private async create(signal: AbortSignal): Promise<WebTransportLike> {
    try {
      const config = await this.host.discover(signal);
      signal.throwIfAborted();
      const transport = this.host.construct(config.url, config.options);
      this.transport = transport;
      void transport.closed.then(
        () => this.close(),
        () => this.close(),
      );
      await cancellable(transport.ready, signal);
      signal.throwIfAborted();
      this.state = "ready";
      return transport;
    } catch (error) {
      this.close();
      throw error;
    }
  }
}

export class WebTransportCarrier {
  private current: SharedSession | undefined;
  private readonly revocation = new AbortController();
  private readonly receipts = new Set<Promise<void>>();
  constructor(
    private readonly options: {
      readonly endpoint: string;
      readonly fetch: typeof fetch;
      readonly factory?: WebTransportFactory;
    },
  ) {}
  open(options: ConnectOptions): WebTransportAttempt {
    const completion = Promise.withResolvers<void>();
    const opened = this.connect(options, completion.resolve);
    return { opened, closed: completion.promise };
  }
  revoke(): void {
    this.revocation.abort(new RelayConnectError("EACCES"));
    this.current?.close();
  }
  async close(): Promise<void> {
    this.revoke();
    // Closing a session can register its cleanup while earlier receipts settle.
    let pending = Array.from(this.receipts);
    while (pending.length) {
      await Promise.all(pending);
      pending = Array.from(this.receipts);
    }
  }
  private async connect(options: ConnectOptions, finish: () => void): Promise<TcpStream> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new RelayConnectError("ENETUNREACH")), PROBE_MS);
    const signal = AbortSignal.any([options.signal, timeout.signal]);
    let lease: Lease | undefined;
    let channel: ByteChannel | undefined;
    let framed: StreamTransport | undefined;
    let admitted = false;
    let replied = false;
    try {
      lease = this.acquire(options.token);
      const transport = await cancellable(lease.session.created, signal);
      // The wait can settle just before an abort or a session close; never allocate after either.
      signal.throwIfAborted();
      lease.session.ended.throwIfAborted();
      const allocation = transport.createBidirectionalStream();
      this.ownLateStream(allocation, signal);
      const raw = await cancellable(allocation, signal);
      framed = new StreamTransport(raw, options.windowBytes, browserResetReason, transport.closed);
      channel = framed.channel;
      // An abort can land after the stream resolves and before this continuation runs. Recheck
      // here: the write below starts before `cancellable` looks at the signal.
      signal.throwIfAborted();
      // The probe deadline bounds carrier setup only. Once the header is handed off, the relay
      // owns the target dial, admission is ambiguous and this connect must never replay, so only
      // the caller's connect deadline applies.
      clearTimeout(timer);
      admitted = true;
      await cancellable(
        channel.writer.write(
          encodeOpenHeader({
            v: 1,
            token: options.token,
            ...options.target,
            window: options.windowBytes,
          }),
        ),
        options.signal,
      );
      const reply = parseReply(
        await cancellable(channel.header(MAX_OPEN_BYTES, true), options.signal),
      );
      replied = true;
      if (!reply.ok) {
        if (channel.bufferedBytes) throw new RelayConnectError("ECONNRESET");
        throw connectError(reply.code);
      }
      const flow = new TcpFlow(options.windowBytes, reply.window, framed);
      const client = clientFlow(flow, reply.remote, options.signal, lease.session.ended);
      // An open connection keeps its reservation; closing it leaves an idle session cached.
      const held = lease;
      this.ownCleanup(client.closed, false);
      void client.closed
        .finally(() => {
          held.release(false);
          finish();
        })
        .catch(() => {});
      void framed.readFrames(flow).catch(() => {});
      return client.stream;
    } catch (error) {
      if (framed) this.ownCleanup(framed.reset(3));
      // A final relay reply leaves a healthy session; any other failure closes it once idle.
      lease?.release(!replied);
      finish();
      if (options.signal.aborted) throw options.signal.reason;
      if (replied) throw error;
      throw new WebTransportAttemptError(!admitted);
    } finally {
      clearTimeout(timer);
    }
  }
  /** Selects the shared session, creating one if none is usable, and reserves it at once. */
  private acquire(token: string): Lease {
    if (this.revocation.signal.aborted) throw new RelayConnectError("EACCES");
    if (!this.current?.usable) this.current = new SharedSession(this.host(token));
    return this.current.reserve();
  }
  private host(token: string): SessionHost {
    return {
      revocation: this.revocation.signal,
      discover: (signal) => discover(this.options.endpoint, token, this.options.fetch, signal),
      construct: this.options.factory ?? browserFactory,
      retired: (session) => {
        if (this.current === session) this.current = undefined;
      },
      ownCleanup: (receipt, terminal) => this.ownCleanup(receipt, terminal),
    };
  }
  private ownCleanup(receipt: Promise<void>, terminal = true): void {
    const bounded = terminal ? deadline(receipt, DRAIN_MS) : receipt;
    this.receipts.add(bounded);
    void bounded.then(
      () => this.receipts.delete(bounded),
      () => {},
    );
  }
  private ownLateStream(promise: Promise<ByteStream>, signal: AbortSignal): void {
    void promise.then(
      (stream) => {
        if (!signal.aborted) return;
        this.ownCleanup(
          Promise.allSettled([
            stream.readable.cancel(browserResetReason(3)),
            stream.writable.abort(browserResetReason(3)),
          ]).then(() => {}),
        );
      },
      () => {},
    );
  }
}

async function discover(
  endpoint: string,
  token: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
) {
  const response = await cancellable(
    fetcher(`${endpoint}v1/tcp/session`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal,
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
    }),
    signal,
  );
  if (!response.ok) throw new WebTransportAttemptError(true);
  const body = await readDiscoveryBody(response, signal);
  const value: unknown = JSON.parse(body);
  if (!record(value) || value.v !== 1 || !record(value.webtransport))
    throw new WebTransportAttemptError(true);
  const url = value.webtransport.url;
  if (typeof url !== "string") throw new WebTransportAttemptError(true);
  const parsed = new URL(url);
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== "/v1/tcp/wt"
  )
    throw new WebTransportAttemptError(true);
  const hashes = value.webtransport.certificateHashes;
  if (hashes === undefined) return { url, options: {} };
  if (!Array.isArray(hashes) || !hashes.length || hashes.length !== 1)
    throw new WebTransportAttemptError(true);
  return { url, options: { serverCertificateHashes: hashes.map(parseHash) } };
}
async function readDiscoveryBody(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new WebTransportAttemptError(true);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await cancellable(reader.read(), signal);
      if (next.done) break;
      length += next.value.length;
      if (length > 8192) throw new WebTransportAttemptError(true);
      chunks.push(next.value);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function parseHash(value: unknown): { algorithm: "sha-256"; value: ArrayBuffer } {
  if (
    !record(value) ||
    value.algorithm !== "sha-256" ||
    typeof value.value !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(value.value)
  )
    throw new WebTransportAttemptError(true);
  const bytes = Uint8Array.from(atob(value.value.replace(/-/g, "+").replace(/_/g, "/")), (char) =>
    char.charCodeAt(0),
  );
  const canonical = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  if (bytes.length !== 32 || canonical !== value.value) throw new WebTransportAttemptError(true);
  return { algorithm: "sha-256", value: bytes.buffer };
}
function browserFactory(
  url: string,
  options: Parameters<WebTransportFactory>[1],
): WebTransportLike {
  if (typeof WebTransport !== "function") throw new WebTransportAttemptError(true);
  return new WebTransport(url, {
    serverCertificateHashes: options.serverCertificateHashes?.slice(),
  });
}
function ignore(): void {}

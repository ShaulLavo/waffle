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
  /**
   * `cooldown` is false when the attempt waited on a retired transport or lost a session to
   * idle expiry. Later connects still try WebTransport.
   */
  constructor(
    readonly retryable: boolean,
    readonly cooldown = true,
  ) {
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
const SESSION_IDLE_CODE = 2;

class SessionIdle extends RelayConnectError {}

class IdleSessionAttemptError extends WebTransportAttemptError {
  constructor() {
    super(true, false);
  }
}

function sessionCloseReason(info: unknown): RelayConnectError | undefined {
  if (typeof info !== "object" || info === null || !("closeCode" in info)) return;
  if (info.closeCode === SESSION_IDLE_CODE) return new SessionIdle("ECONNRESET");
}

interface SessionHost {
  readonly revocation: AbortSignal;
  discover(signal: AbortSignal): ReturnType<typeof discover>;
  construct: WebTransportFactory;
  retired(session: SharedSession): void;
  /** The retired transport still waiting for its stream aborts, if any. */
  closing(): Promise<void> | undefined;
  /** Records the one retired transport whose close waits on `handedOff`. */
  closeAfter(handedOff: Promise<void>): void;
  ownCleanup(receipt: Promise<void>, terminal?: boolean): void;
}
interface Lease {
  readonly session: SharedSession;
  /** Returns the reservation once. A failed open passes true: the session closes if idle. */
  release(closeIfIdle: boolean): void;
}

/**
 * Owns one WebTransport session shared by many connects. Reservations are taken synchronously
 * when a connect selects the session and are held until that connect fails or its connection
 * closes. `ended` is the session's only lifecycle state: once it aborts the session is retired
 * and the transport, whenever it exists, is closed exactly once.
 */
class SharedSession {
  private reservations = 0;
  private transport: WebTransportLike | undefined;
  private readonly ending = new AbortController();
  private readonly aborts = new Set<Promise<void>>();
  private waitingForRetired = false;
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
    return !this.ending.signal.aborted;
  }
  /** True when creation ended while it waited for the connector's retired transport. */
  get blockedByRetired(): boolean {
    return this.waitingForRetired;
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
  /** A stream abort that `shut` lets reach its sink before it closes the transport. */
  holdClose(handoff: Promise<void>): void {
    this.aborts.add(handoff);
    void handoff.then(ignore, ignore).then(() => this.aborts.delete(handoff));
  }
  /** The only close path. Later calls find the session already ended and do nothing. */
  close(reason?: RelayConnectError): void {
    if (this.ending.signal.aborted) return;
    this.ending.abort(reason ?? new RelayConnectError("ECONNRESET"));
    this.host.retired(this);
    if (this.transport) this.shut(this.transport);
  }
  private async create(signal: AbortSignal): Promise<WebTransportLike> {
    try {
      const config = await this.host.discover(signal);
      signal.throwIfAborted();
      // A connector keeps at most one retired transport open: a stream write that never settles
      // holds that transport, and this session waits for it within its probe deadline.
      const closing = this.host.closing();
      if (closing) {
        this.waitingForRetired = true;
        await cancellable(closing, signal);
        this.waitingForRetired = false;
      }
      signal.throwIfAborted();
      const transport = this.adopt(this.host.construct(config.url, config.options));
      // Even when the session already ended, `cancellable` observes readiness so a rejection of a
      // transport closed during adoption is handled.
      await cancellable(transport.ready, signal);
      signal.throwIfAborted();
      return transport;
    } catch (error) {
      this.close();
      throw error;
    }
  }
  /**
   * The factory can close or revoke the connector before it returns. A transport that arrives
   * after the session ended is shut here; otherwise `close()` shuts it. Either way, once.
   */
  private adopt(transport: WebTransportLike): WebTransportLike {
    this.transport = transport;
    void transport.closed.then(
      (info) => this.close(sessionCloseReason(info)),
      () => this.close(),
    );
    if (this.ending.signal.aborted) this.shut(transport);
    return transport;
  }
  /**
   * Closes the transport only once every stream abort already started has reached its sink.
   * Chromium needs that order: an abort with a write in flight waits for that write, and if the
   * WebTransport closed meanwhile, the late abort calls WebTransport::ResetStream on the released
   * connection, which Chromium does not handle (seen through 156). No timer bypasses that wait. An abort that never
   * reaches its sink leaves this transport open, and the next session waits for it before it
   * creates its own, so a connector never holds more than one. Callers waiting on cleanup are
   * bounded separately by `ownCleanup`'s deadline and see the debt. A failed `close()` stays
   * visible as unsettled cleanup; the transport's `closed` rejection is terminal.
   */
  private shut(transport: WebTransportLike): void {
    const handedOff = Promise.allSettled(Array.from(this.aborts)).then(ignore);
    this.host.closeAfter(handedOff);
    this.host.ownCleanup(
      handedOff.then(() => {
        transport.close({ closeCode: 0, reason: "cleanup" });
        return transport.closed.then(ignore, ignore);
      }),
    );
  }
}

export class WebTransportCarrier {
  private current: SharedSession | undefined;
  private closing: Promise<void> | undefined;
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
    const endProbe = () => clearTimeout(timer);
    try {
      return await this.connectOnSession(options, signal, endProbe, finish).catch(
        (error: unknown) => {
          if (!(error instanceof IdleSessionAttemptError)) throw error;
          options.signal.throwIfAborted();
          if (signal.aborted) throw error;
          // Retry once under the original probe deadline. Acquire still waits for retired cleanup.
          return this.connectOnSession(options, signal, endProbe, finish);
        },
      );
    } catch (error) {
      finish();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async connectOnSession(
    options: ConnectOptions,
    signal: AbortSignal,
    endProbe: () => void,
    finish: () => void,
  ): Promise<TcpStream> {
    let lease: Lease | undefined;
    let channel: ByteChannel | undefined;
    let framed: StreamTransport | undefined;
    let resetOnEnd: (() => void) | undefined;
    let admitted = false;
    let replied = false;
    try {
      lease = this.acquire(options.token);
      // Setup ends on the caller's abort, the probe deadline or the end of the session.
      const setup = AbortSignal.any([signal, lease.session.ended]);
      const transport = await cancellable(lease.session.created, setup);
      // Every wait can settle just before one of those lands; recheck after each.
      setup.throwIfAborted();
      const allocation = transport.createBidirectionalStream();
      this.ownLateStream(allocation, setup);
      const raw = await cancellable(allocation, setup);
      const session = lease.session;
      framed = new StreamTransport(
        raw,
        options.windowBytes,
        browserResetReason,
        transport.closed,
        (handoff) => session.holdClose(handoff),
      );
      // An opening stream resets in the same turn its session ends, as an open connection's flow
      // does, so the session sees its abort before it closes the transport.
      const opening = framed;
      resetOnEnd = () => void opening.reset(3).catch(ignore);
      session.ended.addEventListener("abort", resetOnEnd, { once: true });
      channel = framed.channel;
      setup.throwIfAborted();
      // The session learns of a transport close a microtask late; a stream that already errored
      // never received the header, so the attempt is still retryable.
      if (channel.writeFailed) throw new RelayConnectError("ECONNRESET");
      // The probe deadline bounds carrier setup only. Once the header is handed off, the relay
      // owns the target dial, admission is ambiguous and this connect must never replay, so only
      // the caller's connect deadline applies.
      endProbe();
      admitted = true;
      await cancellable(
        channel.write(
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
      // The reply wait can settle just before the caller aborts or the session ends; never
      // publish a connection either one already ended.
      options.signal.throwIfAborted();
      lease.session.ended.throwIfAborted();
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
      const sessionEnd: unknown = lease?.session.ended.reason;
      lease?.release(!replied);
      if (options.signal.aborted) throw options.signal.reason;
      if (replied) throw error;
      if (!admitted && sessionEnd instanceof SessionIdle) throw new IdleSessionAttemptError();
      // Waiting for this connector's own retired transport is local congestion, not a sign that
      // WebTransport is unavailable: only this attempt falls back.
      throw new WebTransportAttemptError(!admitted, !lease?.session.blockedByRetired);
    } finally {
      if (resetOnEnd) lease?.session.ended.removeEventListener("abort", resetOnEnd);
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
      closing: () => this.closing,
      closeAfter: (handedOff) => {
        this.closing = handedOff;
        void handedOff.then(() => {
          if (this.closing === handedOff) this.closing = undefined;
        });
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

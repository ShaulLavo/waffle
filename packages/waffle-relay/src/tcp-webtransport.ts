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
interface Session {
  readonly transport: WebTransportLike;
  readonly ended: AbortController;
  readonly clients: Set<{ closed: Promise<void> }>;
  /** Connects that hold this session but have no open reply yet. */
  opening: number;
}
interface ConnectOptions {
  readonly token: string;
  readonly target: TcpTarget;
  readonly signal: AbortSignal;
  readonly windowBytes: number;
}

const PROBE_MS = 3000;

export class WebTransportCarrier {
  private session: Session | undefined;
  private pending: Promise<Session> | undefined;
  private revoked = false;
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
    this.revoked = true;
    this.revocation.abort(new RelayConnectError("EACCES"));
    if (this.session) this.dropSession(this.session);
  }
  async close(): Promise<void> {
    this.revoke();
    await this.pending?.catch(() => {});
    await Promise.all(Array.from(this.receipts));
  }
  private async connect(options: ConnectOptions, finish: () => void): Promise<TcpStream> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new RelayConnectError("ENETUNREACH")), PROBE_MS);
    const signal = AbortSignal.any([options.signal, timeout.signal]);
    let session: Session | undefined;
    // The session is reserved when it is selected, so another connect's cleanup cannot close it
    // in the gap before this one resumes.
    const reservation = this.reserveSession(options.token);
    let holding = false;
    const release = (closeIfIdle: boolean) => {
      if (holding) this.returnReservation(session!, closeIfIdle);
      holding = false;
    };
    let channel: ByteChannel | undefined;
    let framed: StreamTransport | undefined;
    let admitted = false;
    let replied = false;
    try {
      session = await cancellable(reservation, signal);
      holding = true;
      const allocation = session.transport.createBidirectionalStream();
      this.ownLateStream(allocation, signal);
      const raw = await cancellable(allocation, signal);
      framed = new StreamTransport(
        raw,
        options.windowBytes,
        browserResetReason,
        session.transport.closed,
      );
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
      const client = clientFlow(flow, reply.remote, options.signal, session.ended.signal);
      session.clients.add(client);
      release(false);
      this.ownCleanup(client.closed, false);
      void client.closed
        .finally(() => {
          session?.clients.delete(client);
          finish();
        })
        .catch(() => {});
      void framed.readFrames(flow).catch(() => {});
      return client.stream;
    } catch (error) {
      if (framed) this.ownCleanup(framed.reset(3));
      // A final relay reply leaves a healthy session; any other failure closes it once idle.
      release(!replied);
      // An abort can beat a reservation that still lands later; return that one the same way.
      if (!session)
        void reservation.then(
          (late) => this.returnReservation(late, true),
          () => {},
        );
      finish();
      if (options.signal.aborted) throw options.signal.reason;
      if (replied) throw error;
      throw new WebTransportAttemptError(!admitted);
    } finally {
      clearTimeout(timer);
    }
  }
  /** Selects a session and reserves it in the same step: synchronously for a live cached
   * session, or in the shared creation's own resolution reaction. */
  private reserveSession(token: string): Promise<Session> {
    if (this.revoked) return Promise.reject(new RelayConnectError("EACCES"));
    const cached = this.session;
    if (!this.pending && cached && !cached.ended.signal.aborted) {
      cached.opening++;
      return Promise.resolve(cached);
    }
    // Creation is shared, so no single caller's abort may end it. It has its own probe deadline,
    // and each caller's wait is bounded by that caller's signal.
    this.pending ??= this.createSession(
      token,
      AbortSignal.any([this.revocation.signal, AbortSignal.timeout(PROBE_MS)]),
    ).finally(() => {
      this.pending = undefined;
    });
    return this.pending.then(reserve);
  }
  private async createSession(token: string, signal: AbortSignal): Promise<Session> {
    const config = await discover(this.options.endpoint, token, this.options.fetch, signal);
    signal.throwIfAborted();
    const transport = (this.options.factory ?? browserFactory)(config.url, config.options);
    const session: Session = {
      transport,
      ended: new AbortController(),
      clients: new Set(),
      opening: 0,
    };
    this.session = session;
    void transport.closed.then(
      () => this.lost(session),
      () => this.lost(session),
    );
    try {
      await cancellable(transport.ready, signal);
      signal.throwIfAborted();
      if (this.revoked) throw new RelayConnectError("EACCES");
      return session;
    } catch (error) {
      this.dropSession(session);
      throw error;
    }
  }
  /** The one place a reservation is returned. A failed open closes the session when that left it
   * with no reserved or open connects; an ended session is never closed twice. */
  private returnReservation(session: Session, closeIfIdle: boolean): void {
    session.opening--;
    if (!closeIfIdle || session.opening || session.clients.size) return;
    if (session.ended.signal.aborted) return;
    this.dropSession(session);
  }
  private lost(session: Session): void {
    session.ended.abort(new RelayConnectError("ECONNRESET"));
    if (this.session === session) this.session = undefined;
  }
  private dropSession(session: Session): void {
    this.lost(session);
    session.transport.close({ closeCode: 0, reason: "cleanup" });
    this.ownCleanup(
      session.transport.closed.then(
        () => {},
        () => {},
      ),
    );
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
function reserve(session: Session): Session {
  session.opening++;
  return session;
}

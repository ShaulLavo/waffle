// Page-owned Wisp 2.x client implementing NetConnect (ADR 006, external-proxy profile).
// Waffle core never imports this module; a page passes `createWispConnector(...).connect`
// to RuntimeNetwork.createHelper or createPreview1Network.
import {
  NetConnectError,
  type NetConnect,
  type NetConnectErrorCode,
  type NetOutboundStream,
  type NetOutboundTarget,
} from "./outbound.js";
import type { PeerAddr } from "./protocol.js";

export interface WispCredentials {
  readonly username: string;
  readonly password: string;
}

export interface WispLimits {
  /** Unread bytes buffered per stream before it fails with receive overflow. */
  readonly receiveBytes?: number;
  /** Largest DATA payload sent per packet; credits are packets, so this bounds bytes. */
  readonly packetBytes?: number;
  /** Most upload credits honored per stream, whatever the server grants. */
  readonly credits?: number;
  /** Largest WebSocket message accepted before parsing. */
  readonly messageBytes?: number;
  /** Concurrent streams per session. */
  readonly streams?: number;
  /** Deadline for the WebSocket open and Wisp handshake. */
  readonly handshakeMs?: number;
}

export type WispDiagnostic =
  | { readonly type: "session-open"; readonly generation: number }
  | { readonly type: "session-lost"; readonly generation: number; readonly reason: string }
  | {
      readonly type: "stream-closed";
      readonly host: string;
      readonly port: number;
      readonly reason: number;
    }
  | {
      readonly type: "receive-overflow";
      readonly host: string;
      readonly port: number;
      readonly bytes: number;
    };

export interface WispConnectorOptions {
  /** Wisp endpoint, ending in "/". */
  readonly url: string;
  /** Host-owned authentication source, called once per session. */
  readonly credentials?: () => WispCredentials | Promise<WispCredentials>;
  readonly limits?: WispLimits;
  readonly onDiagnostic?: (event: WispDiagnostic) => void;
  /** Injected for non-browser hosts; defaults to the global WebSocket. */
  readonly WebSocket?: typeof WebSocket;
}

export interface WispConnector {
  readonly connect: NetConnect;
  /** Closes the session and resets every stream. Idempotent. */
  dispose(): void;
}

const CONNECT = 1;
const DATA = 2;
const CONTINUE = 3;
const CLOSE = 4;
const INFO = 5;
const PASSWORD_EXTENSION = 2;
const VOLUNTARY = 2;
const CLIENT_OVERFLOW = 0x81;
const HEADER = 5;
const encoder = new TextEncoder();

const CLOSE_CODES: Readonly<Record<number, NetConnectErrorCode>> = {
  0x03: "ECONNRESET",
  0x41: "EHOSTUNREACH",
  0x42: "EHOSTUNREACH",
  0x43: "ETIMEDOUT",
  0x44: "ECONNREFUSED",
  0x47: "ETIMEDOUT",
  0x48: "EACCES",
  0x49: "ECONNREFUSED",
  0xc0: "EACCES",
  0xc1: "EACCES",
  0xc2: "EACCES",
};

function packet(type: number, stream: number, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(HEADER + body.length);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, type);
  view.setUint32(1, stream, true);
  bytes.set(body, HEADER);
  return bytes;
}

function closeError(reason: number, target: NetOutboundTarget): NetConnectError {
  const code = CLOSE_CODES[reason] ?? "ECONNRESET";
  return new NetConnectError(
    code,
    `wisp close 0x${reason.toString(16)} ${target.host}:${target.port}`,
  );
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** Logical peer identity for a numeric target the server dials as given; hostnames have none. */
function numericPeer(target: NetOutboundTarget): PeerAddr | null {
  if (IPV4.test(target.host)) return { address: target.host, family: "IPv4", port: target.port };
  if (!target.host.includes(":") || !/^[\da-fA-F:.]+$/.test(target.host)) return null;
  try {
    const address = new URL(`http://[${target.host}]/`).hostname.slice(1, -1);
    return { address, family: "IPv6", port: target.port };
  } catch {
    return null;
  }
}

class WispStream {
  private chunks: Uint8Array[] = [];
  private queued = 0;
  private pulling: (() => void) | undefined;
  private credits: number;
  private creditWake: (() => void) | undefined;
  /** Set once the stream leaves its session; later writes reject with it. */
  private ended: Error | undefined;
  /** Peer FIN: the readable closes after buffered bytes drain. */
  private eof = false;
  private errored = false;
  /** Reader cancelled during final close: drop input, keep draining writes. */
  private discarding = false;
  private readController!: ReadableStreamDefaultController<Uint8Array>;
  readonly outbound: NetOutboundStream;

  constructor(
    private readonly session: Session,
    readonly id: number,
    readonly target: NetOutboundTarget,
  ) {
    this.credits = session.initialCredits;
    const readable = new ReadableStream<Uint8Array>(
      {
        start: (controller) => void (this.readController = controller),
        pull: () => this.pull(),
        cancel: () => this.discard(),
      },
      { highWaterMark: 0 },
    );
    const writable = new WritableStream<Uint8Array>(
      { write: (chunk) => this.write(chunk), close: () => this.close(), abort: () => this.close() },
      { highWaterMark: 1 },
    );
    this.outbound = { readable, writable, remote: numericPeer(target) };
  }

  /** Pre-enqueue bound: an over-limit payload fails the stream before it is retained. */
  receive(bytes: Uint8Array): void {
    if (this.ended || this.discarding) return;
    const total = this.queued + bytes.length;
    if (total > this.session.limits.receiveBytes) {
      this.session.diagnostic({ type: "receive-overflow", ...this.target, bytes: total });
      this.session.close(this, CLIENT_OVERFLOW);
      const { host, port } = this.target;
      return this.fail(new NetConnectError("ECONNRESET", `wisp receive overflow ${host}:${port}`));
    }
    this.chunks.push(bytes);
    this.queued = total;
    this.wake();
  }

  /**
   * Grant counting for Epoxy 9cde724: each CONTINUE follows exactly floor(0.9 × buffer) + 1 server
   * reads, so the stream may send buffer + grants × that many packets in total and never overruns
   * the server's channel. The CONTINUE value itself is not used: Epoxy's counter is racy and a
   * refreshed value ignores DATA in flight. See ADR-006 profile (d).
   */
  grant(_value: number): void {
    const initial = this.session.initialCredits;
    this.credits += Math.floor(initial * 0.9) + 1;
    this.credits = Math.min(this.credits, initial);
    this.wake();
  }

  /** Server CLOSE. Epoxy sends Voluntary after the destination's FIN and a complete copy. */
  closed(reason: number): void {
    this.session.diagnostic({ type: "stream-closed", ...this.target, reason });
    if (reason !== VOLUNTARY) return this.fail(closeError(reason, this.target));
    this.detach(new NetConnectError("ECONNRESET", "wisp stream closed by peer"));
    this.eof = true;
    this.wake();
  }

  fail(error: Error): void {
    if (this.errored) return;
    this.errored = true;
    this.detach(error);
    this.chunks = [];
    this.queued = 0;
    this.readController.error(error);
    this.wake();
  }

  /** Guest close or reset: discard unread input and send CLOSE once. */
  private close(): void {
    if (this.ended) return;
    this.session.close(this, VOLUNTARY);
    this.detach(new NetConnectError("ECONNRESET", "wisp stream closed locally"));
    this.chunks = [];
    this.queued = 0;
    this.wake();
  }

  /** Reader cancel discards input only; CLOSE waits for the writable so queued bytes still go out. */
  private discard(): void {
    this.discarding = true;
    this.chunks = [];
    this.queued = 0;
    this.wake();
  }

  private detach(reason: Error): void {
    this.ended ??= reason;
    this.session.forget(this);
  }

  private async pull(): Promise<void> {
    while (this.chunks.length === 0 && !this.eof && !this.ended && !this.discarding)
      await new Promise<void>((resolve) => (this.pulling = resolve));
    if (this.errored) return;
    const chunk = this.chunks.shift();
    if (chunk) {
      this.queued -= chunk.length;
      return this.readController.enqueue(chunk);
    }
    if (this.eof) this.readController.close();
  }

  private wake(): void {
    const pull = this.pulling;
    const credit = this.creditWake;
    this.pulling = this.creditWake = undefined;
    pull?.();
    credit?.();
  }

  private async write(chunk: Uint8Array): Promise<void> {
    for (let at = 0; at < chunk.length;) {
      if (this.ended) throw this.ended;
      if (this.credits === 0) {
        await new Promise<void>((resolve) => (this.creditWake = resolve));
        continue;
      }
      const size = Math.min(this.session.limits.packetBytes, chunk.length - at);
      this.credits--;
      this.session.send(packet(DATA, this.id, chunk.subarray(at, at + size)));
      at += size;
    }
  }
}

type ResolvedLimits = Required<WispLimits>;

class Session {
  private readonly streams = new Map<number, WispStream>();
  private nextId = 1;
  private dead = false;
  initialCredits = 0;
  readonly ready: Promise<void>;
  private settle!: { resolve: () => void; reject: (error: Error) => void };
  private handshake: "info" | "continue" | "open" = "info";
  private readonly deadline: ReturnType<typeof setTimeout>;

  constructor(
    private readonly ws: WebSocket,
    readonly generation: number,
    readonly limits: ResolvedLimits,
    private readonly credentials: WispCredentials | undefined,
    readonly diagnostic: (event: WispDiagnostic) => void,
    private readonly retire: (session: Session) => void,
  ) {
    this.ready = new Promise((resolve, reject) => (this.settle = { resolve, reject }));
    this.ready.catch(() => {});
    ws.binaryType = "arraybuffer";
    ws.onmessage = (event) => this.message(event.data);
    ws.onclose = (event) => this.lose(`websocket closed ${event.code}`);
    ws.onerror = () => this.lose("websocket error");
    this.deadline = setTimeout(
      () => this.lose("handshake timeout", "ETIMEDOUT"),
      limits.handshakeMs,
    );
  }

  open(target: NetOutboundTarget): NetOutboundStream {
    if (this.dead) throw new NetConnectError("ENETUNREACH", "wisp session lost");
    if (this.streams.size >= this.limits.streams)
      throw new NetConnectError("ECONNREFUSED", "wisp stream limit reached");
    if (this.nextId > 0xffff_ffff)
      throw new NetConnectError("ENETUNREACH", "wisp stream ids exhausted");
    const stream = new WispStream(this, this.nextId++, target);
    this.streams.set(stream.id, stream);
    const host = encoder.encode(target.host);
    const body = new Uint8Array(3 + host.length);
    body[0] = 1;
    new DataView(body.buffer).setUint16(1, target.port, true);
    body.set(host, 3);
    this.send(packet(CONNECT, stream.id, body));
    return stream.outbound;
  }

  send(bytes: Uint8Array<ArrayBuffer>): void {
    if (!this.dead) this.ws.send(bytes);
  }

  close(stream: WispStream, reason: number): void {
    if (!this.forget(stream)) return;
    this.send(packet(CLOSE, stream.id, Uint8Array.of(reason)));
  }

  forget(stream: WispStream): boolean {
    if (this.streams.get(stream.id) !== stream) return false;
    this.streams.delete(stream.id);
    return true;
  }

  private message(data: unknown): void {
    if (this.dead) return;
    if (!(data instanceof ArrayBuffer)) return this.lose("non-binary message");
    if (data.byteLength > this.limits.messageBytes) return this.lose("oversized message");
    if (data.byteLength < HEADER) return this.lose("short packet");
    const view = new DataView(data);
    const type = view.getUint8(0);
    const id = view.getUint32(1, true);
    const body = new Uint8Array(data, HEADER);
    if (this.handshake !== "open") return this.handshakeMessage(type, id, body);
    if (type === DATA) return this.streams.get(id)?.receive(body);
    if (type === CONTINUE && body.length === 4)
      return this.streams.get(id)?.grant(new DataView(data).getUint32(HEADER, true));
    if (type === CLOSE && body.length === 1) return this.closeMessage(id, body[0]!);
    this.lose(`unexpected packet ${type}`);
  }

  private closeMessage(id: number, reason: number): void {
    if (id === 0) return this.lose(`server closed session 0x${reason.toString(16)}`);
    this.streams.get(id)?.closed(reason);
  }

  private handshakeMessage(type: number, id: number, body: Uint8Array): void {
    if (type === CLOSE && id === 0 && body.length === 1) {
      const code = CLOSE_CODES[body[0]!] ?? "ECONNRESET";
      return this.lose(`handshake rejected 0x${body[0]!.toString(16)}`, code);
    }
    if (this.handshake === "info" && type === INFO && id === 0) return this.info(body);
    if (this.handshake === "continue" && type === CONTINUE && id === 0 && body.length === 4) {
      this.initialCredits = Math.min(
        new DataView(body.buffer, body.byteOffset).getUint32(0, true),
        this.limits.credits,
      );
      this.handshake = "open";
      clearTimeout(this.deadline);
      this.diagnostic({ type: "session-open", generation: this.generation });
      return this.settle.resolve();
    }
    this.lose("handshake protocol violation");
  }

  /** Server INFO: version and extensions. Reply with our INFO, adding password auth when offered. */
  private info(body: Uint8Array): void {
    if (body.length < 2 || body[0] !== 2) return this.lose("unsupported wisp version");
    let passwordOffered = false;
    let required = false;
    const view = new DataView(body.buffer, body.byteOffset, body.length);
    for (let at = 2; at + 5 <= body.length;) {
      const ext = body[at]!;
      const length = view.getUint32(at + 1, true);
      if (at + 5 + length > body.length) return this.lose("truncated extension");
      if (ext === PASSWORD_EXTENSION) {
        passwordOffered = true;
        required = length > 0 && body[at + 5] !== 0;
      }
      at += 5 + length;
    }
    if (required && !this.credentials) return this.lose("server requires credentials", "EACCES");
    if (this.credentials && !passwordOffered)
      return this.lose("server does not offer password authentication", "EACCES");
    const extensions = this.credentials ? passwordExtension(this.credentials) : new Uint8Array();
    const reply = new Uint8Array(2 + extensions.length);
    reply[0] = 2;
    reply[1] = 0;
    reply.set(extensions, 2);
    this.handshake = "continue";
    this.ws.send(packet(INFO, 0, reply));
  }

  lose(reason: string, code: NetConnectErrorCode = "ECONNRESET"): void {
    if (this.dead) return;
    this.dead = true;
    clearTimeout(this.deadline);
    this.ws.onmessage = this.ws.onclose = this.ws.onerror = null;
    if (this.ws.readyState <= 1) this.ws.close(1000);
    this.retire(this);
    this.diagnostic({ type: "session-lost", generation: this.generation, reason });
    this.settle.reject(
      new NetConnectError(this.handshake === "open" ? code : opening(code), reason),
    );
    const error = new NetConnectError("ECONNRESET", `wisp session lost: ${reason}`);
    for (const stream of Array.from(this.streams.values())) stream.fail(error);
    this.streams.clear();
  }
}

function opening(code: NetConnectErrorCode): NetConnectErrorCode {
  return code === "ECONNRESET" ? "ENETUNREACH" : code;
}

function passwordExtension(credentials: WispCredentials): Uint8Array {
  const user = encoder.encode(credentials.username);
  const password = encoder.encode(credentials.password);
  if (user.length === 0 || user.length > 255)
    throw new NetConnectError("EACCES", "invalid wisp username");
  const payload = 1 + user.length + password.length;
  const bytes = new Uint8Array(5 + payload);
  bytes[0] = PASSWORD_EXTENSION;
  new DataView(bytes.buffer).setUint32(1, payload, true);
  bytes[5] = user.length;
  bytes.set(user, 6);
  bytes.set(password, 6 + user.length);
  return bytes;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function createWispConnector(options: WispConnectorOptions): WispConnector {
  const url = new URL(options.url);
  if (!url.pathname.endsWith("/") || (url.protocol !== "wss:" && url.protocol !== "ws:"))
    throw new TypeError("Wisp URL must be ws(s) and end with '/'");
  const Socket = options.WebSocket ?? globalThis.WebSocket;
  const limits: ResolvedLimits = {
    receiveBytes: 4 << 20,
    packetBytes: 32 << 10,
    credits: 128,
    messageBytes: 256 << 10,
    streams: 128,
    handshakeMs: 15_000,
    ...options.limits,
  };
  if (limits.packetBytes + HEADER > limits.messageBytes)
    throw new TypeError("Wisp packetBytes exceed messageBytes");
  const diagnostic = (event: WispDiagnostic) => {
    try {
      options.onDiagnostic?.(event);
    } catch {}
  };
  let current: Session | undefined;
  let generation = 0;
  let disposed = false;

  const session = async (): Promise<Session> => {
    if (current) return current;
    const credentials = await options.credentials?.();
    if (disposed) throw new NetConnectError("ENETUNREACH", "wisp connector disposed");
    if (current) return current;
    const created = new Session(
      new Socket(url.href, ["wisp-v2"]),
      ++generation,
      limits,
      credentials,
      diagnostic,
      (lost) => void (current === lost && (current = undefined)),
    );
    current = created;
    return created;
  };

  const connect: NetConnect = async (target, signal) => {
    if (disposed) throw new NetConnectError("ENETUNREACH", "wisp connector disposed");
    const live = await abortable(session(), signal);
    await abortable(live.ready, signal);
    signal.throwIfAborted();
    // Relay admission only: Epoxy offers no stream-open confirmation, so destination
    // failures arrive later as stream errors (external-proxy profile, optimistic open).
    return live.open(target);
  };

  return {
    connect,
    dispose() {
      if (disposed) return;
      disposed = true;
      current?.lose("connector disposed");
    },
  };
}

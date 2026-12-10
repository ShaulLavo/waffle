// One UDP association over `GET /v1/udp` (ADR 008): one WebSocket per guest UDP socket. Loaded on
// the first datagram open.
import { RelayConnectError, TcpFailure } from "./tcp-protocol.js";
import { browserWebSocket, type ClientWebSocket } from "./tcp-websocket.js";
import {
  MAX_MESSAGE_BYTES,
  encodeDatagram,
  parseInbound,
  parseUdpReply,
  type UdpFamily,
  type UdpPeer,
  type UdpTarget,
} from "./udp-protocol.js";

/** Buffered carrier bytes above which `trySend` refuses until `writable()` settles. */
export const HIGH_WATER_BYTES = 262144;
/** How often `writable()` looks at the carrier's buffered amount; browsers have no drain event. */
const DRAIN_POLL_MS = 10;
const NORMAL_CLOSE = 1000;
const PROTOCOL_CLOSE = 1008;
const MAX_OPEN_BYTES = 8192;
/** How long a requested close may wait for the carrier before a native adapter terminates it. */
const CLOSE_WAIT_MS = 5000;

/** One outbound UDP association: datagrams to many peers, replies only from peers it leased. */
export interface UdpAssociation {
  /** Sends one datagram, or returns false while the carrier is over its buffered threshold. */
  trySend(target: UdpTarget, bytes: Uint8Array): boolean;
  /** Settles when send capacity returns or the association closes. */
  writable(): Promise<void>;
  /** Hands each received datagram over synchronously. */
  onDatagram(handler: (from: UdpPeer, bytes: Uint8Array) => void): void;
  /** Settles with the failure that closed the association, or undefined on a clean close. */
  readonly closed: Promise<RelayConnectError | undefined>;
  close(): void;
}

export interface UdpOpenOptions {
  readonly endpoint: string;
  readonly factory?: (url: string) => ClientWebSocket;
  readonly token: string;
  readonly family: UdpFamily;
  readonly signal: AbortSignal;
}

/**
 * Opens the association. `opened` resolves after the relay's success reply, or rejects with the
 * refusal's code, `ENETUNREACH` for a lost carrier, or the signal's reason. Aborting after the open
 * closes the association with `ECONNRESET`. `finished` settles once the carrier itself is gone.
 */
export function openAssociation(options: UdpOpenOptions): {
  opened: Promise<UdpAssociation>;
  finished: Promise<void>;
} {
  const association = new WebSocketAssociation(options);
  return {
    opened: association.opened.promise,
    finished: association.finished.promise,
  };
}

type Phase = "opening" | "open" | "closed";

class WebSocketAssociation implements UdpAssociation {
  readonly opened = Promise.withResolvers<UdpAssociation>();
  readonly finished = Promise.withResolvers<void>();
  readonly #ended = Promise.withResolvers<RelayConnectError | undefined>();
  readonly closed = this.#ended.promise;
  readonly #ws: ClientWebSocket;
  readonly #detach: () => void;
  readonly #signal: AbortSignal;
  readonly #family: UdpFamily;
  #phase: Phase = "opening";
  #handler: ((from: UdpPeer, bytes: Uint8Array) => void) | undefined;
  #closing = false;
  #terminate: ReturnType<typeof setTimeout> | undefined;

  constructor(options: UdpOpenOptions) {
    this.#signal = options.signal;
    this.#family = options.family;
    this.#ws = (options.factory ?? browserWebSocket)(options.endpoint);
    const open = JSON.stringify({
      v: 1,
      token: options.token,
      family: options.family,
    });
    this.#detach = this.#ws.listen({
      open: () => this.#sendOpen(open),
      message: (data) => this.#message(data),
      close: (code) => this.#end(code),
      error: () => this.#fail(new RelayConnectError(this.#lostCode())),
    });
    this.#signal.addEventListener("abort", this.#abort, { once: true });
    if (this.#signal.aborted) this.#abort();
  }

  trySend(target: UdpTarget, bytes: Uint8Array): boolean {
    if (this.#phase !== "open") throw new RelayConnectError("ECONNRESET");
    const frame = encodeDatagram(this.#family, target, bytes);
    if (this.#ws.bufferedAmount > HIGH_WATER_BYTES) return false;
    const sent = this.#ws.send(frame);
    if (sent) void sent.catch(() => this.#fail(new RelayConnectError("ECONNRESET")));
    return true;
  }

  async writable(): Promise<void> {
    while (this.#phase === "open" && this.#ws.bufferedAmount > HIGH_WATER_BYTES)
      await new Promise((resolve) => setTimeout(resolve, DRAIN_POLL_MS));
  }

  onDatagram(handler: (from: UdpPeer, bytes: Uint8Array) => void): void {
    this.#handler = handler;
  }

  close(): void {
    this.#closeWith(NORMAL_CLOSE, undefined);
  }

  readonly #abort = () => {
    if (this.#phase === "opening") this.opened.reject(this.#signal.reason);
    this.#closeWith(NORMAL_CLOSE, new RelayConnectError("ECONNRESET"));
  };

  #sendOpen(text: string): void {
    if (this.#phase !== "opening") return;
    if (new TextEncoder().encode(text).length > MAX_OPEN_BYTES) {
      this.#fail(new RelayConnectError("EACCES"));
      return;
    }
    const sent = this.#ws.send(text);
    if (sent) void sent.catch(() => this.#fail(new RelayConnectError("ENETUNREACH")));
  }

  #message(data: unknown): void {
    try {
      if (this.#phase === "opening") return this.#reply(data);
      if (this.#phase === "open") this.#datagram(data);
    } catch (error) {
      // A refusal reply carries its own code; anything else broke the protocol.
      if (error instanceof RelayConnectError) this.#closeWith(NORMAL_CLOSE, error);
      else this.#closeWith(PROTOCOL_CLOSE, new RelayConnectError("ECONNRESET"));
    }
  }

  #reply(data: unknown): void {
    if (typeof data !== "string") throw new TcpFailure("protocol");
    parseUdpReply(data);
    this.#phase = "open";
    this.opened.resolve(this);
  }

  #datagram(data: unknown): void {
    const frame = bytesOf(data);
    if (!frame || frame.byteLength > MAX_MESSAGE_BYTES) throw new TcpFailure("protocol");
    const { from, payload } = parseInbound(frame);
    this.#handler?.(from, payload);
  }

  /** Closes the carrier once with `code`; the association ends with `failure`. */
  #closeWith(code: number, failure: RelayConnectError | undefined): void {
    if (this.#phase === "closed") return;
    if (this.#phase === "opening")
      this.opened.reject(failure ?? new RelayConnectError("ECONNRESET"));
    this.#phase = "closed";
    this.#ended.resolve(failure);
    if (this.#closing) return;
    this.#closing = true;
    this.#ws.close(code);
    if (this.#ws.terminate)
      this.#terminate = setTimeout(() => this.#ws.terminate!(), CLOSE_WAIT_MS);
  }

  #fail(failure: RelayConnectError): void {
    if (this.#phase === "closed") return;
    if (this.#phase === "opening") this.opened.reject(failure);
    this.#phase = "closed";
    this.#ended.resolve(failure);
    this.#closing = true;
    this.#ws.terminate?.();
    this.#ws.close(NORMAL_CLOSE);
  }

  /** The carrier closed. A clean close after open ends the association without a failure. */
  #end(code: number): void {
    clearTimeout(this.#terminate);
    this.#detach();
    this.#signal.removeEventListener("abort", this.#abort);
    this.finished.resolve();
    if (this.#phase === "closed") return;
    const clean = this.#phase === "open" && code === NORMAL_CLOSE;
    const failure = clean ? undefined : new RelayConnectError(this.#lostCode());
    if (this.#phase === "opening") this.opened.reject(failure);
    this.#phase = "closed";
    this.#ended.resolve(failure);
  }

  /** Carrier loss before the reply is `ENETUNREACH`; after it, a reset. */
  #lostCode(): "ENETUNREACH" | "ECONNRESET" {
    return this.#phase === "opening" ? "ENETUNREACH" : "ECONNRESET";
  }
}

function bytesOf(data: unknown): Uint8Array | undefined {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return undefined;
}

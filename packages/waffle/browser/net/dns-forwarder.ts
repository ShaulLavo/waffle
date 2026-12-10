// The kernel DNS forwarder behind the namespace's reserved 127.0.0.1:53, like Docker's embedded
// DNS or systemd-resolved's stub. Each query goes to the `resolve` of the egress record its
// sender held when it sent (UDP) or connected (TCP); without one, the reply is SERVFAIL. A live
// answer's addresses become name hints of that same record, which a later connect reads. The
// runtime's own name lookup (lookup/name-lookup.ts) asks through `query`, under the same rules.
// docs/host-abi.md "Name resolution" is the contract.
import type { DatagramPort } from "./datagram-port.js";
import {
  DNS_UDP_MAX,
  DnsRcode,
  errorReply,
  readAddressAnswers,
  readQuery,
  readResponse,
  truncatedReply,
  withId,
  type DnsQuery,
} from "./dns-message.js";
import { DNS_PORT, type DnsService, type LoopbackSocket, type SocketSink } from "./namespace.js";
import type { NameHints } from "./name-hints.js";
import type { IpFamily } from "./net-constants.js";
import type { NetworkEgress } from "./outbound.js";
import { AGAIN, type PeerAddr } from "./protocol.js";

/** How long one exchange may wait for its `resolve` before the client gets SERVFAIL. */
export const EXCHANGE_DEADLINE_MS = 2000;
/** Exchanges waiting on `resolve`, across every client of the runtime. */
export const PENDING_EXCHANGES = 64;
/** Open TCP sessions; one past this is closed at once. */
export const TCP_SESSIONS = 16;
/** Queries one TCP session may have unanswered or unsent before it stops reading. */
const SESSION_QUERIES = 4;
/** A TCP session with nothing outstanding closes after this long. */
export const TCP_IDLE_MS = 10_000;
/** The two-byte length before each DNS message over TCP (RFC 1035 §4.2.2). */
const LENGTH_BYTES = 2;
const BYTE_BITS = 8;
const BYTE_MASK = 0xff;
const ID_SPACE = 0x10000;
const DISPOSED = "The DNS forwarder is disposed";

/** A client the forwarder answers: one UDP socket's binding, or one TCP session. */
interface Requester {
  readonly exchanges: Set<Exchange>;
  /** Send `message` to the client; it already carries the client's own ID. */
  answer(query: DnsQuery, message: Uint8Array): void;
  /** The requester's last exchange settled. */
  settled(): void;
}

/** One forwarded query. Its own object is its completion token: only a live one is answered. */
class Exchange {
  readonly controller = new AbortController();
  timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    /** The transaction ID the forwarder sent to `resolve`. */
    readonly sentId: number,
    readonly query: DnsQuery,
    readonly requester: Requester,
    /** The record the query was sent with: its `resolve` answers, its hints learn the reply. */
    readonly egress: NetworkEgress,
  ) {}
}

export class DnsForwarder implements DnsService {
  private readonly live = new Set<Exchange>();
  private readonly datagramRequesters = new Map<DatagramPort, DatagramRequester>();
  private readonly sessions = new Set<TcpSession>();
  private readonly callers = new Set<CallerRequester>();
  private nextId = Math.floor(Math.random() * ID_SPACE);
  private disposed = false;

  /** `hints` takes the addresses of each answer the forwarder delivers. */
  constructor(private readonly hints: NameHints) {}

  /** Pending exchanges and open TCP sessions, for leak checks. */
  get usage(): { readonly exchanges: number; readonly sessions: number } {
    return { exchanges: this.live.size, sessions: this.sessions.size };
  }

  datagram(
    source: PeerAddr,
    bytes: Uint8Array,
    binding: DatagramPort,
    egress: NetworkEgress | undefined,
  ): void {
    if (this.disposed) return;
    const reading = readQuery(bytes, true);
    if (!reading) return;
    if (reading.reply) {
      binding.deliver(source.family, DNS_PORT, reading.reply);
      return;
    }
    this.forward(reading.query, bytes, egress, this.datagramRequester(binding, source.family));
  }

  accept(socket: LoopbackSocket, egress: NetworkEgress | undefined): void {
    if (this.disposed || this.sessions.size >= TCP_SESSIONS) {
      socket.close();
      return;
    }
    const session = new TcpSession(this, socket, egress);
    this.sessions.add(session);
    session.start();
  }

  query(
    message: Uint8Array,
    egress: NetworkEgress | undefined,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    if (this.disposed) return Promise.reject(new Error(DISPOSED));
    if (signal.aborted) return Promise.reject(signal.reason);
    const reading = readQuery(message, false);
    if (!reading?.query) return Promise.reject(new TypeError("Not a query the forwarder serves"));
    const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
    const caller = new CallerRequester(this, signal, resolve, reject);
    this.callers.add(caller);
    this.forward(reading.query, message, egress, caller);
    return promise;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const caller of Array.from(this.callers)) caller.end(new Error(DISPOSED));
    for (const requester of Array.from(this.datagramRequesters.values())) requester.release();
    for (const session of Array.from(this.sessions)) session.close();
    for (const exchange of this.live) this.stop(exchange);
    this.live.clear();
  }

  /** @internal Forward one query for `requester` with the egress record it carries. */
  forward(
    query: DnsQuery,
    bytes: Uint8Array,
    egress: NetworkEgress | undefined,
    requester: Requester,
  ): void {
    const resolve = egress?.resolve;
    if (!egress || !resolve || this.live.size >= PENDING_EXCHANGES) {
      requester.answer(query, errorReply(query, DnsRcode.ServFail));
      if (requester.exchanges.size === 0) requester.settled();
      return;
    }
    this.nextId = (this.nextId + 1) % ID_SPACE;
    const exchange = new Exchange(this.nextId, query, requester, egress);
    this.live.add(exchange);
    requester.exchanges.add(exchange);
    exchange.timer = setTimeout(() => this.fail(exchange), EXCHANGE_DEADLINE_MS);
    let response: Promise<Uint8Array>;
    try {
      response = Promise.resolve(
        resolve(withId(bytes, exchange.sentId), exchange.controller.signal),
      );
    } catch {
      this.fail(exchange);
      return;
    }
    response.then(
      (message) => this.complete(exchange, message),
      () => this.fail(exchange),
    );
  }

  /** @internal Drop `requester`'s exchanges: its socket or session closed. */
  discard(requester: Requester): void {
    for (const exchange of requester.exchanges) {
      this.live.delete(exchange);
      this.stop(exchange);
    }
    requester.exchanges.clear();
  }

  /** @internal */
  forgetSession(session: TcpSession): void {
    this.sessions.delete(session);
    this.discard(session);
  }

  /** @internal */
  forgetCaller(caller: CallerRequester): void {
    this.callers.delete(caller);
  }

  /** @internal */
  forgetDatagram(binding: DatagramPort, requester: DatagramRequester): void {
    if (this.datagramRequesters.get(binding) === requester) this.datagramRequesters.delete(binding);
    this.discard(requester);
  }

  private datagramRequester(binding: DatagramPort, family: IpFamily): DatagramRequester {
    const known = this.datagramRequesters.get(binding);
    if (known) return known;
    const requester = new DatagramRequester(this, binding, family);
    this.datagramRequesters.set(binding, requester);
    return requester;
  }

  /**
   * A completion answers only its live exchange, and only with a response to the transaction ID
   * and question the forwarder sent. Anything else is ignored; the deadline then answers. Only
   * an answered completion adds name hints.
   */
  private complete(exchange: Exchange, message: unknown): void {
    if (!this.live.has(exchange) || !(message instanceof Uint8Array)) return;
    const response = readResponse(message);
    if (!response || response.id !== exchange.sentId) return;
    if (response.question.key !== exchange.query.question.key) return;
    this.settle(exchange);
    const named = readAddressAnswers(message);
    if (named) this.hints.learn(exchange.egress, named.name, named.answers);
    exchange.requester.answer(exchange.query, withId(message, exchange.query.id));
  }

  private fail(exchange: Exchange): void {
    if (!this.live.has(exchange)) return;
    this.settle(exchange);
    exchange.controller.abort();
    exchange.requester.answer(exchange.query, errorReply(exchange.query, DnsRcode.ServFail));
  }

  private settle(exchange: Exchange): void {
    this.live.delete(exchange);
    clearTimeout(exchange.timer);
    const requester = exchange.requester;
    requester.exchanges.delete(exchange);
    if (requester.exchanges.size === 0) requester.settled();
  }

  private stop(exchange: Exchange): void {
    clearTimeout(exchange.timer);
    exchange.controller.abort();
  }
}

/** One `query` from inside the kernel: settled once, by its reply or by its end. */
class CallerRequester implements Requester {
  readonly exchanges = new Set<Exchange>();
  private readonly aborted = () => this.end(this.signal.reason);

  constructor(
    private readonly forwarder: DnsForwarder,
    private readonly signal: AbortSignal,
    private readonly resolve: (message: Uint8Array) => void,
    private readonly reject: (reason: unknown) => void,
  ) {
    signal.addEventListener("abort", this.aborted, { once: true });
  }

  answer(_query: DnsQuery, message: Uint8Array): void {
    this.release();
    this.resolve(message);
  }

  settled(): void {}

  /** Stop waiting: the signal aborted or the forwarder was disposed. Pending work is dropped. */
  end(reason: unknown): void {
    this.release();
    this.forwarder.discard(this);
    this.reject(reason);
  }

  private release(): void {
    this.signal.removeEventListener("abort", this.aborted);
    this.forwarder.forgetCaller(this);
  }
}

/**
 * One UDP socket's binding while it has exchanges. The binding object is the socket's
 * incarnation: a later socket on the same port is another requester, and the binding's close
 * discards its exchanges.
 */
class DatagramRequester implements Requester {
  readonly exchanges = new Set<Exchange>();
  private readonly unwatch: () => void;

  constructor(
    private readonly forwarder: DnsForwarder,
    private readonly binding: DatagramPort,
    private readonly family: IpFamily,
  ) {
    this.unwatch = binding.watchClose(() => this.release());
  }

  /** The reply goes back from the forwarder's address; one over the query's limit carries TC. */
  answer(query: DnsQuery, message: Uint8Array): void {
    const reply = message.byteLength > query.udpLimit ? truncatedReply(query, message) : message;
    this.binding.deliver(this.family, DNS_PORT, reply);
  }

  settled(): void {
    this.release();
  }

  release(): void {
    this.unwatch();
    this.forwarder.forgetDatagram(this.binding, this);
  }
}

/**
 * One accepted TCP connection: length-prefixed queries in, length-prefixed replies out. A write
 * half-close still gets its answers; the client's full close drops its queries and unsent replies
 * at once. Unsent replies are bounded by `SESSION_QUERIES`, each at most 65,537 framed bytes.
 */
class TcpSession implements Requester, SocketSink {
  readonly exchanges = new Set<Exchange>();
  /** Received bytes not parsed yet; the client's credit returns as each query is parsed. */
  private received = new Uint8Array(0);
  /** Framed replies waiting for the client's credit. */
  private readonly output: Uint8Array[] = [];
  private ended = false;
  private closed = false;
  private pumping = false;
  private idle: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly forwarder: DnsForwarder,
    private readonly socket: LoopbackSocket,
    private readonly egress: NetworkEgress | undefined,
  ) {}

  start(): void {
    this.armIdle();
    this.socket.receive(this);
  }

  data(bytes: Uint8Array): void {
    if (this.closed) return;
    const joined = new Uint8Array(this.received.byteLength + bytes.byteLength);
    joined.set(this.received);
    joined.set(bytes, this.received.byteLength);
    this.received = joined;
    this.pump();
  }

  end(): void {
    this.ended = true;
    this.closeIfDone();
  }

  writable(): void {
    this.pump();
  }

  reset(): void {
    this.close();
  }

  peerClosed(): void {
    this.close();
  }

  answer(_query: DnsQuery, message: Uint8Array): void {
    this.queue(message);
  }

  settled(): void {}

  private queue(message: Uint8Array): void {
    if (this.closed) return;
    const framed = new Uint8Array(LENGTH_BYTES + message.byteLength);
    framed[0] = message.byteLength >> BYTE_BITS;
    framed[1] = message.byteLength & BYTE_MASK;
    framed.set(message, LENGTH_BYTES);
    this.output.push(framed);
    this.pump();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idle);
    this.output.length = 0;
    this.forwarder.forgetSession(this);
    this.socket.close();
  }

  private get outstanding(): number {
    return this.exchanges.size + this.output.length;
  }

  /**
   * Write what the client has credit for, then take the next query, until neither moves. Replies
   * produced while pumping (SERVFAIL, FORMERR) only queue, so the work is a loop, not recursion.
   */
  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.flush() && this.take());
    } finally {
      this.pumping = false;
    }
    this.closeIfDone();
  }

  /** Write queued replies; false once the session closed. */
  private flush(): boolean {
    while (!this.closed && this.output.length > 0) {
      const head = this.output[0]!;
      const count = this.socket.write(head);
      if (count === AGAIN) return true;
      if (count < 0) {
        this.close();
        return false;
      }
      this.armIdle();
      if (count < head.byteLength) this.output[0] = head.subarray(count);
      else this.output.shift();
    }
    return !this.closed;
  }

  /** Take one whole query if few enough are outstanding; a too-large one ends the session. */
  private take(): boolean {
    if (this.closed || this.outstanding >= SESSION_QUERIES) return false;
    const received = this.received;
    if (received.byteLength < LENGTH_BYTES) return false;
    const length = (received[0]! << BYTE_BITS) | received[1]!;
    if (length > DNS_UDP_MAX) {
      this.close();
      return false;
    }
    const end = LENGTH_BYTES + length;
    if (received.byteLength < end) return false;
    const message = received.slice(LENGTH_BYTES, end);
    this.received = received.subarray(end);
    this.socket.consumed(end);
    this.armIdle();
    this.query(message);
    return true;
  }

  private query(message: Uint8Array): void {
    const reading = readQuery(message, false);
    if (!reading) return;
    if (reading.reply) return this.queue(reading.reply);
    this.forwarder.forward(reading.query, message, this.egress, this);
  }

  private closeIfDone(): void {
    if (this.ended && this.outstanding === 0) this.close();
  }

  /**
   * Close after `TCP_IDLE_MS` without reading a query or writing a reply. Exchanges in flight end
   * at their deadline, so only they hold the session; unsent replies to a client that never reads
   * do not.
   */
  private armIdle(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      if (this.exchanges.size > 0) this.armIdle();
      else this.close();
    }, TCP_IDLE_MS);
  }
}

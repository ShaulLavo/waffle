// Sending a name lookup's DNS queries: the retry loop of musl 1.2.6's `__res_msend_rc`
// (src/network/res_msend.c, lines 179-271, at the pinned wasi-libc) as it runs against the kernel
// forwarder, so a page lookup retries exactly when a guest's `getaddrinfo` would. The forwarder
// hands a caller the whole answer, which is what the guest's TCP retry after a truncated UDP reply
// gets, so musl's TCP path has no counterpart here.
import { DnsRcode, responseRcode } from "../dns-message.js";

/** `options timeout:5 attempts:2`: the synthetic resolv.conf's values, and musl's defaults. */
export const TIMEOUT_MS = 5000;
const ATTEMPTS = 2;
/** musl resends every unanswered query this often (`retry_interval`). */
export const RETRY_INTERVAL_MS = TIMEOUT_MS / ATTEMPTS;
/** Immediate SERVFAIL resends per round, per query (`servfail_retry = 2 * nqueries`). */
const SERVFAIL_RETRIES_PER_QUERY = 2;

/** One query through the kernel forwarder; it rejects only when aborted or the forwarder is gone. */
export type DnsExchange = (query: Uint8Array, signal: AbortSignal) => Promise<Uint8Array>;

/** The monotonic clock and the timers a send runs on. */
export interface DnsClock {
  now(): number;
  /** Run `callback` after `delayMs`; the returned function cancels it. */
  schedule(callback: () => void, delayMs: number): () => void;
}

const systemClock: DnsClock = {
  now: () => performance.now(),
  schedule(callback, delayMs) {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};

type Replies = (Uint8Array | undefined)[];

/** One `__res_msend_rc` call: its replies so far, its round's SERVFAIL budget and its timers. */
class QuerySend {
  readonly replies: Replies;
  private readonly done = Promise.withResolvers<Replies>();
  private readonly outstanding = new AbortController();
  private readonly cancels: (() => void)[] = [];
  private servfailRetries = 0;
  /** musl's `t0 + timeout`, fixed at the start: a page that stalls past it cannot reopen it. */
  private readonly deadline: number;
  private readonly aborted = () => this.fail(this.signal.reason);

  constructor(
    private readonly queries: readonly Uint8Array[],
    private readonly exchange: DnsExchange,
    private readonly signal: AbortSignal,
    private readonly clock: DnsClock,
  ) {
    this.replies = queries.map(() => undefined);
    this.deadline = clock.now() + TIMEOUT_MS;
  }

  start(): Promise<Replies> {
    this.signal.addEventListener("abort", this.aborted, { once: true });
    // A round at 0, then one per interval before the timeout: with two attempts, at 0 and 2.5 s.
    // A round timer that fires early still sends: it reads the clock only to refuse a late send.
    for (let attempt = 1; attempt < ATTEMPTS; attempt++)
      this.cancels.push(this.clock.schedule(() => this.round(), attempt * RETRY_INTERVAL_MS));
    // The timeout timer firing is the timeout. Timers can fire a little before `now()` reaches the
    // deadline, so it settles without reading the clock; a check there would strand the send.
    this.cancels.push(this.clock.schedule(() => this.timeout(), TIMEOUT_MS));
    this.round();
    return this.done.promise;
  }

  /** Whether the send is over: settled already, or past its deadline, which settles it. */
  private expired(): boolean {
    if (this.outstanding.signal.aborted) return true;
    if (this.clock.now() < this.deadline) return false;
    this.settle();
    return true;
  }

  private timeout(): void {
    if (!this.outstanding.signal.aborted) this.settle();
  }

  /** Send every unanswered query, with a fresh SERVFAIL budget. */
  private round(): void {
    this.servfailRetries = SERVFAIL_RETRIES_PER_QUERY * this.queries.length;
    this.replies.forEach((reply, index) => {
      if (reply === undefined) this.send(index);
    });
  }

  /** Every send, first, retry or SERVFAIL resend, comes here, and none goes out past the deadline. */
  private send(index: number): void {
    if (this.expired()) return;
    this.exchange(this.queries[index]!, this.outstanding.signal).then(
      (reply) => this.received(index, reply),
      (error: unknown) => {
        if (!this.outstanding.signal.aborted) this.fail(error);
      },
    );
  }

  /** musl's reply handling (res_msend.c lines 232-246): keep NOERROR and NXDOMAIN only. */
  private received(index: number, reply: Uint8Array): void {
    if (this.expired() || this.replies[index]) return;
    const rcode = responseRcode(reply);
    if (rcode === DnsRcode.ServFail && this.servfailRetries > 0) {
      this.servfailRetries--;
      this.send(index);
      return;
    }
    if (rcode !== DnsRcode.NoError && rcode !== DnsRcode.NxDomain) return;
    this.replies[index] = reply;
    if (this.replies.every((answered) => answered !== undefined)) this.settle();
  }

  private settle(): void {
    this.finish();
    this.done.resolve(this.replies);
  }

  private fail(reason: unknown): void {
    this.finish();
    this.done.reject(reason);
  }

  private finish(): void {
    for (const cancel of this.cancels) cancel();
    this.signal.removeEventListener("abort", this.aborted);
    this.outstanding.abort();
  }
}

/**
 * Send `queries` and collect each one's accepted reply, as `__res_msend_rc` does: every query goes
 * out at once and again each `RETRY_INTERVAL_MS` while unanswered; a SERVFAIL reply is resent at
 * once while the round's budget lasts and otherwise dropped, like every RCODE but NOERROR and
 * NXDOMAIN. From `TIMEOUT_MS` after the start, by `clock`, nothing more is sent or accepted, and
 * a query still unanswered has no reply (undefined). Aborting `signal` rejects at once with its
 * reason. Settling either way cancels the timers and aborts the exchanges still out.
 */
export function sendQueries(
  queries: readonly Uint8Array[],
  exchange: DnsExchange,
  signal: AbortSignal,
  clock: DnsClock = systemClock,
): Promise<Replies> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new QuerySend(queries, exchange, signal, clock).start();
}

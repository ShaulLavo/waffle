// Sending a name lookup's DNS queries: the retry loop of musl 1.2.6's `__res_msend_rc`
// (src/network/res_msend.c, lines 179-271, at the pinned wasi-libc) as it runs against the kernel
// forwarder, so a page lookup retries exactly when a guest's `getaddrinfo` would. The forwarder
// hands a caller the whole answer, which is what the guest's TCP retry after a truncated UDP reply
// gets, so musl's TCP path has no counterpart here.
import { DnsRcode, responseRcode } from "./dns-message.js";

/** `options timeout:5 attempts:2`: the synthetic resolv.conf's values, and musl's defaults. */
const TIMEOUT_MS = 5000;
const ATTEMPTS = 2;
/** musl resends every unanswered query this often (`retry_interval`). */
const RETRY_INTERVAL_MS = TIMEOUT_MS / ATTEMPTS;
/** Immediate SERVFAIL resends per round, per query (`servfail_retry = 2 * nqueries`). */
const SERVFAIL_RETRIES_PER_QUERY = 2;

/** One query through the kernel forwarder; it rejects only when aborted or the forwarder is gone. */
export type DnsExchange = (query: Uint8Array, signal: AbortSignal) => Promise<Uint8Array>;

type Replies = (Uint8Array | undefined)[];

/** One `__res_msend_rc` call: its replies so far, its round's SERVFAIL budget and its timers. */
class QuerySend {
  readonly replies: Replies;
  private readonly done = Promise.withResolvers<Replies>();
  private readonly outstanding = new AbortController();
  private readonly timers: ReturnType<typeof setTimeout>[] = [];
  private servfailRetries = 0;
  private readonly aborted = () => this.fail(this.signal.reason);

  constructor(
    private readonly queries: readonly Uint8Array[],
    private readonly exchange: DnsExchange,
    private readonly signal: AbortSignal,
  ) {
    this.replies = queries.map(() => undefined);
  }

  start(): Promise<Replies> {
    this.signal.addEventListener("abort", this.aborted, { once: true });
    // A round at 0, then one per interval before the timeout: with two attempts, at 0 and 2.5 s.
    for (let attempt = 1; attempt < ATTEMPTS; attempt++)
      this.timers.push(setTimeout(() => this.round(), attempt * RETRY_INTERVAL_MS));
    this.timers.push(setTimeout(() => this.settle(), TIMEOUT_MS));
    this.round();
    return this.done.promise;
  }

  /** Send every unanswered query, with a fresh SERVFAIL budget. */
  private round(): void {
    this.servfailRetries = SERVFAIL_RETRIES_PER_QUERY * this.queries.length;
    this.replies.forEach((reply, index) => {
      if (reply === undefined) this.send(index);
    });
  }

  private send(index: number): void {
    this.exchange(this.queries[index]!, this.outstanding.signal).then(
      (reply) => this.received(index, reply),
      (error: unknown) => {
        if (!this.outstanding.signal.aborted) this.fail(error);
      },
    );
  }

  /** musl's reply handling (res_msend.c lines 232-246): keep NOERROR and NXDOMAIN only. */
  private received(index: number, reply: Uint8Array): void {
    if (this.outstanding.signal.aborted || this.replies[index]) return;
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
    for (const timer of this.timers) clearTimeout(timer);
    this.signal.removeEventListener("abort", this.aborted);
    this.outstanding.abort();
  }
}

/**
 * Send `queries` and collect each one's accepted reply, as `__res_msend_rc` does: every query goes
 * out at once and again each `RETRY_INTERVAL_MS` while unanswered; a SERVFAIL reply is resent at
 * once while the round's budget lasts and otherwise dropped, like every RCODE but NOERROR and
 * NXDOMAIN. A query still unanswered at `TIMEOUT_MS` has no reply (undefined). Aborting `signal`
 * rejects at once with its reason; settling either way aborts the exchanges still out.
 */
export function sendQueries(
  queries: readonly Uint8Array[],
  exchange: DnsExchange,
  signal: AbortSignal,
): Promise<Replies> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new QuerySend(queries, exchange, signal).start();
}

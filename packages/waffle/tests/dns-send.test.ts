import { expect, test } from "bun:test";
import {
  RETRY_INTERVAL_MS,
  sendQueries,
  TIMEOUT_MS,
  type DnsClock,
  type DnsExchange,
} from "../browser/net/lookup/dns-send.js";
import { query, Rcode, response, RrType } from "./dns-lab.js";

// sendQueries on a clock the test moves: which round sent each query, and what the deadline
// stops, without waiting on real time.

/**
 * A clock whose time moves only when the test says, firing due timers in order. With `earlyMs`,
 * each timer fires that long before its time, as browsers' timers can against `performance.now`.
 */
class ManualClock implements DnsClock {
  private time = 0;

  constructor(private readonly earlyMs = 0) {}
  private timers: { at: number; callback: () => void; live: boolean }[] = [];

  now = () => this.time;

  schedule(callback: () => void, delayMs: number): () => void {
    const timer = { at: this.time + delayMs, callback, live: true };
    this.timers.push(timer);
    return () => (timer.live = false);
  }

  /** Move time forward `ms`, firing each timer due by then, late ones at the current time. */
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      const due = this.timers.filter((timer) => timer.live && timer.at <= end);
      if (due.length === 0) break;
      const next = due.reduce((first, timer) => (timer.at < first.at ? timer : first));
      next.live = false;
      this.time = Math.max(this.time, next.at - this.earlyMs);
      next.callback();
    }
    this.time = end;
  }

  /** Move time forward with no timer firing, as on a page whose thread was held. */
  stall(ms: number): void {
    this.time += ms;
  }

  /** Timers still scheduled. */
  pending(): number {
    return this.timers.filter((timer) => timer.live).length;
  }
}

interface Sent {
  /** Which of the queries went out. */
  readonly query: number;
  /** The clock's time when it went out: 0 for the first round, 2500 for the second. */
  readonly at: number;
  readonly signal: AbortSignal;
  answer(rcode: number): void;
}

/** The forwarder side: records each send, and answers only when the test does. */
class Wire {
  readonly sent: Sent[] = [];

  constructor(
    private readonly clock: ManualClock,
    private readonly queries: readonly Uint8Array[],
  ) {}

  readonly exchange: DnsExchange = (sent, signal) =>
    new Promise((resolve, reject) => {
      this.sent.push({
        query: this.queries.indexOf(sent),
        at: this.clock.now(),
        signal,
        answer: (rcode) => resolve(response(sent, rcode)),
      });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });

  /** Answer the latest send of `index` and let the reply be handled. */
  async answer(index: number, rcode: number): Promise<void> {
    this.sent.findLast((sent) => sent.query === index)!.answer(rcode);
    await turn();
  }

  /** [query, time] for every send. */
  rounds(): [number, number][] {
    return this.sent.map(({ query, at }) => [query, at]);
  }
}

/** Let every pending promise reaction run. */
function turn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function start(
  names: readonly string[],
  signal = new AbortController().signal,
  clock = new ManualClock(),
) {
  const queries = names.map((name) => query(name, RrType.A));
  const wire = new Wire(clock, queries);
  const sending = sendQueries(queries, wire.exchange, signal, clock);
  void sending.catch(() => {});
  return { clock, wire, sending };
}

test("a SERVFAIL is sent again at once twice per round, then in the second round", async () => {
  const { clock, wire, sending } = start(["a.test"]);
  for (let i = 0; i < 3; i++) await wire.answer(0, Rcode.ServFail);
  // The third SERVFAIL spent the round's budget: nothing goes out until the next round.
  expect(wire.rounds()).toEqual([
    [0, 0],
    [0, 0],
    [0, 0],
  ]);
  clock.advance(RETRY_INTERVAL_MS);
  await wire.answer(0, Rcode.NoError);
  expect(wire.rounds().at(-1)).toEqual([0, RETRY_INTERVAL_MS]);
  const [reply] = await sending;
  expect(reply).toBeDefined();
  expect(clock.pending()).toBe(0);
});

test("the SERVFAIL budget belongs to the round, shared by its queries", async () => {
  const { clock, wire, sending } = start(["a.test", "b.test"]);
  // Two queries give four resends, which one query may use alone; a fifth SERVFAIL is dropped.
  for (let i = 0; i < 5; i++) await wire.answer(0, Rcode.ServFail);
  expect(wire.rounds()).toEqual([
    [0, 0],
    [1, 0],
    [0, 0],
    [0, 0],
    [0, 0],
    [0, 0],
  ]);
  clock.advance(RETRY_INTERVAL_MS);
  expect(wire.rounds().slice(-2)).toEqual([
    [0, RETRY_INTERVAL_MS],
    [1, RETRY_INTERVAL_MS],
  ]);
  await wire.answer(0, Rcode.NoError);
  await wire.answer(1, Rcode.NxDomain);
  expect((await sending).map((reply) => reply === undefined)).toEqual([false, false]);
});

test("two SERVFAILs for each of two queries are all resent in the first round", async () => {
  const { wire, sending } = start(["a.test", "b.test"]);
  for (let i = 0; i < 2; i++) {
    await wire.answer(0, Rcode.ServFail);
    await wire.answer(1, Rcode.ServFail);
  }
  await wire.answer(0, Rcode.NoError);
  await wire.answer(1, Rcode.NoError);
  expect(Bun.peek.status(sending)).toBe("fulfilled");
  expect(wire.rounds().every(([, at]) => at === 0)).toBe(true);
  expect(wire.sent.length).toBe(6);
});

test("replies other than NOERROR and NXDOMAIN are dropped, and the query waits for its round", async () => {
  const { clock, wire, sending } = start(["a.test"]);
  await wire.answer(0, Rcode.Refused);
  expect(wire.sent.length).toBe(1);
  clock.advance(RETRY_INTERVAL_MS);
  expect(wire.rounds()).toEqual([
    [0, 0],
    [0, RETRY_INTERVAL_MS],
  ]);
  await wire.answer(0, Rcode.Refused);
  clock.advance(RETRY_INTERVAL_MS);
  expect(await sending).toEqual([undefined]);
});

test("at the deadline an unanswered query has no reply, and timers and exchanges stop", async () => {
  const { clock, wire, sending } = start(["a.test", "b.test"]);
  await wire.answer(1, Rcode.NoError);
  clock.advance(TIMEOUT_MS);
  const replies = await sending;
  expect(replies[0]).toBeUndefined();
  expect(replies[1]).toBeDefined();
  expect(wire.rounds()).toEqual([
    [0, 0],
    [1, 0],
    [0, RETRY_INTERVAL_MS],
  ]);
  expect(wire.sent.every(({ signal }) => signal.aborted)).toBe(true);
  expect(clock.pending()).toBe(0);
});

test("timers that fire just before their time still retry and still time out", async () => {
  const earlyMs = 0.1;
  const { clock, wire, sending } = start(["a.test"], undefined, new ManualClock(earlyMs));
  clock.advance(RETRY_INTERVAL_MS);
  // The early round still sends.
  expect(wire.rounds()).toEqual([
    [0, 0],
    [0, RETRY_INTERVAL_MS - earlyMs],
  ]);
  clock.advance(RETRY_INTERVAL_MS);
  // The timeout timer fires with now() just under the deadline, and that is the timeout.
  expect(Bun.peek.status(sending)).toBe("fulfilled");
  expect(await sending).toEqual([undefined]);
  expect(wire.sent.every(({ signal }) => signal.aborted)).toBe(true);
  expect(clock.pending()).toBe(0);
});

test("a page stalled past the deadline sends no overdue retry when it resumes", async () => {
  const { clock, wire, sending } = start(["a.test"]);
  clock.stall(TIMEOUT_MS + 200);
  // Both timers are overdue; the retry round runs first, at 5.2 s, and must not send.
  clock.advance(0);
  expect(await sending).toEqual([undefined]);
  expect(wire.rounds()).toEqual([[0, 0]]);
  expect(wire.sent[0]!.signal.aborted).toBe(true);
  expect(clock.pending()).toBe(0);
});

test("a reply that arrives after the deadline is not accepted", async () => {
  const { clock, wire, sending } = start(["a.test"]);
  clock.stall(TIMEOUT_MS + 200);
  await wire.answer(0, Rcode.NoError);
  expect(Bun.peek.status(sending)).toBe("fulfilled");
  expect(await sending).toEqual([undefined]);
  expect(clock.pending()).toBe(0);
});

test("a SERVFAIL that arrives after the deadline is not sent again", async () => {
  const { clock, wire, sending } = start(["a.test"]);
  clock.stall(TIMEOUT_MS);
  await wire.answer(0, Rcode.ServFail);
  expect(await sending).toEqual([undefined]);
  expect(wire.sent.length).toBe(1);
});

test("aborting while waiting for the next round rejects at once and sends nothing more", async () => {
  const controller = new AbortController();
  const { clock, wire, sending } = start(["a.test"], controller.signal);
  for (let i = 0; i < 3; i++) await wire.answer(0, Rcode.ServFail);
  const reason = new Error("caller gave up");
  controller.abort(reason);
  expect(Bun.peek.status(sending)).toBe("rejected");
  await expect(sending).rejects.toBe(reason);
  expect(clock.pending()).toBe(0);
  clock.advance(TIMEOUT_MS);
  expect(wire.sent.length).toBe(3);
  expect(wire.sent.every(({ signal }) => signal.aborted)).toBe(true);
});

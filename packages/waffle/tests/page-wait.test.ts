import { expect, test } from "bun:test";
import { untilObserved, waitForPageCondition } from "../testing/page-wait.ts";

function fakeClock() {
  let at = 1_000;
  return {
    now: () => at,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

test("untilObserved fails a sample still in flight at the deadline", async () => {
  const pending = Promise.withResolvers<boolean>();
  try {
    await expect(untilObserved(() => pending.promise, "stalled sample", 40)).rejects.toThrow(
      "stalled sample not observed within 40 ms",
    );
  } finally {
    pending.resolve(true);
  }
});

test("untilObserved measures the time left after a sample's synchronous setup", async () => {
  // Setup consumes all but 10 ms of a 60 s cap. A timer armed with the time left before setup
  // would hold this stalled sample for the whole minute and hit the test's 5 s hang cap.
  const clock = fakeClock();
  const pending = Promise.withResolvers<boolean>();
  const check = () => {
    clock.advance(59_990);
    return pending.promise;
  };
  try {
    await expect(untilObserved(check, "slow setup", 60_000, clock.now)).rejects.toThrow(
      "slow setup not observed within 60000 ms",
    );
  } finally {
    pending.resolve(true);
  }
});

test("untilObserved rejects a true sample that settles after the deadline", async () => {
  // The sample resolves true while the 60 s race timer is still pending, but the clock has
  // passed the deadline by then.
  const clock = fakeClock();
  let samples = 0;
  const check = async () => {
    samples++;
    await Promise.resolve();
    clock.advance(60_001);
    return true;
  };
  await expect(untilObserved(check, "late sample", 60_000, clock.now)).rejects.toThrow(
    "late sample not observed within 60000 ms",
  );
  expect(samples).toBe(1);
});

test("untilObserved's default clock ignores a wall-clock jump mid-wait", async () => {
  // The host clock is corrected forward by three hours after the first sample. A deadline kept
  // on wall time would expire this 5 s wait; the default monotonic clock must not.
  const realNow = Date.now;
  let jump = 0;
  Date.now = () => realNow() + jump;
  let samples = 0;
  const check = async () => {
    samples++;
    if (samples === 1) jump = 3 * 60 * 60 * 1000;
    return samples === 2;
  };
  try {
    await untilObserved(check, "jumped clock", 5_000);
  } finally {
    Date.now = realNow;
  }
  expect(samples).toBe(2);
});

test("untilObserved keeps polling false samples and accepts a timely true one", async () => {
  let samples = 0;
  await untilObserved(async () => ++samples === 3, "third sample", 5_000);
  expect(samples).toBe(3);
});

test("untilObserved stops polling at the deadline while samples stay false", async () => {
  const clock = fakeClock();
  let samples = 0;
  const check = async () => {
    samples++;
    clock.advance(25);
    return false;
  };
  await expect(untilObserved(check, "never true", 60, clock.now)).rejects.toThrow(
    "never true not observed within 60 ms",
  );
  expect(samples).toBe(3);
});

test("untilObserved passes on a sample's own failure", async () => {
  await expect(
    untilObserved(() => Promise.reject(new Error("page closed")), "failing sample", 5_000),
  ).rejects.toThrow("page closed");
});

// Type-level controls, checked by `bun run check:tooling`. Never called.
function rejectedPredicates(page: Parameters<typeof waitForPageCondition>[0]): void {
  async function named(): Promise<boolean> {
    return true;
  }
  const unknownResult = (): unknown => true;
  // @ts-expect-error An async predicate is settled once, never polled.
  void waitForPageCondition(page, named);
  // @ts-expect-error A Promise-returning arrow is settled once, never polled.
  void waitForPageCondition(page, () => Promise.resolve(false));
  // @ts-expect-error An `unknown` result may be a Promise or a truthy object.
  void waitForPageCondition(page, unknownResult);
  // @ts-expect-error A string expression may evaluate to a Promise.
  void waitForPageCondition(page, "Promise.resolve(false)");
  // @ts-expect-error A predicate that needs its argument must be given one.
  void waitForPageCondition(page, (expected: number) => expected !== 42);
  void waitForPageCondition(page, (count: number) => count > 0, 1);
  void waitForPageCondition(page, () => true);
}
void rejectedPredicates;

import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { untilObserved, waitForPageCondition } from "../testing/page-wait.ts";

const delay = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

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

test("untilObserved rejects a true sample that settles after the deadline", async () => {
  let samples = 0;
  const check = () => {
    samples++;
    return delay(80, true);
  };
  await expect(untilObserved(check, "late sample", 40)).rejects.toThrow(
    "late sample not observed within 40 ms",
  );
  expect(samples).toBe(1);
  await delay(80, undefined);
});

test("untilObserved keeps polling false samples and accepts a timely true one", async () => {
  let samples = 0;
  await untilObserved(async () => ++samples === 3, "third sample", 5_000);
  expect(samples).toBe(3);
});

test("untilObserved stops at the deadline while samples stay false", async () => {
  let samples = 0;
  await expect(
    untilObserved(
      async () => {
        samples++;
        return false;
      },
      "never true",
      60,
    ),
  ).rejects.toThrow("never true not observed within 60 ms");
  const after = samples;
  await delay(60, undefined);
  expect(samples).toBe(after);
});

test("untilObserved passes on a sample's own failure", async () => {
  await expect(
    untilObserved(() => Promise.reject(new Error("page closed")), "failing sample", 5_000),
  ).rejects.toThrow("page closed");
});

// Type-level controls, checked by `bun run check:tooling`. Never called.
function rejectedPredicates(page: Pick<Page, "waitForFunction">): void {
  async function named(): Promise<boolean> {
    return true;
  }
  const reference = (count: number) => Promise.resolve(count > 0);
  // @ts-expect-error A named async predicate is settled once, never polled.
  void waitForPageCondition(page, named);
  // @ts-expect-error A Promise-returning arrow is settled once, never polled.
  void waitForPageCondition(page, () => Promise.resolve(false));
  // @ts-expect-error A Promise-returning reference is settled once, never polled.
  void waitForPageCondition(page, reference, 1);
  // @ts-expect-error An inline async arrow is settled once, never polled.
  void waitForPageCondition(page, async () => true);
  void waitForPageCondition(page, (count: number) => count > 0, 1);
  void waitForPageCondition(page, () => true);
  void waitForPageCondition(page, "document.readyState === 'complete'");
}
void rejectedPredicates;

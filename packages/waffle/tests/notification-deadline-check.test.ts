import { expect, test } from "bun:test";
import { deadlineFailure, type DeadlineCall } from "./fixtures/deadline-wait-check.ts";

// Scripted schedules for the mixed guest's deadline check: the guest's clock readings and the
// native waits the runtime made, with a 140 ms deadline. Times are in milliseconds.
const deadline = 140;
const restarted = "absolute deadline restarted after an early wake";
const invalid = "deadline wait requested a non-finite or negative timeout";

const quiet = { sequence: 4, filesystem: 7, network: 2, process: 1 };

function call(
  startedAt: number,
  waits: readonly [timeout: number, returnedAt: number][],
  result: DeadlineCall["result"],
  returnedAt: number,
  seen: Partial<Pick<DeadlineCall, "after" | "disposed">> = {},
): DeadlineCall {
  return {
    startedAt,
    observed: quiet,
    result,
    returnedAt,
    after: seen.after ?? quiet,
    disposed: seen.disposed ?? false,
    waits: Array.from(waits, ([timeout, at]) => ({ timeout, returnedAt: at })),
  };
}

test("an early wake followed by a wait for the rest of the deadline passes", () => {
  const calls = [
    call(0.2, [[139.7, 90.5]], "ok", 90.6),
    call(90.8, [[49.1, 141]], "timed-out", 141),
  ];
  expect(deadlineFailure(deadline, calls)).toBeNull();
});

test("a correct wait the OS wakes 90 ms after the deadline passes", () => {
  expect(deadlineFailure(deadline, [call(0.2, [[139.7, 230]], "ok", 230.1)])).toBeNull();
});

test("a guest first scheduled after the deadline may make no call", () => {
  // The first loop guard read 141 ms.
  expect(deadlineFailure(deadline, [])).toBeNull();
});

test("a guest scheduled only after the deadline may time out without a native wait", () => {
  // The loop guard read 139 ms; the guest resumed at 141 ms, before its first call.
  expect(deadlineFailure(deadline, [call(141, [], "timed-out", 141.1)])).toBeNull();
});

test("news published while the guest was paused may return without a native wait", () => {
  // The loop guard read 89 ms; the timer published during a pause; the guest resumed at 141 ms.
  const news = { after: { ...quiet, network: 3 } };
  expect(deadlineFailure(deadline, [call(141, [], "not-equal", 141.1, news)])).toBeNull();
  expect(deadlineFailure(deadline, [call(10, [], "not-equal", 10.1, news)])).toBeNull();
  const wake = { after: { ...quiet, sequence: 5 } };
  expect(deadlineFailure(deadline, [call(10, [], "not-equal", 10.1, wake)])).toBeNull();
});

test('"not-equal" without a native wait or a sampled change fails', () => {
  // Held mode: nothing was published, yet the call claimed news and the next call parked.
  const calls = [call(0.5, [], "not-equal", 0.6), call(2, [[137, 141.1]], "timed-out", 141.1)];
  expect(deadlineFailure(deadline, calls)).toBe(
    'deadline wait returned "not-equal" without parking',
  );
});

test("a disposed set may return closed without a native wait", () => {
  expect(deadlineFailure(deadline, [call(10, [], "closed", 10.1, { disposed: true })])).toBeNull();
});

test('"closed" without a native wait on an open set fails', () => {
  const calls = [call(0.5, [], "closed", 0.6), call(2, [[137, 141.1]], "timed-out", 141.1)];
  expect(deadlineFailure(deadline, calls)).toBe('deadline wait returned "closed" without parking');
});

test("a call that reports a wake or an early timeout without parking fails", () => {
  expect(deadlineFailure(deadline, [call(0.2, [], "timed-out", 0.3)])).toBe(
    'deadline wait returned "timed-out" without parking',
  );
  expect(deadlineFailure(deadline, [call(0.2, [], "ok", 0.3)])).toBe(
    'deadline wait returned "ok" without parking',
  );
});

test("a later valid wait does not hide an earlier early timeout without parking", () => {
  const calls = [call(0.2, [], "timed-out", 0.3), call(0.5, [[139.5, 141]], "timed-out", 141)];
  expect(deadlineFailure(deadline, calls)).toBe(
    'deadline wait returned "timed-out" without parking',
  );
});

test("a second native wait in one call that reuses the first budget fails", () => {
  const calls = [
    call(
      0.5,
      [
        [139, 139.6],
        [139, 278.7],
      ],
      "timed-out",
      278.8,
    ),
  ];
  expect(deadlineFailure(deadline, calls)).toBe(restarted);
});

test("a call that restarts the full timeout after an early wake fails", () => {
  const calls = [
    call(0.2, [[139.7, 90.5]], "ok", 90.6),
    call(90.8, [[139.7, 230]], "timed-out", 230),
  ];
  expect(deadlineFailure(deadline, calls)).toBe(restarted);
});

test("a fixed window that ignores the absolute deadline fails", () => {
  expect(deadlineFailure(deadline, [call(0.2, [[140, 140.5]], "timed-out", 140.6)])).toBe(
    restarted,
  );
});

test("a wait with no timeout fails", () => {
  expect(deadlineFailure(deadline, [call(0.2, [[Infinity, 90.5]], "ok", 90.6)])).toBe(invalid);
});

test("a NaN timeout that only wakes on late publication fails", () => {
  // Atomics.wait treats NaN as an infinite timeout; the publication landed at 220 ms.
  expect(deadlineFailure(deadline, [call(0.5, [[NaN, 220]], "ok", 220.1)])).toBe(invalid);
});

test("a negative timeout fails", () => {
  expect(deadlineFailure(deadline, [call(0.5, [[-1, 0.6]], "timed-out", 0.7)])).toBe(invalid);
});

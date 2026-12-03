import { expect, test } from "bun:test";
import { deadlineFailure, type DeadlineCall } from "./fixtures/deadline-wait-check.ts";

// Scripted schedules for the mixed guest's deadline check: the guest's clock readings and the
// native waits the runtime made, with a 140 ms deadline. Times are in milliseconds.
const deadline = 140;
const restarted = "absolute deadline restarted after an early wake";

function call(
  startedAt: number,
  waits: readonly [timeout: number, returnedAt: number][],
  result: string,
  returnedAt: number,
): DeadlineCall {
  return {
    startedAt,
    result,
    returnedAt,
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

test("a correct wait the OS wakes 130 ms late passes", () => {
  const calls = [call(0.2, [[139.7, 230]], "ok", 230.1)];
  expect(deadlineFailure(deadline, calls)).toBeNull();
});

test("a guest scheduled only after the deadline may time out without a native wait", () => {
  // Loop guard read 139 ms; the guest resumed at 141 ms, before its first call.
  const calls = [call(141, [], "timed-out", 141.1)];
  expect(deadlineFailure(deadline, calls)).toBeNull();
});

test("a call with no native wait before the deadline fails", () => {
  expect(deadlineFailure(deadline, [call(0.2, [], "timed-out", 0.3)])).toBe(
    "deadline waits were not observed",
  );
  expect(deadlineFailure(deadline, [call(0.2, [], "not-equal", 0.3)])).toBe(
    "deadline waits were not observed",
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
  expect(deadlineFailure(deadline, [call(0.2, [[Infinity, 90.5]], "ok", 90.6)])).toBe(restarted);
});

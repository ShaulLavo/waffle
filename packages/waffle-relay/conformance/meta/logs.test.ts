// The denial log expectation rejects every log that differs from the recorded shape: a close with
// another reset code or none, a second event, and a denied event with the wrong reason.
import { expect, test } from "bun:test";
import type { LogEvent } from "../contract.ts";
import { denialLogMismatch } from "../support/logs.ts";

const close = (resetCode?: number): LogEvent => ({
  event: "close",
  id: 1,
  carrier: "websocket",
  reason: "error",
  sentBytes: 0,
  receivedBytes: 0,
  ...(resetCode === undefined ? {} : { resetCode }),
});
const denied = (reason: string): LogEvent => ({ event: "denied", carrier: "websocket", reason });

test("the TypeScript divergence accepts exactly one close with reset code 1", () => {
  expect(denialLogMismatch([close(1)], "target-refused", true)).toBeUndefined();
  for (const logs of [[close(2)], [close()], [close(1), close(1)], [denied("target-refused")], []])
    expect(denialLogMismatch(logs, "target-refused", true)).toBeString();
});

test("the native expectation accepts exactly one denied event naming the reason", () => {
  expect(denialLogMismatch([denied("target-refused")], "target-refused", false)).toBeUndefined();
  for (const logs of [
    [denied("destination-denied")],
    [close(1)],
    [denied("target-refused"), close(1)],
  ])
    expect(denialLogMismatch(logs, "target-refused", false)).toBeString();
});

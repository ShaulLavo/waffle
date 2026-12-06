// The denial log expectations reject every log that differs from the recorded shape: a close with
// another reset code, none, or another reason, a second event, a denied event with the wrong
// reason, and, over a server's complete log, any event beyond the admitted streams and the denial.
import { expect, test } from "bun:test";
import type { LogEvent } from "../contract.ts";
import { admissionLogMismatch, denialLogMismatch } from "../support/logs.ts";

const close = (resetCode?: number, reason = "carrier-loss", id: number = 1): LogEvent => ({
  event: "close",
  id,
  carrier: "websocket",
  reason,
  sentBytes: 0,
  receivedBytes: 0,
  ...(resetCode === undefined ? {} : { resetCode }),
});
const denied = (reason: string): LogEvent => ({ event: "denied", carrier: "websocket", reason });

test("the native expectation accepts exactly one denied event naming the reason", () => {
  expect(denialLogMismatch([denied("target-refused")], "target-refused")).toBeUndefined();
  for (const logs of [
    [denied("destination-denied")],
    [close(1)],
    [denied("target-refused"), close(1)],
  ])
    expect(denialLogMismatch(logs, "target-refused")).toBeString();
});

const opened = (id: number): LogEvent => ({ event: "open", id, carrier: "websocket" });
/** Two admitted streams, opened and closed gracefully, around the denial. */
const admitted = (denial: LogEvent): LogEvent[] => [
  opened(1),
  opened(2),
  denial,
  close(undefined, "graceful", 1),
  close(undefined, "graceful", 2),
];

test("the complete admission log accepts the admitted streams and the one denial", () => {
  expect(admissionLogMismatch(admitted(denied("limit")), 2, "limit")).toBeUndefined();
});

test("the complete admission log rejects a late extra event", () => {
  const logs = admitted(denied("limit")).concat(denied("limit"));
  expect(admissionLogMismatch(logs, 2, "limit")).toBeString();
});

test("the complete admission log rejects a missing open, a second close and a missing close", () => {
  const base = admitted(denied("limit"));
  for (const logs of [
    base.slice(1),
    base.concat(close(undefined, "graceful", 1)),
    base.slice(0, -1),
  ])
    expect(admissionLogMismatch(logs, 2, "limit")).toBeString();
});

test("the complete admission log counts every denial", () => {
  const twice = admitted(denied("limit")).concat(denied("limit"));
  expect(admissionLogMismatch(twice, 2, "limit", 2)).toBeUndefined();
  expect(admissionLogMismatch(admitted(denied("limit")), 2, "limit", 2)).toBeString();
  const mixed = admitted(denied("limit")).concat(denied("subject"));
  expect(admissionLogMismatch(mixed, 2, "limit", 2)).toBeString();
});

// Log expectations shared by rows, as pure functions over the logged events so meta tests can
// prove what each one rejects.
import type { LogEvent } from "../contract.ts";

/**
 * How a denied open must be logged: one `denied` event naming the reason, or, under the recorded
 * TypeScript divergence, exactly one `close` event with reset code 1. Returns the mismatch, or
 * undefined when the logs match.
 */
export function denialLogMismatch(
  logs: readonly LogEvent[],
  reason: string,
  divergence: boolean,
): string | undefined {
  const expected = divergence ? [{ event: "close", resetCode: 1 }] : [{ event: "denied", reason }];
  const seen = logs.map((entry) =>
    divergence
      ? { event: entry.event, resetCode: "resetCode" in entry ? entry.resetCode : undefined }
      : { event: entry.event, reason: "reason" in entry ? entry.reason : undefined },
  );
  return JSON.stringify(seen) === JSON.stringify(expected)
    ? undefined
    : `expected ${JSON.stringify(expected)}, logged ${JSON.stringify(seen)}`;
}

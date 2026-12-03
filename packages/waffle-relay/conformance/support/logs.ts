// Log expectations shared by rows, as pure functions over the logged events so meta tests can
// prove what each one rejects.
import type { LogEvent } from "../contract.ts";

/**
 * How a denied open must be logged: one `denied` event naming the reason, or, under the recorded
 * TypeScript divergence, exactly one `close` event with reason carrier-loss and reset code 1.
 * Returns the mismatch, or undefined when the logs match.
 */
export function denialLogMismatch(
  logs: readonly LogEvent[],
  reason: string,
  divergence: boolean,
): string | undefined {
  const expected = divergence
    ? [{ event: "close", reason: "carrier-loss", resetCode: 1 }]
    : [{ event: "denied", reason }];
  const seen = logs.map((entry) => ({
    event: entry.event,
    reason: "reason" in entry ? entry.reason : undefined,
    ...(divergence ? { resetCode: "resetCode" in entry ? entry.resetCode : undefined } : {}),
  }));
  return JSON.stringify(seen) === JSON.stringify(expected)
    ? undefined
    : `expected ${JSON.stringify(expected)}, logged ${JSON.stringify(seen)}`;
}

/**
 * A server's complete log for `admitted` streams and `denials` refused opens: one open per admitted
 * stream, each closed exactly once, and nothing else but one entry per denial as
 * `denialLogMismatch` expects it. Read after the server stopped and its output drained, so a late
 * event cannot slip past.
 */
export function admissionLogMismatch(
  logs: readonly LogEvent[],
  admitted: number,
  reason: string,
  divergence: boolean,
  denials = 1,
): string | undefined {
  const opened = logs.flatMap((entry) => (entry.event === "open" ? [entry.id] : []));
  if (opened.length !== admitted || new Set(opened).size !== admitted)
    return `expected ${admitted} distinct opens, logged ${JSON.stringify(opened)}`;
  const ids = new Set(opened);
  const closed = logs.flatMap((entry) =>
    entry.event === "close" && ids.has(entry.id) ? [entry.id] : [],
  );
  if (closed.length !== admitted || new Set(closed).size !== admitted)
    return `expected each open closed once, closes ${JSON.stringify(closed)} for ${JSON.stringify(opened)}`;
  const rest = logs.filter((entry) => entry.event !== "open" && !closesAdmitted(entry, ids));
  if (rest.length !== denials)
    return `expected ${denials} denial entries, logged ${JSON.stringify(rest)}`;
  return rest
    .map((entry) => denialLogMismatch([entry], reason, divergence))
    .find((mismatch) => mismatch !== undefined);
}

const closesAdmitted = (entry: LogEvent, ids: ReadonlySet<number | string>) =>
  entry.event === "close" && ids.has(entry.id);

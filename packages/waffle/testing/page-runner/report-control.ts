import { record } from "./protocol.js";
export type ReportingFailure = "capacity" | "conversion" | "cancelled";
export type HostReply = { kind: "live"; retire: boolean } | { kind: "cancelled" };
export function hostReply(value: unknown): value is HostReply {
  return (
    record(value) &&
    (value.kind === "cancelled" || (value.kind === "live" && typeof value.retire === "boolean"))
  );
}
export function reportingFailure(value: unknown): value is ReportingFailure | null {
  return value === null || value === "capacity" || value === "conversion" || value === "cancelled";
}
/** The longest page failure detail a heartbeat carries. */
export const reportingDetailLimit = 2048;
export function reportingDetail(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value.length <= reportingDetailLimit);
}
/** The host's record of a page reporting failure: the category, then the page's own reason. */
export function reportingFailureDetail(failure: ReportingFailure, detail: string | null): string {
  return detail === null ? failure : `${failure}: ${detail}`;
}

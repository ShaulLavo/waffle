import type { ProcessExit } from "./types.js";

export function waitStatus(result: ProcessExit): number {
  if (result.kind !== "start-failed") return result.status;
  return result.error === "ENOENT" ? 127 : 126;
}

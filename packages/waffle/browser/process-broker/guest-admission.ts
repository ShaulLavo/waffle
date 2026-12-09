import type { ProcessTable } from "../../proc/table.js";
import { ProcessErrno, ProcessError } from "../../proc/types.js";
import { ExecutionKind } from "../../proc/registry.js";

export function checkGuestImage(table: ProcessTable, pid: number, generation?: number): void {
  const image = table.get(pid)?.image;
  if (image?.execution?.kind === ExecutionKind.HOST)
    throw new ProcessError(ProcessErrno.NOTSUP, "host-only image cannot acquire a guest consumer");
  if (generation !== undefined && image?.generation !== generation)
    throw new ProcessError(ProcessErrno.SRCH, "guest consumer image is no longer current");
}

import {
  peekDirectoryJob,
  peekDirectoryProcess,
  probeDirectoryJob,
  probeDirectoryLogicalPid,
  probeDirectoryProcess,
} from "../directory.js";
import { OutcomeCell } from "../outcome.js";
import type { ProcessRecord, ProcessTable } from "../table.js";
import { ProcessErrno, ProcessError } from "../types.js";

function callerDirectoryOf(caller: ProcessRecord): SharedArrayBuffer | undefined {
  return caller.outcome instanceof OutcomeCell ? caller.outcome.validity.buffer : undefined;
}

export function isLiveDirectoryRecord(record: ProcessRecord): boolean {
  return (
    !(record.outcome instanceof OutcomeCell) ||
    peekDirectoryProcess(record.outcome.validity.buffer, record.pid) !== undefined
  );
}

export function isLiveDirectoryJob(table: ProcessTable, jobId: number): boolean {
  const directory = table.jobDirectory(jobId);
  return !directory || peekDirectoryJob(directory, jobId) !== undefined;
}

function controlsProcess(table: ProcessTable, callerPid: number, pid: number): boolean {
  let target: number | undefined = pid;
  while (target !== undefined && target !== 0) {
    if (target === callerPid) return true;
    target = table.parentOf(target);
  }
  return false;
}

/** Guest adapters may signal themselves and descendants, never a sibling or ancestor. */
export function canSignalTarget(
  table: ProcessTable,
  caller: ProcessRecord,
  callerPid: number,
  pid: number,
): boolean {
  const target = table.require(pid);
  if (caller.rootPid === undefined || target.rootPid !== caller.rootPid)
    throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
  return controlsProcess(table, callerPid, pid);
}

/** Signal 0 execution-handle probe: authoritative shared directory for directory-backed targets. */
export function canProbeTarget(
  table: ProcessTable,
  caller: ProcessRecord,
  callerPid: number,
  pid: number,
): boolean {
  const target = table.get(pid);
  if (target) {
    if (caller.rootPid === undefined || target.rootPid !== caller.rootPid)
      throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
    if (target.outcome instanceof OutcomeCell) {
      if (!peekDirectoryProcess(target.outcome.validity.buffer, pid))
        throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
      return (
        controlsProcess(table, callerPid, pid) ||
        probeDirectoryProcess(target.outcome.validity.buffer, callerPid, pid)
      );
    }
    return controlsProcess(table, callerPid, pid);
  }
  const directory = callerDirectoryOf(caller);
  if (directory) return probeDirectoryProcess(directory, callerPid, pid);
  throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
}

/** Probe a logical process PID P across live and uncollected zombie members. */
export function canSignalLogicalProcess(
  table: ProcessTable,
  caller: ProcessRecord,
  callerPid: number,
  processId: number,
): boolean {
  if (
    caller.rootPid === undefined ||
    !Number.isInteger(processId) ||
    processId <= 0 ||
    processId > 0x7fffffff
  )
    throw new ProcessError(ProcessErrno.SRCH, `unknown process ${processId}`);
  let found = false;
  for (const record of table.values()) {
    if (
      record.rootPid !== caller.rootPid ||
      record.processIdentity.pid !== processId ||
      !isLiveDirectoryRecord(record)
    )
      continue;
    found = true;
    if (controlsProcess(table, callerPid, record.pid)) return true;
  }
  const directory = callerDirectoryOf(caller);
  if (directory) {
    try {
      if (probeDirectoryLogicalPid(directory, callerPid, processId)) return true;
      found = true;
    } catch (error) {
      if (!(error instanceof ProcessError) || error.errno !== ProcessErrno.SRCH) throw error;
    }
  }
  if (!found) throw new ProcessError(ProcessErrno.SRCH, `unknown process ${processId}`);
  return false;
}

export function canSignalJobTarget(
  table: ProcessTable,
  caller: ProcessRecord,
  callerPid: number,
  jobId: number,
): boolean {
  const job = table.job(jobId);
  if (!job || caller.rootPid === undefined || job.rootPid !== caller.rootPid)
    throw new ProcessError(ProcessErrno.SRCH, `unknown job ${jobId}`);
  return job.controlParent === callerPid;
}

/** Signal 0 job probe: authoritative shared directory for directory-backed jobs. */
export function canProbeJobTarget(
  table: ProcessTable,
  caller: ProcessRecord,
  callerPid: number,
  jobId: number,
): boolean {
  const job = table.job(jobId);
  if (job) {
    if (caller.rootPid === undefined || job.rootPid !== caller.rootPid)
      throw new ProcessError(ProcessErrno.SRCH, `unknown job ${jobId}`);
    const directory = table.jobDirectory(jobId);
    if (directory) {
      if (!peekDirectoryJob(directory, jobId))
        throw new ProcessError(ProcessErrno.SRCH, `unknown job ${jobId}`);
      return job.controlParent === callerPid || probeDirectoryJob(directory, callerPid, jobId);
    }
    return job.controlParent === callerPid;
  }
  const directory = callerDirectoryOf(caller);
  if (directory) return probeDirectoryJob(directory, callerPid, jobId);
  throw new ProcessError(ProcessErrno.SRCH, `unknown job ${jobId}`);
}

/** A job is controlled by its owner and every live or retained ancestor of that owner. */
export function canWaitJobTarget(table: ProcessTable, callerPid: number, jobId: number): boolean {
  // A synchronously accepted worker reap can reach the page after its caller was reaped
  // by an ancestor. Retained identities still authenticate that queued owner-chain action.
  if (table.parentOf(callerPid) === undefined)
    throw new ProcessError(ProcessErrno.SRCH, `unknown process ${callerPid}`);
  const job = table.job(jobId);
  if (!job)
    throw new ProcessError(
      table.wasJob(jobId) ? ProcessErrno.CHILD : ProcessErrno.SRCH,
      `unknown or reaped job ${jobId}`,
    );
  const seen = new Set<number>();
  let owner: number | undefined = job.controlParent;
  while (owner !== undefined && owner !== 0 && !seen.has(owner)) {
    if (owner === callerPid) return true;
    seen.add(owner);
    owner = table.parentOf(owner);
  }
  return false;
}

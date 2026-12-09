import { ErrnoName } from "../../core/control/errno-name.ts";
import { EINTR } from "../../core/control/errno.js";
import {
  RestartClass,
  RestartError,
  runInterruptibleImport,
} from "../../core/control/signal-restart.js";
import { type ControlCells, controlLoad, controlWait } from "../control.js";
import { SigchldCode } from "../directory/admission.js";
import {
  collectDirectoryProcess,
  directoryProcesses,
  directoryState,
  isCollectedProcess,
  peekConfirmedDirectoryProcess,
} from "../directory.js";
import { dataViewSetInt32, objectFreeze } from "../intrinsics.ts";
import { claimWaitEvent, peekWaitEvent } from "../outcome.js";
import type { ProcessRecord } from "../table.js";
import {
  ProcessExitKind,
  ProcessWaitStateKind,
  checkedWaitIdOptions,
  checkedWaitIdSelector,
  ProcessErrno,
  ProcessError,
  Signal,
  WAITID_RESULT_BYTES,
  WaitFlag,
  WaitIdOptions,
  WaitIdType,
  type ProcessExit,
  type ProcessWaitStateEvent,
  type WaitIdResult,
  ObservationSourceKind,
} from "../types.js";
import type { SignalDispatcher } from "./signal-dispatcher.js";

const EMPTY_WAITID_RESULT: WaitIdResult = objectFreeze({
  pid: 0,
  code: 0,
  status: 0,
  uid: 0,
  signo: 0,
});

function waitIdResultFromExit(logicalPid: number, exit: ProcessExit): WaitIdResult {
  if (exit.kind === ProcessExitKind.EXITED) {
    return objectFreeze({
      pid: logicalPid,
      code: SigchldCode.CLD_EXITED,
      status: exit.code & 0xff,
      uid: 0,
      signo: Signal.SIGCHLD,
    });
  }
  if (exit.kind === ProcessExitKind.SIGNALED) {
    return objectFreeze({
      pid: logicalPid,
      code: SigchldCode.CLD_KILLED,
      status: exit.code & 0x7f,
      uid: 0,
      signo: Signal.SIGCHLD,
    });
  }
  return objectFreeze({
    pid: logicalPid,
    code: SigchldCode.CLD_EXITED,
    status:
      exit.kind === ProcessExitKind.START_FAILED && exit.error === ErrnoName.ENOENT ? 127 : 126,
    uid: 0,
    signo: Signal.SIGCHLD,
  });
}

function waitIdResultFromStateEvent(
  logicalPid: number,
  event: ProcessWaitStateEvent,
): WaitIdResult {
  if (event.kind === ProcessWaitStateKind.STOPPED) {
    return objectFreeze({
      pid: logicalPid,
      code: SigchldCode.CLD_STOPPED,
      status: event.code,
      uid: 0,
      signo: Signal.SIGCHLD,
    });
  }
  return objectFreeze({
    pid: logicalPid,
    code: SigchldCode.CLD_CONTINUED,
    status: Signal.SIGCONT,
    uid: 0,
    signo: Signal.SIGCHLD,
  });
}

type DirectoryChild = ReturnType<typeof directoryProcesses> extends Generator<infer T> ? T : never;

function matchesWaitSelector(
  child: DirectoryChild,
  idtype: number,
  id: number,
  targetPgid: number,
): boolean {
  if (idtype === WaitIdType.P_ALL) return true;
  if (idtype === WaitIdType.P_PID) return child.pid === id;
  return controlLoad(child.membership, 0) === targetPgid;
}

function tryConsumeDirectoryChild(
  directory: SharedArrayBuffer,
  child: DirectoryChild,
  options: number,
  onReaped: () => void,
): WaitIdResult | null {
  const nowait = (options & WaitIdOptions.WNOWAIT) !== 0;
  if (
    (options & WaitIdOptions.WEXITED) !== 0 &&
    controlLoad(child.confirmed) !== 0 &&
    controlLoad(child.jobConfirmed) !== 0
  ) {
    const handle = { directory, slot: child.slot, pid: child.pid };
    const exit = nowait ? peekConfirmedDirectoryProcess(handle) : collectDirectoryProcess(handle);
    if (exit) {
      if (!nowait) onReaped();
      return waitIdResultFromExit(child.processIdentity.pid, exit);
    }
  }
  if ((options & WaitIdOptions.WSTOPPED) !== 0) {
    const stop = nowait
      ? peekWaitEvent(child.signals.outcome, WaitFlag.UNTRACED)
      : claimWaitEvent(child.signals.outcome, WaitFlag.UNTRACED);
    if (stop) return waitIdResultFromStateEvent(child.processIdentity.pid, stop);
  }
  if ((options & WaitIdOptions.WCONTINUED) !== 0) {
    const cont = nowait
      ? peekWaitEvent(child.signals.outcome, WaitFlag.CONTINUED)
      : claimWaitEvent(child.signals.outcome, WaitFlag.CONTINUED);
    if (cont) return waitIdResultFromStateEvent(child.processIdentity.pid, cont);
  }
  return null;
}

function resolveTargetPgid(idtype: number, id: number, callerPgid: () => number): number {
  if (idtype !== WaitIdType.P_PGID) return 0;
  return id === 0 ? callerPgid() : id;
}

/**
 * Evaluate one non-blocking `waitid` pass over a shared process directory.
 * Throws `-ECHILD` if no matching child process exists, returns `EMPTY_WAITID_RESULT` if `WNOHANG`
 * is set with matching running children, or returns `null` when a blocking caller should park.
 */
export function waitIdDirectory(
  directory: SharedArrayBuffer,
  parentPid: number,
  idtype: number,
  id: number,
  options: number,
  resolveCallerPgid: () => number,
  onReaped: () => void,
): WaitIdResult | null {
  checkedWaitIdSelector(idtype, id);
  const checkedOptions = checkedWaitIdOptions(options);
  const targetPgid = resolveTargetPgid(idtype, id, resolveCallerPgid);
  let matchedAny = false;
  for (const child of directoryProcesses(directory)) {
    if (child.parentPid !== parentPid || child.processKind === "thread") continue;
    try {
      if (controlLoad(child.jobPending, 0) < 0) continue;
      if (!matchesWaitSelector(child, idtype, id, targetPgid)) continue;
      const result = tryConsumeDirectoryChild(directory, child, checkedOptions, onReaped);
      if (result) return result;
      matchedAny = true;
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
    }
  }
  if (!matchedAny) {
    throw new ProcessError(ProcessErrno.CHILD, "no matching child process");
  }
  return (checkedOptions & WaitIdOptions.WNOHANG) !== 0 ? EMPTY_WAITID_RESULT : null;
}

export interface SupervisorWaitIdHost {
  readonly records: readonly ProcessRecord[];
  readonly parentRecord: ProcessRecord;
  checkChildAccess(pid: number): boolean;
  reap(pid: number): ProcessExit;
}

function recordPgid(record: ProcessRecord): number | undefined {
  if (record.observation.kind === ObservationSourceKind.STANDALONE)
    return record.rootPid ?? record.pid;
  try {
    return controlLoad(directoryState(record.observation).membership, 0);
  } catch (error) {
    if (isCollectedProcess(error)) return undefined;
    throw error;
  }
}

function tryConsumeSupervisorChild(
  host: SupervisorWaitIdHost,
  record: ProcessRecord,
  options: number,
): WaitIdResult | null {
  const nowait = (options & WaitIdOptions.WNOWAIT) !== 0;
  if ((options & WaitIdOptions.WEXITED) !== 0 && record.result) {
    const exit = nowait ? record.result : host.reap(record.pid);
    return waitIdResultFromExit(record.processIdentity.pid, exit);
  }
  if ((options & WaitIdOptions.WSTOPPED) !== 0) {
    const stop = nowait
      ? peekWaitEvent(record.outcome, WaitFlag.UNTRACED)
      : claimWaitEvent(record.outcome, WaitFlag.UNTRACED);
    if (stop) return waitIdResultFromStateEvent(record.processIdentity.pid, stop);
  }
  if ((options & WaitIdOptions.WCONTINUED) !== 0) {
    const cont = nowait
      ? peekWaitEvent(record.outcome, WaitFlag.CONTINUED)
      : claimWaitEvent(record.outcome, WaitFlag.CONTINUED);
    if (cont) return waitIdResultFromStateEvent(record.processIdentity.pid, cont);
  }
  return null;
}

/** Evaluate one non-blocking `waitid` pass over an in-process `ProcessSupervisor` table. */
export function waitIdSupervisor(
  host: SupervisorWaitIdHost,
  parentPid: number,
  idtype: number,
  id: number,
  options: number,
): WaitIdResult | null {
  checkedWaitIdSelector(idtype, id);
  const checked = checkedWaitIdOptions(options);
  const targetPgid = resolveTargetPgid(idtype, id, () => {
    const pgid = recordPgid(host.parentRecord);
    if (pgid === undefined) {
      throw new ProcessError(ProcessErrno.SRCH, "caller process was collected");
    }
    return pgid;
  });
  let matchedAny = false;
  for (let i = 0; i < host.records.length; i++) {
    const record = host.records[i]!;
    if (record.parentPid !== parentPid || record.processKind === "thread") continue;
    if (idtype === WaitIdType.P_PID && record.pid !== id) continue;
    if (idtype === WaitIdType.P_PGID && recordPgid(record) !== targetPgid) continue;
    if (!host.checkChildAccess(record.pid)) continue;
    const result = tryConsumeSupervisorChild(host, record, checked);
    if (result) return result;
    matchedAny = true;
  }
  if (!matchedAny) {
    throw new ProcessError(ProcessErrno.CHILD, "no matching child process");
  }
  return (checked & WaitIdOptions.WNOHANG) !== 0 ? EMPTY_WAITID_RESULT : null;
}

export interface WaitIdImportHost {
  readonly dispatcher?: SignalDispatcher;
  readonly wake?: Int32Array;
  readonly word: ControlCells;
  readonly waitTimeout: number;
  readonly wait?: (milliseconds: number, word: ControlCells, expected: number) => void;
  registerWaitWake?(): (() => void) | undefined;
  span(ptr: number, length: number): Uint8Array;
  view(ptr: number, length: number): DataView;
  checkFatal(): void;
  afterJobControlAction(): void;
  pending(): boolean;
  query(idtype: number, id: number, options: number): WaitIdResult | null;
}

function writeWaitIdResult(view: DataView, result: WaitIdResult): void {
  dataViewSetInt32(view, 0, result.pid | 0, true);
  dataViewSetInt32(view, 4, result.code | 0, true);
  dataViewSetInt32(view, 8, result.status | 0, true);
  dataViewSetInt32(view, 12, result.uid | 0, true);
  dataViewSetInt32(view, 16, result.signo | 0, true);
}

/** Shared `runtime_proc.waitid` host ABI execution with `RestartClass.SYS` and `memory.grow()` revalidation. */
export function runWaitIdImport(
  host: WaitIdImportHost,
  idtype: number,
  id: number,
  options: number,
  outPtr: number,
): number {
  checkedWaitIdSelector(idtype, id);
  const checked = checkedWaitIdOptions(options);
  // Validate output span strictly before any scan or consumption.
  host.span(outPtr, WAITID_RESULT_BYTES);
  if ((checked & WaitIdOptions.WNOHANG) !== 0) {
    return runInterruptibleImport(
      host.dispatcher,
      () => {
        host.checkFatal();
        host.span(outPtr, WAITID_RESULT_BYTES);
        const result = host.query(idtype, id, checked);
        writeWaitIdResult(host.view(outPtr, WAITID_RESULT_BYTES), result ?? EMPTY_WAITID_RESULT);
        return 0;
      },
      () => -EINTR,
    );
  }
  const release = host.registerWaitWake?.();
  const pollWaitId = (): number => {
    for (;;) {
      host.checkFatal();
      const sequence = controlLoad(host.word, 0);
      host.afterJobControlAction();
      // Re-validate output span in case a restarted signal handler grew guest memory.
      host.span(outPtr, WAITID_RESULT_BYTES);
      const result = host.query(idtype, id, checked);
      if (result !== null) {
        writeWaitIdResult(host.view(outPtr, WAITID_RESULT_BYTES), result);
        return 0;
      }
      host.checkFatal();
      if (host.pending()) throw new RestartError(RestartClass.SYS);
      if (host.wait) host.wait(host.waitTimeout, host.word, sequence);
      else controlWait(host.word, 0, sequence, host.waitTimeout);
    }
  };
  try {
    return runInterruptibleImport(host.dispatcher, pollWaitId, () => -EINTR);
  } finally {
    release?.();
  }
}

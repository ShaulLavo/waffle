import { commandTransferFailed } from "../command-transfer.js";
import { controlLoad, controlStore } from "../control.js";
import {
  directoryControls,
  directoryProcesses,
  directoryState,
  findDirectoryJob,
  findDirectoryProcess,
  isCollectedProcess,
  settleDirectoryJobLifetimes,
  wakeDirectory,
  type DirectoryHandle,
} from "../directory.js";
import { hasLiveDirectoryLeader } from "./directory-siblings.js";
import { readOutcome } from "../outcome.js";
import {
  checkedSignalNumber,
  requestSignal,
  resetImageSignals,
  terminateSignal,
  wakeParkWord,
  type SignalRequestResult,
  type SignalTransport,
} from "../signals.js";
import { ProcessErrno, ProcessError, Signal } from "../types.js";
import type { OwnerImage, OwnerRoot } from "./spawn.js";

type DirectoryProcess = ReturnType<typeof directoryState>;

export interface OwnerSignalTarget {
  readonly slot: number;
  readonly pid: number;
}

export interface GuestSignalOutcome {
  readonly pids: readonly number[];
  readonly fatalPids: readonly number[];
  readonly signal: number;
}

export interface PageSignalOutcome {
  readonly found: boolean;
  readonly delivered: boolean;
  readonly pids: readonly number[];
  readonly fatalPids: readonly number[];
}

export interface ExecCommitOutcome {
  readonly ok: boolean;
  readonly fatal: number;
  readonly errno?: number;
}

const fail = (errno: number, message: string) => new ProcessError(errno, message);

function primaryPark(root: OwnerRoot, pid: number): Int32Array | undefined {
  const parks = root.imageParks?.get(pid);
  if (!parks || parks.size === 0) return undefined;
  return parks.values().next().value;
}

function transportWithPark(
  root: OwnerRoot,
  target: DirectoryProcess,
): { readonly transport: SignalTransport; readonly primary: Int32Array | undefined } {
  const primary = primaryPark(root, target.pid);
  return {
    transport: primary ? { ...target.signals, park: primary } : target.signals,
    primary,
  };
}

function wakeRootParks(root: OwnerRoot, pid: number, skip?: Int32Array): void {
  const parks = root.imageParks?.get(pid);
  if (!parks) return;
  for (const park of parks) {
    if (park !== skip) wakeParkWord(park);
  }
}

/** Sweep caller-fatal jobs in `root`, revoking pipe holds for any newly killed members. */
function sweepRoot(root: OwnerRoot): number[] {
  const swept: number[] = [];
  settleDirectoryJobLifetimes(root.directory, swept);
  for (const pid of swept) {
    root.pipes.revoke(pid);
    wakeRootParks(root, pid);
  }
  return swept;
}

/** Verify the requesting image is still current and alive after sweeping closing jobs. */
export function checkSignalCaller(image: OwnerImage): number[] {
  if (image.retired) throw fail(ProcessErrno.SRCH, "signaling image has retired");
  const state = directoryState(image.handle);
  if (controlLoad(state.imageAdmission) !== image.generation)
    throw fail(ProcessErrno.SRCH, "signaling image is no longer current");
  const swept = sweepRoot(image.root);
  if (readOutcome(state.signals.outcome)) throw fail(ProcessErrno.SRCH, "process has exited");
  if (commandTransferFailed(image.commandTransfer))
    throw fail(ProcessErrno.SRCH, "command transfer cleanup failed");
  return swept;
}

function findLiveTarget(handle: DirectoryHandle, pid: number): DirectoryProcess {
  try {
    const state = findDirectoryProcess(handle, pid);
    if (state && controlLoad(state.jobPending, 0) >= 0) return state;
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
  }
  throw fail(ProcessErrno.SRCH, `unknown process ${pid}`);
}

function findProcessInRoot(root: OwnerRoot, pid: number): DirectoryProcess | undefined {
  for (const state of directoryProcesses(root.directory)) if (state.pid === pid) return state;
  return undefined;
}

function resolveCapturedTargets(
  root: OwnerRoot,
  targets: readonly OwnerSignalTarget[],
): DirectoryProcess[] {
  const resolved: DirectoryProcess[] = [];
  for (const target of targets) {
    const state = loadCapturedTarget(root.directory, target);
    if (state) resolved.push(state);
  }
  return resolved;
}

function loadCapturedTarget(
  directory: SharedArrayBuffer,
  target: OwnerSignalTarget,
): DirectoryProcess | undefined {
  try {
    const state = directoryState({ directory, slot: target.slot, pid: target.pid });
    return readOutcome(state.signals.outcome) === null ? state : undefined;
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return undefined;
  }
}

export interface LogicalGroupTarget {
  readonly primary: DirectoryProcess;
  readonly members: readonly DirectoryProcess[];
}

function deliverOne(
  root: OwnerRoot,
  target: DirectoryProcess,
  signal: number,
  collective: boolean,
  localSignal: boolean,
): SignalRequestResult | undefined {
  const { transport, primary } = transportWithPark(root, target);
  try {
    const result = requestSignal(transport, signal, localSignal);
    if (result.action === "default" || result.action === "handled") {
      wakeRootParks(root, target.pid, primary);
    }
    return result;
  } catch (error) {
    if (!collective || !isCollectedProcess(error)) throw error;
    return undefined;
  }
}

function terminateMember(root: OwnerRoot, target: DirectoryProcess, signal: number): boolean {
  const { transport, primary } = transportWithPark(root, target);
  try {
    const terminated = terminateSignal(transport, signal);
    if (terminated) wakeRootParks(root, target.pid, primary);
    return terminated || isFatalTarget(target, true);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return false;
  }
}

function terminateLogicalSiblings(
  root: OwnerRoot,
  members: readonly DirectoryProcess[],
  primaryPid: number,
  signal: number,
  pids: number[],
  fatalSet: Set<number>,
): void {
  for (const member of members) {
    if (member.pid === primaryPid) continue;
    if (!terminateMember(root, member, signal)) continue;
    fatalSet.add(member.pid);
    if (!pids.includes(member.pid)) pids.push(member.pid);
  }
}

function isFatalTarget(target: DirectoryProcess, collective: boolean): boolean {
  try {
    return readOutcome(target.signals.outcome)?.kind === "signaled";
  } catch (error) {
    if (!collective || !isCollectedProcess(error)) throw error;
    return false;
  }
}

function deliverOwnerTargets(
  root: OwnerRoot,
  targets: readonly DirectoryProcess[],
  signal: number,
  collective: boolean,
  preSwept: readonly number[],
): GuestSignalOutcome & { readonly delivered: boolean } {
  const pids: number[] = [];
  let delivered = false;
  for (const target of targets) {
    pids.push(target.pid);
    const localSignal =
      !collective &&
      target.processKind === "thread" &&
      hasLiveDirectoryLeader(root.directory, target.processIdentity.pid, target.pid);
    const result = deliverOne(root, target, signal, collective, localSignal);
    if (result && result.action !== "settled") delivered = true;
  }
  const postSwept = sweepRoot(root);
  const fatalSet = new Set<number>(preSwept);
  for (const target of targets) if (isFatalTarget(target, collective)) fatalSet.add(target.pid);
  for (const pid of postSwept) fatalSet.add(pid);
  const fatalPids = Array.from(fatalSet);
  for (const pid of fatalPids) root.pipes.revoke(pid);
  for (const pid of fatalPids) if (!pids.includes(pid)) pids.push(pid);
  wakeDirectory(root.directory);
  return { delivered, pids, fatalPids, signal };
}

function deliverLogicalTarget(
  root: OwnerRoot,
  target: LogicalGroupTarget,
  signal: number,
  pids: number[],
  fatalSet: Set<number>,
): boolean {
  const candidates = [target.primary].concat(
    target.members.filter((member) => member.pid !== target.primary.pid),
  );
  for (const candidate of candidates) {
    const result = deliverOne(root, candidate, signal, true, false);
    if (!result || result.action === "settled") continue;
    pids.push(candidate.pid);
    if (result.action === "default" && result.outcome?.kind === "signaled") {
      fatalSet.add(candidate.pid);
      terminateLogicalSiblings(
        root,
        target.members,
        candidate.pid,
        result.outcome.code,
        pids,
        fatalSet,
      );
    }
    return true;
  }
  pids.push(target.primary.pid);
  return false;
}

/**
 * Group signal delivery: SIGKILL retires every execution row of every targeted logical process;
 * catchable signals deliver once to each logical process's first unexited candidate row (falling
 * back to another member if the primary settled or was collected after selection), and when that
 * delivery claims a fatal signaled outcome, retire every remaining unexited execution row of that
 * logical process too (including reserved or running typed threads in independent jobs).
 */
export function deliverOwnerGroupTargets(
  root: OwnerRoot,
  targets: readonly LogicalGroupTarget[],
  signal: number,
  preSwept: readonly number[],
): GuestSignalOutcome & { readonly delivered: boolean } {
  if (signal === Signal.SIGKILL) {
    const allMembers = targets.flatMap((target) => target.members);
    return deliverOwnerTargets(root, allMembers, Signal.SIGKILL, true, preSwept);
  }
  const pids: number[] = [];
  const fatalSet = new Set<number>(preSwept);
  let delivered = false;
  for (const target of targets) {
    if (deliverLogicalTarget(root, target, signal, pids, fatalSet)) delivered = true;
  }
  const postSwept = sweepRoot(root);
  for (const target of targets)
    for (const member of target.members) if (isFatalTarget(member, true)) fatalSet.add(member.pid);
  for (const pid of postSwept) fatalSet.add(pid);
  const fatalPids = Array.from(fatalSet);
  for (const pid of fatalPids) root.pipes.revoke(pid);
  for (const pid of fatalPids) if (!pids.includes(pid)) pids.push(pid);
  wakeDirectory(root.directory);
  return { delivered, pids, fatalPids, signal };
}

/** Guest `kill(pid, sig)` serialized on the process owner. */
export function serveGuestKillPid(
  image: OwnerImage,
  pid: number,
  signal: number,
): GuestSignalOutcome {
  const preSwept = checkSignalCaller(image);
  const sig = checkedSignalNumber(signal);
  const target = findLiveTarget(image.handle, pid);
  const allowed = directoryControls(
    image.root.directory,
    () => {
      controlLoad(target.controlParent);
      return target.pid;
    },
    image.handle.pid,
  );
  if (!allowed) throw fail(ProcessErrno.PERM, "process is outside the caller's ancestry");
  return deliverOwnerTargets(image.root, [target], sig, false, preSwept);
}

/** Guest `killJob(job, sig)` (including SIGKILL) serialized on the process owner. */
export function serveGuestKillJob(
  image: OwnerImage,
  job: number,
  signal: number,
): GuestSignalOutcome {
  const preSwept = checkSignalCaller(image);
  const sig = checkedSignalNumber(signal);
  const group = findDirectoryJob(image.root.directory, job);
  if (!group)
    throw fail(
      image.root.identities.hasJob(job) ? ProcessErrno.CHILD : ProcessErrno.SRCH,
      `unknown or collected job ${job}`,
    );
  assertJobControl(image, group.controlParent, job);
  const targets: DirectoryProcess[] = [];
  for (const state of directoryProcesses(image.root.directory))
    if (state.job === job) targets.push(state);
  return deliverOwnerTargets(image.root, targets, sig, true, preSwept);
}

function assertJobControl(
  image: OwnerImage,
  controlParent: DirectoryProcess["controlParent"],
  job: number,
): void {
  try {
    const owns =
      directoryControls(image.root.directory, () => controlLoad(controlParent), image.handle.pid) &&
      directoryControls(
        image.root.directory,
        () => controlLoad(controlParent),
        image.handle.pid,
        true,
      );
    if (!owns) throw fail(ProcessErrno.PERM, "job is not owned by the caller");
  } catch (error) {
    if (isCollectedProcess(error)) throw fail(ProcessErrno.CHILD, `job ${job} has been collected`);
    throw error;
  }
}

/** Page PID signal serialized on the process owner. */
export function servePageSignalPid(
  root: OwnerRoot,
  pid: number,
  signal: number,
): PageSignalOutcome {
  const sig = checkedSignalNumber(signal);
  const preSwept = sweepRoot(root);
  const target = findProcessInRoot(root, pid);
  if (!target) {
    if (preSwept.length) wakeDirectory(root.directory);
    return { found: false, delivered: false, pids: preSwept, fatalPids: preSwept };
  }
  const outcome = deliverOwnerTargets(root, [target], sig, false, preSwept);
  return {
    found: true,
    delivered: outcome.delivered,
    pids: outcome.pids,
    fatalPids: outcome.fatalPids,
  };
}

/** Page job signal (including SIGKILL) serialized on the process owner. */
export function servePageSignalJob(
  root: OwnerRoot,
  job: number,
  signal: number,
): PageSignalOutcome {
  const sig = checkedSignalNumber(signal);
  const preSwept = sweepRoot(root);
  const targets: DirectoryProcess[] = [];
  for (const state of directoryProcesses(root.directory))
    if (state.job === job) targets.push(state);
  const outcome = deliverOwnerTargets(root, targets, sig, true, preSwept);
  return {
    found: targets.length > 0,
    delivered: outcome.delivered,
    pids: outcome.pids,
    fatalPids: outcome.fatalPids,
  };
}

/** Page captured-target fanout (e.g. terminal SIGWINCH) serialized on the process owner. */
export function servePageSignalTargets(
  root: OwnerRoot,
  targets: readonly OwnerSignalTarget[],
  signal: number,
): PageSignalOutcome {
  const sig = checkedSignalNumber(signal);
  const preSwept = sweepRoot(root);
  const resolved = resolveCapturedTargets(root, targets);
  const outcome = deliverOwnerTargets(root, resolved, sig, true, preSwept);
  return {
    found: resolved.length > 0,
    delivered: outcome.delivered,
    pids: outcome.pids,
    fatalPids: outcome.fatalPids,
  };
}

/**
 * Irrevocable exec-commit turn serialized on the process owner: verifies the fenced generation,
 * resets handled signals in ascending order while preserving blocked pending deliveries, and
 * immediately claims the fatal outcome for the lowest unblocked pending terminating signal.
 */
export function serveExecCommit(
  root: OwnerRoot,
  slot: number,
  pid: number,
  generation: number,
): ExecCommitOutcome {
  const preSwept = sweepRoot(root);
  let state: DirectoryProcess;
  try {
    state = directoryState({ directory: root.directory, slot, pid });
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    if (preSwept.length) wakeDirectory(root.directory);
    return { ok: false, fatal: 0, errno: ProcessErrno.SRCH };
  }
  if (controlLoad(state.imageAdmission) !== -generation || readOutcome(state.signals.outcome)) {
    if (preSwept.length) wakeDirectory(root.directory);
    return { ok: false, fatal: 0, errno: ProcessErrno.SRCH };
  }
  const { transport, primary } = transportWithPark(root, state);
  const fatal = resetImageSignals(state.signals.signalState, state.signals.interrupt, transport);
  controlStore(state.execCommitted, 0, 1);
  if (fatal) {
    wakeRootParks(root, pid, primary);
    root.pipes.revoke(pid);
    sweepRoot(root);
  }
  wakeDirectory(root.directory);
  return { ok: true, fatal };
}

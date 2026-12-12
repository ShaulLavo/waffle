import { commitMemoryImage } from "../directory/memory-pages.js"
import { commandTransferFailed } from "../command-transfer.js"
import { SIGSET_BYTES } from "../../core/control/signal-restart.js"
import { controlLoad, controlStore } from "../control.js"
import { NO_SIGCHLD_INFO, SigchldCode, SigchldFlags } from "../directory/admission.js"
import {
  directoryControls,
  directoryLogicalMembers,
  directoryProcesses,
  directoryState,
  findDirectoryJob,
  findDirectoryProcess,
  isCollectedProcess,
  settleDirectoryJobLifetimes,
  wakeDirectory,
  type DirectoryHandle,
} from "../directory.js"
import { atomicsStore } from "../intrinsics.ts"
import { hasLiveDirectoryLeader } from "./directory-siblings.js"
import { claimOutcome, readOutcome } from "../outcome.js"
import { installExecGeneration } from "./threads.js"
import { readArbiter, ArbiterState } from "../directory/arbiter.js"
import { failures } from "../start-errno.js"
import {
  checkedSignalNumber,
  isCatchableSignal,
  isJobControlSignal,
  requestSignal,
  resetImageSignalsWithStop,
  SIGNAL_PENDING,
  terminateSignal,
  wakeParkWord,
  type SignalRequestResult,
  type SignalTransport,
  SignalAction,
} from "../signals.js"
import { ProcessExitKind, ProcessErrno, ProcessError, Signal } from "../types.js"
import type { OwnerImage, OwnerRoot } from "./spawn.js"
import { clearParentStartReceipts, publishSigchld } from "./sigchld.js"
import {
  addLogicalMember,
  removeLogicalMember,
  deliverLogicalJobControlSignal,
  isOrphanedProcessGroupLive,
  requestLogicalStop,
} from "./stop.js"

type DirectoryProcess = ReturnType<typeof directoryState>

/** Encode a 64-bit signal mask reply payload in little-endian wire order. */
export function encodeSignalMaskReply(mask: bigint): Uint8Array {
  const out = new Uint8Array(SIGSET_BYTES)
  new DataView(out.buffer).setBigUint64(0, mask, true)
  return out
}

/** Register an owner image's per-lane socket park word for timer-free owner signal wakes (I10). */
export function addImagePark(root: OwnerRoot, pid: number, park: Int32Array): void {
  const map = root.imageParks
  if (!map) return
  let set = map.get(pid)
  if (!set) {
    set = new Set()
    map.set(pid, set)
  }
  set.add(park)
}

/** Unregister (and optionally wake) an image's park word prior to `image-settled` (I10/I13). */
export function clearImagePark(image: OwnerImage, wake: boolean): void {
  const park = image.park
  if (!park) return
  image.park = undefined
  const set = image.root.imageParks?.get(image.handle.pid)
  set?.delete(park)
  if (set && set.size === 0) image.root.imageParks?.delete(image.handle.pid)
  if (wake) wakeParkWord(park)
}

export interface OwnerSignalTarget {
  readonly slot: number
  readonly pid: number
}

export interface GuestSignalOutcome {
  readonly pids: readonly number[]
  readonly fatalPids: readonly number[]
  readonly signal: number
}

export interface PageSignalOutcome {
  readonly found: boolean
  readonly delivered: boolean
  readonly pids: readonly number[]
  readonly fatalPids: readonly number[]
}

export interface ExecCommitOutcome {
  readonly ok: boolean
  readonly fatal: number
  readonly errno?: number
}

const fail = (errno: number, message: string) => new ProcessError(errno, message)

/** The park of the process's main image, whose front-end takes the process's signals. */
function primaryPark(root: OwnerRoot, pid: number): Int32Array | undefined {
  const main = root.threads?.mainImage(pid)?.park
  if (main) return main
  const parks = root.imageParks?.get(pid)
  if (!parks || parks.size === 0) return undefined
  return parks.values().next().value
}

function transportWithPark(
  root: OwnerRoot,
  target: DirectoryProcess,
): { readonly transport: SignalTransport; readonly primary: Int32Array | undefined } {
  const primary = primaryPark(root, target.pid)
  return {
    transport: primary ? { ...target.signals, park: primary } : target.signals,
    primary,
  }
}

function wakeRootParks(root: OwnerRoot, pid: number, skip?: Int32Array): void {
  const parks = root.imageParks?.get(pid)
  if (!parks) return
  for (const park of parks) {
    if (park !== skip) wakeParkWord(park)
  }
}

/** Sweep caller-fatal jobs in `root`, revoking pipe holds for any newly killed members. */
function sweepRoot(root: OwnerRoot): number[] {
  const swept: number[] = []
  settleDirectoryJobLifetimes(root.directory, swept)
  for (const pid of swept) {
    root.pipes.revoke(pid)
    wakeRootParks(root, pid)
  }
  return swept
}

/** The requesting image's row, provided the image has not retired and is still its epoch's. */
function currentCallerRow(image: OwnerImage): DirectoryProcess {
  if (image.retired) throw fail(ProcessErrno.SRCH, "signaling image has retired")
  const state = directoryState(image.handle)
  if (controlLoad(state.imageAdmission) !== image.generation)
    throw fail(ProcessErrno.SRCH, "signaling image is no longer current")
  return state
}

function checkCallerAlive(image: OwnerImage, state: DirectoryProcess): void {
  if (readOutcome(state.signals.outcome)) throw fail(ProcessErrno.SRCH, "process has exited")
  if (commandTransferFailed(image.commandTransfer))
    throw fail(ProcessErrno.SRCH, "command transfer cleanup failed")
}

/** Verify the requesting image is still current and alive after sweeping closing jobs. */
export function checkSignalCaller(image: OwnerImage): number[] {
  const state = currentCallerRow(image)
  const swept = sweepRoot(image.root)
  checkCallerAlive(image, state)
  return swept
}

/**
 * Verify the requesting image is still current and alive without sweeping closing jobs, for a
 * request that reads or changes only the image's own state.
 */
export function checkImageCaller(image: OwnerImage): void {
  checkCallerAlive(image, currentCallerRow(image))
}

function findLiveTarget(handle: DirectoryHandle, pid: number): DirectoryProcess {
  try {
    const state = findDirectoryProcess(handle, pid)
    if (state && controlLoad(state.jobPending, 0) >= 0) return state
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
  throw fail(ProcessErrno.SRCH, `unknown process ${pid}`)
}

function findProcessInRoot(root: OwnerRoot, pid: number): DirectoryProcess | undefined {
  for (const state of directoryProcesses(root.directory)) if (state.pid === pid) return state
  return undefined
}

function resolveCapturedTargets(
  root: OwnerRoot,
  targets: readonly OwnerSignalTarget[],
): DirectoryProcess[] {
  const resolved: DirectoryProcess[] = []
  for (const target of targets) {
    const state = loadCapturedTarget(root.directory, target)
    if (state) resolved.push(state)
  }
  return resolved
}

function loadCapturedTarget(
  directory: SharedArrayBuffer,
  target: OwnerSignalTarget,
): DirectoryProcess | undefined {
  try {
    const state = directoryState({ directory, slot: target.slot, pid: target.pid })
    return readOutcome(state.signals.outcome) === null ? state : undefined
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return undefined
  }
}

export interface LogicalGroupTarget {
  readonly primary: DirectoryProcess
  readonly members: readonly DirectoryProcess[]
}

function deliverOne(
  root: OwnerRoot,
  target: DirectoryProcess,
  signal: number,
  collective: boolean,
  localSignal: boolean,
  senderLogicalPid = 0,
): SignalRequestResult | undefined {
  if (signal === Signal.SIGCHLD) {
    return publishSigchld(root, target, {
      pid: senderLogicalPid,
      code: SigchldCode.SI_USER,
      status: 0,
    })
  }
  const { transport, primary } = transportWithPark(root, target)
  try {
    const result = requestSignal(transport, signal, localSignal)
    if (result.action === SignalAction.DEFAULT || result.action === SignalAction.HANDLED) {
      wakeRootParks(root, target.pid, primary)
    }
    return result
  } catch (error) {
    if (!collective || !isCollectedProcess(error)) throw error
    return undefined
  }
}

function terminateMember(root: OwnerRoot, target: DirectoryProcess, signal: number): boolean {
  const { transport, primary } = transportWithPark(root, target)
  try {
    const terminated = terminateSignal(transport, signal)
    if (terminated) wakeRootParks(root, target.pid, primary)
    return terminated || isFatalTarget(target, true)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return false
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
    if (member.pid === primaryPid) continue
    if (!terminateMember(root, member, signal)) continue
    fatalSet.add(member.pid)
    if (!pids.includes(member.pid)) pids.push(member.pid)
  }
}

function isFatalTarget(target: DirectoryProcess, collective: boolean): boolean {
  try {
    return readOutcome(target.signals.outcome)?.kind === ProcessExitKind.SIGNALED
  } catch (error) {
    if (!collective || !isCollectedProcess(error)) throw error
    return false
  }
}

function finalizeJobControlDelivery(
  root: OwnerRoot,
  pidSet: Set<number>,
  preSwept: readonly number[],
): { readonly pids: number[]; readonly fatalPids: number[] } {
  const postSwept = sweepRoot(root)
  const fatalSet = new Set<number>(preSwept)
  for (const pid of postSwept) fatalSet.add(pid)
  const fatalPids = Array.from(fatalSet)
  for (const pid of fatalPids) {
    root.pipes.revoke(pid)
    pidSet.add(pid)
  }
  wakeDirectory(root.directory)
  return { pids: Array.from(pidSet), fatalPids }
}

function deliverJobControlTargets(
  root: OwnerRoot,
  targets: readonly DirectoryProcess[],
  signal: number,
  preSwept: readonly number[],
): GuestSignalOutcome & { readonly delivered: boolean } {
  const seen = new Set<number>()
  const pidSet = new Set<number>()
  let delivered = false
  for (const target of targets) {
    const logicalPid = target.processIdentity.pid
    if (seen.has(logicalPid)) continue
    seen.add(logicalPid)
    const members = directoryLogicalMembers(root.directory, logicalPid)
    const result = deliverLogicalJobControlSignal(root, logicalPid, members, signal)
    if (result.delivered) delivered = true
    for (const pid of result.pids) pidSet.add(pid)
  }
  const { pids, fatalPids } = finalizeJobControlDelivery(root, pidSet, preSwept)
  return { delivered, pids, fatalPids, signal }
}

function deliverOwnerTargets(
  root: OwnerRoot,
  selected: readonly DirectoryProcess[],
  signal: number,
  collective: boolean,
  preSwept: readonly number[],
  senderLogicalPid = 0,
): GuestSignalOutcome & { readonly delivered: boolean } {
  // A directed catchable signal has no recipient on a member. Collective job control
  // still stops and resumes every execution row, even after the leader exits.
  const jobControl = isJobControlSignal(signal)
  const leadersOnly = isCatchableSignal(signal) && !(collective && jobControl)
  const targets =
    leadersOnly && selected.some((row) => row.processKind === "thread")
      ? selected.filter((row) => row.processKind === "process")
      : selected
  if (jobControl) return deliverJobControlTargets(root, targets, signal, preSwept)
  const pids: number[] = []
  const localTargets = new Set<number>()
  let delivered = false
  for (const target of targets) {
    pids.push(target.pid)
    const localSignal =
      !collective &&
      target.processKind === "thread" &&
      hasLiveDirectoryLeader(root.directory, target.processIdentity.pid, target.pid)
    if (localSignal) localTargets.add(target.pid)
    const result = deliverOne(root, target, signal, collective, localSignal, senderLogicalPid)
    if (result && result.action !== SignalAction.SETTLED) delivered = true
  }
  const postSwept = sweepRoot(root)
  const fatalSet = new Set<number>(preSwept)
  for (const target of targets) {
    if (!isFatalTarget(target, collective)) continue
    fatalSet.add(target.pid)
    if (!localTargets.has(target.pid)) {
      root.timers?.cancelProcessTimers(target.processIdentity.pid)
    }
  }
  for (const pid of postSwept) fatalSet.add(pid)
  const fatalPids = Array.from(fatalSet)
  for (const pid of fatalPids) root.pipes.revoke(pid)
  for (const pid of fatalPids) if (!pids.includes(pid)) pids.push(pid)
  wakeDirectory(root.directory)
  return { delivered, pids, fatalPids, signal }
}

function deliverLogicalTarget(
  root: OwnerRoot,
  target: LogicalGroupTarget,
  signal: number,
  pids: number[],
  fatalSet: Set<number>,
  senderLogicalPid = 0,
): boolean {
  const leader = target.primary
  if (leader.processKind === "thread") return false
  const result = deliverOne(root, leader, signal, true, false, senderLogicalPid)
  pids.push(leader.pid)
  if (!result || result.action === SignalAction.SETTLED) return false
  if (result.action === SignalAction.DEFAULT && result.outcome?.kind === ProcessExitKind.SIGNALED) {
    fatalSet.add(leader.pid)
    root.timers?.cancelProcessTimers(leader.processIdentity.pid)
    terminateLogicalSiblings(root, target.members, leader.pid, result.outcome.code, pids, fatalSet)
  }
  return true
}

export interface GroupSignalDeliveryOptions {
  readonly callerLogicalPid?: number
  readonly isOrphaned?: boolean
}

export interface GroupSignalDeliveryOutcome extends GuestSignalOutcome {
  readonly delivered: boolean
  readonly callerStopped: boolean
  readonly callerHandled: boolean
}

function deliverOwnerGroupJobControl(
  root: OwnerRoot,
  targets: readonly LogicalGroupTarget[],
  signal: number,
  preSwept: readonly number[],
  options?: GroupSignalDeliveryOptions,
): GroupSignalDeliveryOutcome {
  const pidSet = new Set<number>()
  let delivered = false
  let callerStopped = false
  let callerHandled = false
  for (const target of targets) {
    const logicalPid = target.primary.processIdentity.pid
    const isCaller = options?.callerLogicalPid === logicalPid
    const result = deliverLogicalJobControlSignal(root, logicalPid, target.members, signal, options)
    if (result.delivered) delivered = true
    if (isCaller) {
      callerStopped = result.stopped
      callerHandled = result.handled
    }
    for (const pid of result.pids) pidSet.add(pid)
  }
  const { pids, fatalPids } = finalizeJobControlDelivery(root, pidSet, preSwept)
  return { delivered, pids, fatalPids, signal, callerStopped, callerHandled }
}

/**
 * Group signal delivery: SIGKILL retires every execution row of every targeted logical process;
 * job-control signals (18..22) route through `deliverLogicalJobControlSignal`; other catchable
 * signals deliver once to each logical process's leader. When that delivery
 * claims a fatal signaled outcome, retire every remaining unexited execution row of that logical
 * process too (including reserved or running typed threads in independent jobs).
 */
export function deliverOwnerGroupTargets(
  root: OwnerRoot,
  targets: readonly LogicalGroupTarget[],
  signal: number,
  preSwept: readonly number[],
  options?: GroupSignalDeliveryOptions,
): GroupSignalDeliveryOutcome {
  if (signal === Signal.SIGKILL) {
    const allMembers = targets.flatMap((target) => target.members)
    return {
      ...deliverOwnerTargets(root, allMembers, Signal.SIGKILL, true, preSwept),
      callerStopped: false,
      callerHandled: false,
    }
  }
  if (isJobControlSignal(signal)) {
    return deliverOwnerGroupJobControl(root, targets, signal, preSwept, options)
  }
  const pids: number[] = []
  const fatalSet = new Set<number>(preSwept)
  let delivered = false
  const senderLogicalPid = options?.callerLogicalPid ?? 0
  for (const target of targets) {
    if (deliverLogicalTarget(root, target, signal, pids, fatalSet, senderLogicalPid))
      delivered = true
  }
  const postSwept = sweepRoot(root)
  for (const target of targets)
    for (const member of target.members) if (isFatalTarget(member, true)) fatalSet.add(member.pid)
  for (const pid of postSwept) fatalSet.add(pid)
  const fatalPids = Array.from(fatalSet)
  for (const pid of fatalPids) root.pipes.revoke(pid)
  for (const pid of fatalPids) if (!pids.includes(pid)) pids.push(pid)
  wakeDirectory(root.directory)
  return { delivered, pids, fatalPids, signal, callerStopped: false, callerHandled: false }
}

/** Guest `kill(pid, sig)` serialized on the process owner. */
export function serveGuestKillPid(
  image: OwnerImage,
  pid: number,
  signal: number,
): GuestSignalOutcome {
  const preSwept = checkSignalCaller(image)
  const sig = checkedSignalNumber(signal)
  const target = findLiveTarget(image.handle, pid)
  const allowed = directoryControls(
    image.root.directory,
    () => {
      controlLoad(target.controlParent)
      return target.pid
    },
    image.handle.pid,
  )
  if (!allowed) throw fail(ProcessErrno.PERM, "process is outside the caller's ancestry")
  const senderLogicalPid = directoryState(image.handle).processIdentity.pid
  return deliverOwnerTargets(image.root, [target], sig, false, preSwept, senderLogicalPid)
}

/** Guest `killJob(job, sig)` (including SIGKILL) serialized on the process owner. */
export function serveGuestKillJob(
  image: OwnerImage,
  job: number,
  signal: number,
): GuestSignalOutcome {
  const preSwept = checkSignalCaller(image)
  const sig = checkedSignalNumber(signal)
  const group = findDirectoryJob(image.root.directory, job)
  if (!group)
    throw fail(
      image.root.identities.hasJob(job) ? ProcessErrno.CHILD : ProcessErrno.SRCH,
      `unknown or collected job ${job}`,
    )
  assertJobControl(image, group.controlParent, job)
  const targets: DirectoryProcess[] = []
  for (const state of directoryProcesses(image.root.directory))
    if (state.job === job) targets.push(state)
  const senderLogicalPid = directoryState(image.handle).processIdentity.pid
  return deliverOwnerTargets(image.root, targets, sig, true, preSwept, senderLogicalPid)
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
      )
    if (!owns) throw fail(ProcessErrno.PERM, "job is not owned by the caller")
  } catch (error) {
    if (isCollectedProcess(error)) throw fail(ProcessErrno.CHILD, `job ${job} has been collected`)
    throw error
  }
}

/** Page PID signal serialized on the process owner. */
export function servePageSignalPid(
  root: OwnerRoot,
  pid: number,
  signal: number,
): PageSignalOutcome {
  const sig = checkedSignalNumber(signal)
  const preSwept = sweepRoot(root)
  const target = findProcessInRoot(root, pid)
  if (!target) {
    if (preSwept.length) wakeDirectory(root.directory)
    return { found: false, delivered: false, pids: preSwept, fatalPids: preSwept }
  }
  const outcome = deliverOwnerTargets(root, [target], sig, false, preSwept)
  return {
    found: true,
    delivered: outcome.delivered,
    pids: outcome.pids,
    fatalPids: outcome.fatalPids,
  }
}

/** Page job signal (including SIGKILL) serialized on the process owner. */
export function servePageSignalJob(
  root: OwnerRoot,
  job: number,
  signal: number,
): PageSignalOutcome {
  const sig = checkedSignalNumber(signal)
  const preSwept = sweepRoot(root)
  const targets: DirectoryProcess[] = []
  for (const state of directoryProcesses(root.directory)) if (state.job === job) targets.push(state)
  const outcome = deliverOwnerTargets(root, targets, sig, true, preSwept)
  return {
    found: targets.length > 0,
    delivered: outcome.delivered,
    pids: outcome.pids,
    fatalPids: outcome.fatalPids,
  }
}

/** Page captured-target fanout (e.g. terminal SIGWINCH) serialized on the process owner. */
export function servePageSignalTargets(
  root: OwnerRoot,
  targets: readonly OwnerSignalTarget[],
  signal: number,
): PageSignalOutcome {
  const sig = checkedSignalNumber(signal)
  const preSwept = sweepRoot(root)
  const resolved = resolveCapturedTargets(root, targets)
  const outcome = deliverOwnerTargets(root, resolved, sig, true, preSwept)
  return {
    found: resolved.length > 0,
    delivered: outcome.delivered,
    pids: outcome.pids,
    fatalPids: outcome.fatalPids,
  }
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
  contextKey: number,
  guest: boolean,
): ExecCommitOutcome {
  const preSwept = sweepRoot(root)
  let state: DirectoryProcess
  try {
    state = directoryState({ directory: root.directory, slot, pid })
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    if (preSwept.length) wakeDirectory(root.directory)
    return { ok: false, fatal: 0, errno: ProcessErrno.SRCH }
  }
  if (
    controlLoad(state.imageAdmission) !== -generation ||
    readArbiter(state.signals.arbiter).kind !== ArbiterState.EXECING ||
    root.threads?.epochLive(pid, generation) ||
    readOutcome(state.signals.outcome)
  ) {
    if (preSwept.length) wakeDirectory(root.directory)
    return { ok: false, fatal: 0, errno: ProcessErrno.SRCH }
  }
  const logicalPid = state.processIdentity.pid
  root.timers?.clearPosixTimersOnExec(logicalPid, state)
  const { transport, primary } = transportWithPark(root, state)
  const { fatal, stop } = resetImageSignalsWithStop(
    state.signals.signalState,
    state.signals.interrupt,
    transport,
  )
  controlStore(state.sigchldFlags, 0, SigchldFlags.NONE)
  if ((controlLoad(state.signals.signalState, Signal.SIGCHLD) & SIGNAL_PENDING) === 0) {
    atomicsStore(state.sigchldInfo, 0, NO_SIGCHLD_INFO)
  }
  clearParentStartReceipts(root, state.pid)
  controlStore(state.execCommitted, 0, 1)
  commitMemoryImage({ directory: root.directory, slot, pid }, generation)
  // From here `/proc` shows the successor: its context replaces the predecessor's.
  controlStore(state.context, 0, contextKey)
  if (state.signals.jobStopAck) controlStore(state.signals.jobStopAck, 0, 0)
  const execFatal = fatal || (root.timers?.rebindRealTimerOnExec(logicalPid, state) ?? 0)
  if (execFatal) {
    root.timers?.cancelProcessTimers(logicalPid)
    wakeRootParks(root, pid, primary)
    root.pipes.revoke(pid)
    sweepRoot(root)
    wakeDirectory(root.directory)
    return { ok: true, fatal: execFatal }
  }
  addLogicalMember(root, logicalPid, slot, pid, generation + 1, state)
  removeLogicalMember(root, logicalPid, pid, generation)
  // A page command or host adapter has no Worker permit. A guest remains fenced until
  // registerMain installs generation + 1 and decides its permit, including job-stop deferral.
  if (!guest && !installExecGeneration(state, generation + 1))
    return { ok: false, fatal: 0, errno: ProcessErrno.SRCH }
  if (stop) {
    const sid = controlLoad(state.membership, 1)
    const pgid = controlLoad(state.membership, 0)
    if (stop === Signal.SIGSTOP || !isOrphanedProcessGroupLive(root.directory, sid, pgid)) {
      requestLogicalStop(root, logicalPid, stop)
    }
  }
  wakeDirectory(root.directory)
  return { ok: true, fatal: 0 }
}

/** Adopt pending TTY transfer ids for an admitted image, failing its outcome on refusal. */
export function adoptImageTtyTransfers(
  root: OwnerRoot,
  image: OwnerImage,
  transferIds: readonly number[],
): boolean {
  try {
    for (const transferId of transferIds) root.ttys.adoptTransfer(image.holder, transferId)
    return true
  } catch {
    root.ttys.retireImage(image.key)
    for (const transferId of transferIds) root.ttys.releaseTransfer(transferId)
    failRejectedImage(image)
    return false
  }
}

function failRejectedImage(image: OwnerImage): void {
  image.retired = true
  clearImagePark(image, true)
  try {
    const outcome = directoryState(image.handle).signals.outcome
    try {
      claimOutcome(
        outcome,
        { kind: ProcessExitKind.START_FAILED, code: failures.EIO.code },
        undefined,
        "TTY transfer adoption failed",
      )
    } catch {
      claimOutcome(outcome, { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL })
    }
    wakeDirectory(image.handle.directory)
  } catch {
    /* Process row already collected or invalid. */
  }
}

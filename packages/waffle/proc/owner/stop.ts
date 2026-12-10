import { ENOSYS } from "../../core/control/errno.ts";
import { RuntimeSignalFlags } from "../../core/control/signal-restart.js";
import {
  controlCas,
  controlCasCommitted,
  controlLoad,
  controlNotify,
  controlStore,
} from "../control.js";
import { NO_SIGCHLD_INFO, RunState, SigchldCode, SigchldFlags } from "../directory/admission.js";
import {
  directoryGroupMembers,
  directoryLogicalMembers,
  directoryState,
  isCollectedProcess,
  wakeDirectory,
} from "../directory.js";
import { atomicsStore } from "../intrinsics.ts";
import {
  claimOutcome,
  clearWaitStopEvent,
  publishWaitContEvent,
  publishWaitStopEvent,
  readOutcome,
  type OutcomeWord,
} from "../outcome.js";
import {
  applySignalDisposition,
  changeSignalMask,
  checkedSignalNumber,
  clearSignalPendingBit,
  encodeJobStop,
  JOB_STOP_ACK_FUTEX,
  mirrorSignalDisposition,
  publishSignal,
  SIGNAL_PENDING,
  SignalDisposition,
  signalMask,
  STOP_SIGNALS,
  wakeParkWord,
  SignalAction,
  SignalDispositionOutcome,
  type PublishedSignalAction,
} from "../signals.js";
import { ProcessExitKind, ProcessErrno, ProcessError, Signal } from "../types.js";
import type { TtyParkContext } from "../tty/controller.js";
import type { OwnerLaneView } from "./lane.js";
import type { OwnerImage, OwnerRoot } from "./spawn.js";
import { notifyParentChildState } from "./sigchld.js";

type DirectoryProcess = ReturnType<typeof directoryState>;

interface LogicalMemberEntry {
  readonly slot: number;
  readonly pid: number;
  readonly generation: number;
}

interface LogicalStopRecord {
  readonly stopToken: number;
  readonly signal: number;
  uncatchable: boolean;
  state: "stopping" | "stopped";
}

export interface LogicalStopStore {
  /** Keyed by `logicalPid` -> `"${pid}:${generation}"` -> published member entry. */
  readonly logicalMembers: Map<number, Map<string, LogicalMemberEntry>>;
  /** Active logical-process job stops keyed by `logicalPid`. */
  readonly logicalStops: Map<number, LogicalStopRecord>;
  /** `logicalPid`s whose stop is currently `"stopping"` (awaiting member quiescence). */
  readonly pendingStops: Set<number>;
  /** Edge-trigger set of previously non-orphaned `"${sid}:${pgid}"` groups. */
  readonly nonOrphanedGroups: Set<string>;
  nextStopToken: number;
  /** Optional owner hook resolving an active `imageKey` to its live directory row. */
  resolveImageRow?: (imageKey: number) => DirectoryProcess | undefined;
}

export interface LogicalJobControlDelivery {
  readonly delivered: boolean;
  readonly stopped: boolean;
  readonly handled: boolean;
  readonly pids: readonly number[];
}

export interface GuestMaskOutcome {
  readonly result: number;
  readonly previous: bigint;
  readonly fatalPids: readonly number[];
  readonly fatalSignal: number;
}

export function createLogicalStopStore(
  resolveImageRow?: (imageKey: number) => DirectoryProcess | undefined,
): LogicalStopStore {
  return {
    logicalMembers: new Map(),
    logicalStops: new Map(),
    pendingStops: new Set(),
    nonOrphanedGroups: new Set(),
    nextStopToken: 1,
    ...(resolveImageRow ? { resolveImageRow } : {}),
  };
}

function memberKey(pid: number, generation: number): string {
  return `${pid}:${generation}`;
}

function nextStopToken(store: LogicalStopStore): number {
  const token = store.nextStopToken;
  store.nextStopToken = (token % 0x1ffffff) + 1;
  return token;
}

function tryLoadRow(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
): DirectoryProcess | undefined {
  try {
    return directoryState({ directory, slot, pid });
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return undefined;
  }
}

function findRetainedAnchor(
  directory: SharedArrayBuffer,
  logicalPid: number,
): DirectoryProcess | undefined {
  for (const row of directoryLogicalMembers(directory, logicalPid)) {
    if (row.pid === logicalPid && row.processKind === "process") return row;
  }
  return undefined;
}

function rowUnexited(row: DirectoryProcess): boolean {
  try {
    return readOutcome(row.signals.outcome) === null;
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return false;
  }
}

function candidateRows(members: readonly DirectoryProcess[]): DirectoryProcess[] {
  const leaders: DirectoryProcess[] = [];
  const siblings: DirectoryProcess[] = [];
  for (let i = 0; i < members.length; i++) {
    const row = members[i]!;
    if (!rowUnexited(row)) continue;
    if (row.processKind === "process") leaders.push(row);
    else siblings.push(row);
  }
  return leaders.concat(siblings);
}

function stopCandidates(
  root: OwnerRoot,
  liveRows: readonly DirectoryProcess[],
  callerImageKey?: number,
): DirectoryProcess[] {
  const ordered = candidateRows(liveRows);
  if (callerImageKey === undefined) return ordered;
  const callerRow = root.jobControl.resolveImageRow?.(callerImageKey);
  if (!callerRow || !rowUnexited(callerRow)) return ordered;
  return [callerRow].concat(ordered.filter((row) => row.pid !== callerRow.pid));
}

function wakeRootRowParks(root: OwnerRoot, pid: number): void {
  const parks = root.imageParks?.get(pid);
  if (!parks) return;
  for (const park of parks) wakeParkWord(park);
}

function safeWriteJobStop(root: OwnerRoot, row: DirectoryProcess, word: number): void {
  if (!row.signals.jobStop) return;
  try {
    controlStore(row.signals.jobStop, 0, word);
    controlNotify(row.signals.jobStop, 0);
    controlNotify(row.signals.interrupt, 0);
    wakeRootRowParks(root, row.pid);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
  }
}

function safeNotifyHandled(root: OwnerRoot, row: DirectoryProcess, signal: number): void {
  try {
    if (readOutcome(row.signals.outcome) !== null) return;
    controlCas(row.signals.interrupt, 0, 0, signal);
    controlNotify(row.signals.interrupt, 0);
    wakeRootRowParks(root, row.pid);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
  }
}

function safeClearPending(row: DirectoryProcess, signal: number): void {
  try {
    clearSignalPendingBit(row.signals.signalState, signal, row.signals.interrupt);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
  }
}

function tryWithdrawUnconsumedPending(row: DirectoryProcess, signal: number): boolean {
  for (;;) {
    const previous = controlLoad(row.signals.signalState, signal);
    if ((previous & SIGNAL_PENDING) === 0) return false;
    const next = previous & ~SIGNAL_PENDING;
    if (controlCasCommitted(row.signals.signalState, signal, previous, next)) return true;
  }
}

type CommittedSignalAction = Exclude<PublishedSignalAction, typeof SignalAction.SEALED>;

function revalidateCommittedSignal(
  row: DirectoryProcess,
  signal: number,
  action: CommittedSignalAction,
): CommittedSignalAction | undefined {
  try {
    if (readOutcome(row.signals.outcome) === null) return action;
    if (action !== SignalAction.HANDLED && action !== SignalAction.BLOCKED) return undefined;
    return tryWithdrawUnconsumedPending(row, signal) ? undefined : action;
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return action === SignalAction.HANDLED || action === SignalAction.BLOCKED ? action : undefined;
  }
}

function safePublishSignal(
  row: DirectoryProcess,
  signal: number,
): PublishedSignalAction | undefined {
  let action: ReturnType<typeof publishSignal>;
  try {
    if (readOutcome(row.signals.outcome) !== null) return undefined;
    action = publishSignal(row.signals.signalState, signal);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return undefined;
  }
  if (action === SignalAction.SEALED) return undefined;
  return revalidateCommittedSignal(row, signal, action);
}

function safeReadOutcome(row: DirectoryProcess): ReturnType<typeof readOutcome> | "collected" {
  try {
    return readOutcome(row.signals.outcome);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return "collected";
  }
}

function safeUpdateAnchorOutcome(
  anchor: DirectoryProcess | undefined,
  update: (outcome: OutcomeWord) => void,
): void {
  if (!anchor) return;
  try {
    update(anchor.signals.outcome);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
  }
}

/** The run state the owner's stop record gives `logicalPid`. */
function runStateOf(root: OwnerRoot, logicalPid: number): RunState {
  const record = root.jobControl.logicalStops.get(logicalPid);
  if (!record) return RunState.RUNNING;
  // Linux reports a stop that waits on member quiescence as sleeping, and only a completed one
  // as stopped.
  return record.state === "stopped" ? RunState.STOPPED : RunState.SLEEPING;
}

/**
 * The only writer of the anchor row's run-state word, which `/proc` reads. Every owner turn that
 * changes the run state of `logicalPid` calls it once that change is recorded.
 */
export function publishRunState(root: OwnerRoot, logicalPid: number): void {
  const anchor = findRetainedAnchor(root.directory, logicalPid);
  if (!anchor) return;
  try {
    controlStore(anchor.runState, 0, runStateOf(root, logicalPid));
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
  }
}

function safeImageGeneration(row: DirectoryProcess): number {
  try {
    return Math.abs(controlLoad(row.imageAdmission, 0));
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return 0;
  }
}

function safeRowMembership(
  row: DirectoryProcess,
): { readonly pgid: number; readonly sid: number } | undefined {
  try {
    return {
      pgid: controlLoad(row.membership, 0),
      sid: controlLoad(row.membership, 1),
    };
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return undefined;
  }
}

/** True when no live member in `(sessionId, pgid)` has a live logical parent in `sessionId` with a different pgid. */
export function isOrphanedProcessGroupLive(
  directory: SharedArrayBuffer,
  sessionId: number,
  pgid: number,
  liveLogicalPids?: ReadonlySet<number>,
): boolean {
  if (sessionId <= 0 || pgid <= 0) return true;
  for (const row of directoryGroupMembers(directory, pgid)) {
    if (row.parentPid === 0) continue;
    const mem = safeRowMembership(row);
    if (!mem || mem.sid !== sessionId) continue;
    const live = liveLogicalPids ? liveLogicalPids.has(row.processIdentity.pid) : rowUnexited(row);
    if (!live) continue;
    if (
      hasQualifyingParent(
        directory,
        row.processIdentity.parentPid,
        sessionId,
        pgid,
        liveLogicalPids,
      )
    )
      return false;
  }
  return true;
}

function hasQualifyingParent(
  directory: SharedArrayBuffer,
  parentLogicalPid: number,
  sessionId: number,
  pgid: number,
  liveLogicalPids?: ReadonlySet<number>,
): boolean {
  if (parentLogicalPid <= 0) return false;
  if (liveLogicalPids && !liveLogicalPids.has(parentLogicalPid)) return false;
  for (const parentRow of directoryLogicalMembers(directory, parentLogicalPid)) {
    if (!liveLogicalPids && !rowUnexited(parentRow)) continue;
    const mem = safeRowMembership(parentRow);
    if (mem && mem.sid === sessionId && mem.pgid !== pgid) return true;
  }
  return false;
}

/** Record a newly published `(pid, generation)` execution intent (Turn C spawn, exec-commit, or root admission). */
export function addLogicalMember(
  root: OwnerRoot,
  logicalPid: number,
  slot: number,
  pid: number,
  generation: number,
  row?: DirectoryProcess,
): void {
  const store = root.jobControl;
  let members = store.logicalMembers.get(logicalPid);
  if (!members) {
    members = new Map();
    store.logicalMembers.set(logicalPid, members);
  }
  members.set(memberKey(pid, generation), { slot, pid, generation });
  const active = store.logicalStops.get(logicalPid);
  if (!active) return;
  const target = row ?? tryLoadRow(root.directory, slot, pid);
  if (target) safeWriteJobStop(root, target, encodeJobStop(active.signal, active.stopToken));
}

/** Discharge `(pid, generation)` ONLY on positive physical-stop proof (`image-stopped`) or launch rollback. */
export function removeLogicalMember(
  root: OwnerRoot,
  logicalPid: number,
  pid: number,
  generation: number,
): void {
  const store = root.jobControl;
  const members = store.logicalMembers.get(logicalPid);
  if (!members) return;
  members.delete(memberKey(pid, generation));
  if (members.size === 0) {
    store.logicalMembers.delete(logicalPid);
    store.logicalStops.delete(logicalPid);
    store.pendingStops.delete(logicalPid);
    publishRunState(root, logicalPid);
    root.threads?.settleLogical(logicalPid);
    return;
  }
  reconcilePendingLogicalStops(root);
}

/** True when `logicalPid` currently has an active stop (`"stopping"` or `"stopped"`). */
export function isLogicalProcessStopped(root: OwnerRoot, logicalPid: number): boolean {
  return root.jobControl.logicalStops.has(logicalPid);
}

/** True only when `logicalPid` is in a completed job stop (`"stopped"`), matching Linux `SIGNAL_STOP_STOPPED`. */
export function hasCompletedLogicalStop(root: OwnerRoot, logicalPid: number): boolean {
  return root.jobControl.logicalStops.get(logicalPid)?.state === "stopped";
}

function isMemberQuiescent(
  root: OwnerRoot,
  member: LogicalMemberEntry,
  stopToken: number,
): boolean {
  const quorum = root.threads?.quorumAcked(member.pid, member.generation, stopToken);
  if (quorum !== undefined) return quorum;
  const row = tryLoadRow(root.directory, member.slot, member.pid);
  if (!row || !row.signals.jobStopAck) return false;
  try {
    if (controlLoad(row.imageAdmission, 0) !== member.generation) return false;
    const ack = controlLoad(row.signals.jobStopAck, 0);
    return ack === stopToken || ack === JOB_STOP_ACK_FUTEX;
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return false;
  }
}

/** Advance any `"stopping"` logical processes whose members have all positively acknowledged quiescence. */
export function reconcilePendingLogicalStops(root: OwnerRoot): void {
  const store = root.jobControl;
  if (store.pendingStops.size === 0) return;
  let woke = false;
  for (const logicalPid of Array.from(store.pendingStops)) {
    if (tryCompleteOneLogicalStop(root, logicalPid)) woke = true;
  }
  if (woke) wakeDirectory(root.directory);
}

function tryCompleteOneLogicalStop(root: OwnerRoot, logicalPid: number): boolean {
  const store = root.jobControl;
  const record = store.logicalStops.get(logicalPid);
  const members = store.logicalMembers.get(logicalPid);
  if (!record || record.state !== "stopping" || !members || members.size === 0) {
    store.pendingStops.delete(logicalPid);
    return false;
  }
  for (const member of members.values()) {
    if (!isMemberQuiescent(root, member, record.stopToken)) return false;
  }
  record.state = "stopped";
  store.pendingStops.delete(logicalPid);
  publishRunState(root, logicalPid);
  const anchor = findRetainedAnchor(root.directory, logicalPid);
  safeUpdateAnchorOutcome(anchor, (outcome) => publishWaitStopEvent(outcome, record.signal));
  notifyParentChildState(root, anchor, SigchldCode.CLD_STOPPED, record.signal);
  return true;
}

/** Ensure every live directory row of `logicalPid` is tracked in `logicalMembers`. */
function ensureLiveMembersTracked(
  root: OwnerRoot,
  logicalPid: number,
  rows: readonly DirectoryProcess[],
): void {
  const store = root.jobControl;
  let tracked = store.logicalMembers.get(logicalPid);
  if (!tracked) {
    tracked = new Map();
    store.logicalMembers.set(logicalPid, tracked);
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (!rowUnexited(row)) continue;
    const gen = safeImageGeneration(row);
    if (gen <= 0) continue;
    const key = memberKey(row.pid, gen);
    if (!tracked.has(key)) tracked.set(key, { slot: row.slot, pid: row.pid, generation: gen });
  }
}

/** Initiate a job stop across every live execution member of `logicalPid`. */
export function requestLogicalStop(
  root: OwnerRoot,
  logicalPid: number,
  signal: number,
  rows?: readonly DirectoryProcess[],
): boolean {
  const store = root.jobControl;
  const allRows = rows ?? directoryLogicalMembers(root.directory, logicalPid);
  if (allRows.length === 0) return false;
  const anchor = findRetainedAnchor(root.directory, logicalPid);
  const anchorOutcome = anchor ? safeReadOutcome(anchor) : null;
  if (
    anchorOutcome !== null &&
    anchorOutcome !== "collected" &&
    allRows.every((r) => !rowUnexited(r))
  )
    return false;
  const existing = store.logicalStops.get(logicalPid);
  if (existing) {
    if (signal === Signal.SIGSTOP) existing.uncatchable = true;
    return true;
  }
  ensureLiveMembersTracked(root, logicalPid, allRows);
  const tracked = store.logicalMembers.get(logicalPid);
  if (!tracked || tracked.size === 0) return false;
  const record: LogicalStopRecord = {
    stopToken: nextStopToken(store),
    signal,
    uncatchable: signal === Signal.SIGSTOP,
    state: "stopping",
  };
  store.logicalStops.set(logicalPid, record);
  store.pendingStops.add(logicalPid);
  publishRunState(root, logicalPid);
  const word = encodeJobStop(signal, record.stopToken);
  for (let i = 0; i < allRows.length; i++) safeWriteJobStop(root, allRows[i]!, word);
  wakeDirectory(root.directory);
  reconcilePendingLogicalStops(root);
  return true;
}

/** Drop stop & membership records for logical processes with zero live rows in `liveLogicalPids`. */
export function reconcileDeadLogicalProcesses(
  root: OwnerRoot,
  liveLogicalPids: ReadonlySet<number>,
): void {
  const store = root.jobControl;
  for (const logicalPid of Array.from(store.logicalStops.keys())) {
    if (liveLogicalPids.has(logicalPid)) continue;
    store.logicalStops.delete(logicalPid);
    store.pendingStops.delete(logicalPid);
    publishRunState(root, logicalPid);
    root.threads?.settleLogical(logicalPid);
  }
  for (const logicalPid of Array.from(store.logicalMembers.keys())) {
    if (!liveLogicalPids.has(logicalPid)) store.logicalMembers.delete(logicalPid);
  }
  root.timers?.reconcileDeadProcesses(liveLogicalPids);
}

/** Cancel an incomplete catchable stop (e.g. when a group becomes orphaned mid-stop) without `WCONTINUED`. */
export function cancelIncompleteCatchableStop(root: OwnerRoot, logicalPid: number): void {
  const store = root.jobControl;
  const record = store.logicalStops.get(logicalPid);
  if (!record || record.state !== "stopping" || record.uncatchable) return;
  store.logicalStops.delete(logicalPid);
  store.pendingStops.delete(logicalPid);
  publishRunState(root, logicalPid);
  const rows = directoryLogicalMembers(root.directory, logicalPid);
  for (let i = 0; i < rows.length; i++) safeWriteJobStop(root, rows[i]!, 0);
  const anchor = findRetainedAnchor(root.directory, logicalPid);
  safeUpdateAnchorOutcome(anchor, (outcome) => clearWaitStopEvent(outcome));
  root.threads?.settleLogical(logicalPid);
  wakeDirectory(root.directory);
  root.ttys.onProcessContinued(logicalPid, new Set());
}

function publishContinueFallback(root: OwnerRoot, members: readonly DirectoryProcess[]): boolean {
  const candidates = candidateRows(members);
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const action = safePublishSignal(candidate, Signal.SIGCONT);
    if (!action) continue;
    if (action !== SignalAction.HANDLED) return false;
    safeNotifyHandled(root, candidate, Signal.SIGCONT);
    return true;
  }
  return false;
}

const EMPTY_IMAGE_KEYS: ReadonlySet<number> = new Set();

/**
 * Unconditionally resume a logically stopped process (`SIGCONT` generation side effect):
 * clears pending stop signals (standard and timer), clears stop state, publishes `CONTINUED`
 * and parent `CLD_CONTINUED` if previously stopped, wakes directory/parks, and re-drives TTY
 * waiters — without publishing a plain `SIGNAL_PENDING` `SIGCONT`.
 */
function discardLogicalPending(
  root: OwnerRoot,
  logicalPid: number,
  signals: readonly number[],
  liveRows: readonly DirectoryProcess[],
): void {
  if (root.timers) {
    root.timers.discardPendingSignals(logicalPid, signals, liveRows);
    return;
  }
  for (let i = 0; i < liveRows.length; i++) {
    for (let s = 0; s < signals.length; s++) safeClearPending(liveRows[i]!, signals[s]!);
  }
}

export function resumeLogicalStop(
  root: OwnerRoot,
  logicalPid: number,
  members?: readonly DirectoryProcess[],
  interruptedImageKeys: ReadonlySet<number> = EMPTY_IMAGE_KEYS,
): boolean {
  const liveRows =
    members && members.length > 0 ? members : directoryLogicalMembers(root.directory, logicalPid);
  discardLogicalPending(root, logicalPid, STOP_SIGNALS, liveRows);
  const store = root.jobControl;
  const existing = store.logicalStops.get(logicalPid);
  if (existing) {
    const wasCompleted = existing.state === "stopped";
    store.logicalStops.delete(logicalPid);
    store.pendingStops.delete(logicalPid);
    publishRunState(root, logicalPid);
    for (let i = 0; i < liveRows.length; i++) safeWriteJobStop(root, liveRows[i]!, 0);
    const anchor = findRetainedAnchor(root.directory, logicalPid);
    safeUpdateAnchorOutcome(anchor, (outcome) => {
      if (wasCompleted) publishWaitContEvent(outcome);
      else clearWaitStopEvent(outcome);
    });
    if (wasCompleted) {
      notifyParentChildState(root, anchor, SigchldCode.CLD_CONTINUED, Signal.SIGCONT);
    }
    // Permits deferred by the stop are decided now that it is over.
    root.threads?.settleLogical(logicalPid);
  }
  wakeDirectory(root.directory);
  root.ttys.onProcessContinued(logicalPid, interruptedImageKeys);
  return existing !== undefined;
}

/** Deliver SIGCONT to `logicalPid`: clear pending stops, publish per-row caught SIGCONT BEFORE clearing `jobStop`, then wake & re-drive TTY waiters. */
function deliverLogicalContinue(
  root: OwnerRoot,
  logicalPid: number,
  members: readonly DirectoryProcess[],
): LogicalJobControlDelivery {
  const pids = members.map((m) => m.pid);
  if (!members.some((m) => rowUnexited(m))) {
    return { delivered: false, stopped: false, handled: false, pids };
  }
  discardLogicalPending(root, logicalPid, STOP_SIGNALS, members);
  const waiterKeys = new Set<number>(root.ttys.parkedImageKeysForLogical(logicalPid));
  for (const key of root.ttys.takeStoppedTtyWaiters(logicalPid)) waiterKeys.add(key);

  const interruptedImageKeys = new Set<number>();
  let handled = false;
  let publishedToWaiter = false;
  for (const imageKey of waiterKeys) {
    const row = root.jobControl.resolveImageRow?.(imageKey);
    if (!row || !rowUnexited(row)) continue;
    const action = safePublishSignal(row, Signal.SIGCONT);
    if (!action) continue;
    publishedToWaiter = true;
    if (action !== SignalAction.HANDLED) continue;
    handled = true;
    interruptedImageKeys.add(imageKey);
    safeNotifyHandled(root, row, Signal.SIGCONT);
  }
  if (!publishedToWaiter && publishContinueFallback(root, members)) handled = true;

  resumeLogicalStop(root, logicalPid, members, interruptedImageKeys);
  return { delivered: true, stopped: false, handled, pids };
}

/** Unified owner-serialized delivery for SIGCONT (18) and stop signals (19..22) across a logical process. */
export function deliverLogicalJobControlSignal(
  root: OwnerRoot,
  logicalPid: number,
  members: readonly DirectoryProcess[],
  signal: number,
  options?: { readonly callerImageKey?: number; readonly isOrphaned?: boolean },
): LogicalJobControlDelivery {
  checkedSignalNumber(signal);
  const liveRows =
    members.length > 0 ? members : directoryLogicalMembers(root.directory, logicalPid);
  if (liveRows.length === 0) return { delivered: false, stopped: false, handled: false, pids: [] };
  if (signal === Signal.SIGCONT) return deliverLogicalContinue(root, logicalPid, liveRows);

  const pids = liveRows.map((m) => m.pid);
  if (root.timers) root.timers.discardPendingSignals(logicalPid, [Signal.SIGCONT], liveRows);
  else for (let i = 0; i < liveRows.length; i++) safeClearPending(liveRows[i]!, Signal.SIGCONT);
  if (signal === Signal.SIGSTOP) {
    const stopped = requestLogicalStop(root, logicalPid, Signal.SIGSTOP, liveRows);
    return { delivered: stopped, stopped, handled: false, pids };
  }

  const candidates = stopCandidates(root, liveRows, options?.callerImageKey);
  for (let i = 0; i < candidates.length; i++) {
    const targetRow = candidates[i]!;
    const action = safePublishSignal(targetRow, signal);
    if (!action) continue;
    if (action === SignalAction.IGNORE || action === SignalAction.BLOCKED) {
      return { delivered: true, stopped: false, handled: false, pids };
    }
    if (action === SignalAction.HANDLED) {
      safeNotifyHandled(root, targetRow, signal);
      wakeDirectory(root.directory);
      return { delivered: true, stopped: false, handled: true, pids: [targetRow.pid] };
    }
    const mem = safeRowMembership(targetRow);
    if (!mem) continue;
    const orphaned =
      options?.isOrphaned ?? isOrphanedProcessGroupLive(root.directory, mem.sid, mem.pgid);
    if (orphaned) return { delivered: true, stopped: false, handled: false, pids };
    const stopped = requestLogicalStop(root, logicalPid, signal, liveRows);
    return { delivered: stopped, stopped, handled: false, pids };
  }
  return { delivered: false, stopped: false, handled: false, pids };
}

function applySigchldRowPolicy(
  row: DirectoryProcess,
  sig: number,
  baseMode: number,
  chldFlags: number,
): void {
  if (sig !== Signal.SIGCHLD) return;
  controlStore(row.sigchldFlags, 0, chldFlags);
  if (baseMode !== SignalDisposition.HANDLE) atomicsStore(row.sigchldInfo, 0, NO_SIGCHLD_INFO);
}

/** Guest `SIGNAL_DISPOSITION` serialized on the owner: mirrors 2-bit disposition across all live rows
 * of `logicalPid` and initiates logical stop if an already-pending unblocked default stop was consumed. */
export function serveGuestSignalDisposition(
  image: OwnerImage,
  signal: number,
  mode: number,
  preSwept: readonly number[] = [],
): {
  readonly result: number;
  readonly fatalPids: readonly number[];
  readonly fatalSignal: number;
} {
  const sig = checkedSignalNumber(signal);
  const rawChldFlags = mode & RuntimeSignalFlags.CHLD_MASK;
  const baseMode = mode & ~RuntimeSignalFlags.CHLD_MASK;
  if (rawChldFlags !== 0 && sig !== Signal.SIGCHLD) {
    throw new ProcessError(ProcessErrno.INVAL, "SIGCHLD flags are only valid for SIGCHLD");
  }
  const chldFlags =
    ((rawChldFlags & RuntimeSignalFlags.NOCLDSTOP) !== 0 ? SigchldFlags.NOCLDSTOP : 0) |
    ((rawChldFlags & RuntimeSignalFlags.NOCLDWAIT) !== 0 ? SigchldFlags.NOCLDWAIT : 0);
  const selfRow = directoryState(image.handle);
  if (
    controlLoad(selfRow.imageAdmission) !== image.generation ||
    readOutcome(selfRow.signals.outcome)
  )
    throw new ProcessError(ProcessErrno.SRCH, "image is no longer current");
  const outcome = applySignalDisposition(
    selfRow.signals.signalState,
    sig,
    baseMode,
    selfRow.signals.interrupt,
  );
  applySigchldRowPolicy(selfRow, sig, baseMode, chldFlags);
  let triggeredFatal = outcome === SignalDispositionOutcome.FATAL;
  let triggeredStop = outcome === SignalDispositionOutcome.STOP;
  const logicalPid = selfRow.processIdentity.pid;
  const allRows = directoryLogicalMembers(image.root.directory, logicalPid);
  for (let i = 0; i < allRows.length; i++) {
    const sibling = allRows[i]!;
    if (sibling.pid === selfRow.pid || !rowUnexited(sibling)) continue;
    try {
      const siblingOutcome = mirrorSignalDisposition(
        sibling.signals.signalState,
        sig,
        baseMode,
        sibling.signals.interrupt,
      );
      applySigchldRowPolicy(sibling, sig, baseMode, chldFlags);
      if (siblingOutcome === SignalDispositionOutcome.FATAL) triggeredFatal = true;
      else if (siblingOutcome === SignalDispositionOutcome.STOP) triggeredStop = true;
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
    }
  }
  if (triggeredFatal) {
    image.root.timers?.onDispositionChanged(
      logicalPid,
      sig,
      baseMode,
      SignalDispositionOutcome.FATAL,
    );
    const fatalPids = Array.from(
      new Set(preSwept.concat(claimFatalForLogical(image.root, selfRow, allRows, sig))),
    );
    wakeDirectory(image.root.directory);
    return { result: 0, fatalPids, fatalSignal: sig };
  }
  image.root.timers?.onDispositionChanged(
    logicalPid,
    sig,
    baseMode,
    triggeredStop ? SignalDispositionOutcome.STOP : SignalDispositionOutcome.NONE,
  );
  if (triggeredStop) {
    if (image.root.timers) {
      image.root.timers.discardPendingSignals(logicalPid, [Signal.SIGCONT], allRows);
    }
    const sid = controlLoad(selfRow.membership, 1);
    const pgid = controlLoad(selfRow.membership, 0);
    if (sig === Signal.SIGSTOP || !isOrphanedProcessGroupLive(image.root.directory, sid, pgid)) {
      requestLogicalStop(image.root, logicalPid, sig, allRows);
    }
  }
  return {
    result: 0,
    fatalPids: preSwept,
    fatalSignal: preSwept.length > 0 ? Signal.SIGKILL : 0,
  };
}

/** Guest forced `default_signal` for stop signals (19..22): ignores caller mask/disposition while
 * preserving POSIX orphan suppression for catchable stop signals (20..22). */
export function serveGuestDefaultStop(
  image: OwnerImage,
  signal: number,
  preSwept: readonly number[] = [],
): {
  readonly result: number;
  readonly fatalPids: readonly number[];
  readonly fatalSignal: number;
} {
  const sig = checkedSignalNumber(signal);
  if (
    sig !== Signal.SIGSTOP &&
    sig !== Signal.SIGTSTP &&
    sig !== Signal.SIGTTIN &&
    sig !== Signal.SIGTTOU
  ) {
    throw new ProcessError(ProcessErrno.INVAL, `not a stop signal: ${sig}`);
  }
  const selfRow = directoryState(image.handle);
  if (
    controlLoad(selfRow.imageAdmission) !== image.generation ||
    readOutcome(selfRow.signals.outcome)
  )
    throw new ProcessError(ProcessErrno.SRCH, "image is no longer current");
  const logicalPid = selfRow.processIdentity.pid;
  const allRows = directoryLogicalMembers(image.root.directory, logicalPid);
  if (image.root.timers) {
    image.root.timers.discardPendingSignals(logicalPid, [Signal.SIGCONT], allRows);
  } else {
    for (let i = 0; i < allRows.length; i++) safeClearPending(allRows[i]!, Signal.SIGCONT);
  }
  const sid = controlLoad(selfRow.membership, 1);
  const pgid = controlLoad(selfRow.membership, 0);
  if (sig === Signal.SIGSTOP || !isOrphanedProcessGroupLive(image.root.directory, sid, pgid)) {
    requestLogicalStop(image.root, logicalPid, sig, allRows);
  }
  return {
    result: 0,
    fatalPids: preSwept,
    fatalSignal: preSwept.length > 0 ? Signal.SIGKILL : 0,
  };
}

/** Guest `SIGNAL_MASK` serialized on the owner: mutates requesting row's mask without re-generating
 * or clearing unrelated `SIGCONT`; initiates logical stop only if an unblocked pending default stop won. */
export function serveGuestSignalMask(
  image: OwnerImage,
  how: number,
  set?: bigint,
  preSwept: readonly number[] = [],
): GuestMaskOutcome {
  const selfRow = directoryState(image.handle);
  if (
    controlLoad(selfRow.imageAdmission) !== image.generation ||
    readOutcome(selfRow.signals.outcome)
  )
    throw new ProcessError(ProcessErrno.SRCH, "image is no longer current");
  if (selfRow.processKind === "thread") {
    return {
      result: -ENOSYS,
      previous: 0n,
      fatalPids: preSwept,
      fatalSignal: preSwept.length > 0 ? Signal.SIGKILL : 0,
    };
  }
  if (set === undefined) {
    return {
      result: 0,
      previous: signalMask(selfRow.signals.signalState),
      fatalPids: preSwept,
      fatalSignal: preSwept.length > 0 ? Signal.SIGKILL : 0,
    };
  }
  const change = changeSignalMask(selfRow.signals.signalState, how, set, selfRow.signals.interrupt);
  const logicalPid = selfRow.processIdentity.pid;
  image.root.timers?.onMaskChanged(logicalPid, change);
  if (change.fatal) {
    const allRows = directoryLogicalMembers(image.root.directory, logicalPid);
    const fatalPids = Array.from(
      new Set(preSwept.concat(claimFatalForLogical(image.root, selfRow, allRows, change.fatal))),
    );
    wakeDirectory(image.root.directory);
    return { result: 0, previous: change.previous, fatalPids, fatalSignal: change.fatal };
  }
  if (change.stop) {
    const allRows = directoryLogicalMembers(image.root.directory, logicalPid);
    if (image.root.timers) {
      image.root.timers.discardPendingSignals(logicalPid, [Signal.SIGCONT], allRows);
    }
    const sid = controlLoad(selfRow.membership, 1);
    const pgid = controlLoad(selfRow.membership, 0);
    if (
      change.stop === Signal.SIGSTOP ||
      !isOrphanedProcessGroupLive(image.root.directory, sid, pgid)
    ) {
      requestLogicalStop(image.root, logicalPid, change.stop, allRows);
    }
  }
  return {
    result: 0,
    previous: change.previous,
    fatalPids: preSwept,
    fatalSignal: preSwept.length > 0 ? Signal.SIGKILL : 0,
  };
}

function claimSiblingFatal(
  root: OwnerRoot,
  sibling: DirectoryProcess,
  code: number,
  fatalPids: number[],
): void {
  try {
    const siblingWinner = claimOutcome(sibling.signals.outcome, {
      kind: ProcessExitKind.SIGNALED,
      code,
    });
    if (siblingWinner.kind !== ProcessExitKind.SIGNALED) return;
    root.pipes.revoke(sibling.pid);
    fatalPids.push(sibling.pid);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
  }
}

export function claimFatalForLogical(
  root: OwnerRoot,
  selfRow: DirectoryProcess,
  allRows: readonly DirectoryProcess[],
  signal: number,
): number[] {
  const winner = claimOutcome(selfRow.signals.outcome, {
    kind: ProcessExitKind.SIGNALED,
    code: signal,
  });
  if (winner.kind !== ProcessExitKind.SIGNALED) return [];
  const fatalPids = [selfRow.pid];
  root.pipes.revoke(selfRow.pid);
  for (let i = 0; i < allRows.length; i++) {
    const sibling = allRows[i]!;
    if (sibling.pid !== selfRow.pid) claimSiblingFatal(root, sibling, winner.code, fatalPids);
  }
  for (const pid of fatalPids) root.threads?.settlePermits(pid);
  return fatalPids;
}

const EMPTY_TTY_REPLY = new Uint8Array(0);

/** Wake `root.directory` and every registered image park word in `root` on TTY readiness change. */
export function wakeRootTtyWaiters(root: OwnerRoot | undefined): void {
  if (!root) return;
  wakeDirectory(root.directory);
  if (!root.imageParks) return;
  for (const parks of root.imageParks.values()) {
    for (const park of parks) wakeParkWord(park);
  }
}

/** Build the per-request TTY park context that wakes both directory and per-thread park word. */
export function createTtyParkContext(
  image: OwnerImage,
  lane: OwnerLaneView,
  id: number,
  isActive: () => boolean,
  isFaulted: () => boolean,
): TtyParkContext {
  return {
    onPark: () => {
      lane.park(id);
      wakeDirectory(image.handle.directory);
      if (image.park) wakeParkWord(image.park);
    },
    isCancelled: () => isFaulted() || !isActive() || !lane.isParked(id),
    tryClaim: () => !isFaulted() && isActive() && lane.claimParked(id),
    complete: (result, payload) => {
      if (isFaulted()) return;
      lane.complete(id, result, payload ?? EMPTY_TTY_REPLY);
      wakeDirectory(image.handle.directory);
      if (image.park) wakeParkWord(image.park);
    },
  };
}

import { controlLoad, controlStore } from "../control.js";
import {
  directoryGroupMembers,
  directoryLogicalMembers,
  directoryMembershipEligible,
  directoryProcesses,
  directoryState,
  isCollectedProcess,
  updateDirectoryMembership,
  type DirectoryHandle,
  type DirectoryMembership,
} from "../directory.js";
import { readOutcome } from "../outcome.js";
import type { TtyCaller } from "../tty/controller.js";
import {
  checkedKillSignal,
  checkedSpawnAttributes,
  ProcessErrno,
  ProcessError,
  Signal,
  type ProcessKind,
  type SpawnRequest,
} from "../types.js";
import {
  checkSignalCaller,
  deliverOwnerGroupTargets,
  type GroupSignalDeliveryOutcome,
  type GuestSignalOutcome,
  type LogicalGroupTarget,
} from "./signals.js";
import type { OwnerImage, OwnerRoot } from "./spawn.js";
import {
  cancelIncompleteCatchableStop,
  hasCompletedLogicalStop,
  isOrphanedProcessGroupLive,
  reconcileDeadLogicalProcesses,
} from "./stop.js";

/**
 * POSIX process groups and sessions, serialized on the process owner. Every write to a row's
 * `pgid` and `sid` words happens here or at spawn publication in `proc/owner/spawn.ts`.
 * Membership, exec eligibility, child admission and group-signal target selection therefore
 * share one total order (`docs/processes.md`, "Process groups").
 * Jobs are untouched: a process keeps its job while it moves between groups.
 */
type Row = ReturnType<typeof directoryState>;

interface GroupScope {
  /** The runtime root whose processes may be selected. */
  readonly rootPid: number;
  /** Restrict selection to one session, as terminal-originated signals do. */
  readonly sid?: number;
}

export interface GroupChangeOutcome {
  readonly result: number;
  readonly swept: readonly number[];
}

function pgidOf(row: Row): number {
  return controlLoad(row.membership, 0);
}

function sidOf(row: Row): number {
  return controlLoad(row.membership, 1);
}

function admitted(row: Row, scope: GroupScope): boolean {
  if (row.rootPid !== scope.rootPid || !directoryMembershipEligible(row)) return false;
  if (scope.sid === undefined) return true;
  const mem = safeSidPgid(row);
  return mem !== undefined && mem.sid === scope.sid;
}

function logicalRows(directory: SharedArrayBuffer, pid: number, rootPid: number): Row[] {
  const rows: Row[] = [];
  for (const row of directoryLogicalMembers(directory, pid)) {
    const mem = safeSidPgid(row);
    if (mem && mem.pgid !== 0 && admitted(row, { rootPid })) rows.push(row);
  }
  return rows;
}

function leaderOf(rows: readonly Row[]): Row {
  for (const row of rows) {
    if (row.processKind === "process") return row;
  }
  return rows[0]!;
}

/** Threads share their process's identity, so every row of it moves together under the seqlock. */
function assign(
  directory: SharedArrayBuffer,
  rows: readonly Row[],
  pgid: number,
  sid: number,
): void {
  updateDirectoryMembership(directory, () => {
    for (const row of rows) writeRowMembership(row, pgid, sid);
  });
}

function writeRowMembership(row: Row, pgid: number, sid: number): void {
  try {
    controlStore(row.membership, 0, pgid);
    controlStore(row.membership, 1, sid);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
  }
}

function groupExists(directory: SharedArrayBuffer, pgid: number, scope: GroupScope): boolean {
  for (const row of directoryGroupMembers(directory, pgid)) {
    if (admitted(row, scope)) return true;
  }
  return false;
}

/**
 * True once the process's exec has irrevocably committed on the owner (`exec-commit`), or once
 * a replacement image generation (`>= 2`) is installed in `imageAdmission`.
 */
function execd(row: Row): boolean {
  return controlLoad(row.execCommitted) !== 0 || Math.abs(controlLoad(row.imageAdmission)) >= 2;
}

/** The caller's own membership, never unassigned for an admitted image. */
function callerOf(sender: DirectoryHandle): { row: Row; pid: number; pgid: number; sid: number } {
  const row = directoryState(sender);
  const pgid = pgidOf(row);
  if (pgid === 0) throw new ProcessError(ProcessErrno.INVAL, "caller has no process group");
  return { row, pid: row.processIdentity.pid, pgid, sid: sidOf(row) };
}

function rowUnexited(row: Row): boolean {
  try {
    return readOutcome(row.signals.outcome) === null;
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return false;
  }
}

function rowPriority(row: Row): number {
  const live = rowUnexited(row) ? 2 : 0;
  return live + (row.processKind === "process" ? 1 : 0);
}

/**
 * Group rows by logical process of `pgid`. Catchable delivery targets one primary row per logical
 * process — preferring a live/unexited execution row (main before thread) before falling back to
 * an unreaped zombie row — while retaining all execution rows so terminating deliveries retire the
 * whole logical process including typed threads in independent jobs. A runtime root is never a
 * target.
 */
function selectProcessGroup(
  directory: SharedArrayBuffer,
  pgid: number,
  scope: GroupScope,
): LogicalGroupTarget[] {
  const grouped = new Map<number, { primary: Row; priority: number; members: Row[] }>();
  for (const row of directoryGroupMembers(directory, pgid)) {
    if (row.parentPid === 0 || !admitted(row, scope)) continue;
    const priority = rowPriority(row);
    const existing = grouped.get(row.processIdentity.pid);
    if (!existing) {
      grouped.set(row.processIdentity.pid, { primary: row, priority, members: [row] });
      continue;
    }
    existing.members.push(row);
    if (priority > existing.priority) {
      existing.primary = row;
      existing.priority = priority;
    }
  }
  return Array.from(grouped.values(), ({ primary, members }) => ({ primary, members }));
}

/**
 * Validate and resolve a spawned child's POSIX `(pgid, sid)` against the parent's current
 * membership. Called in Turn P (before `SPAWN_FDS`) and re-checked in Turn C right before
 * publishing the child row so disappearing target groups or parent moves are handled atomically.
 */
export function resolveSpawnMembership(
  directory: SharedArrayBuffer,
  parent: Row,
  childPid: number,
  processKind: ProcessKind,
  attributes: Pick<SpawnRequest, "pgroup" | "setsid">,
): DirectoryMembership {
  const parentPgid = pgidOf(parent);
  const parentSid = sidOf(parent);
  if (parentPgid === 0 || parentSid === 0)
    throw new ProcessError(ProcessErrno.INVAL, "spawning process has no process group");
  const { pgroup, setsid } = checkedSpawnAttributes({
    processKind,
    pgroup: attributes.pgroup,
    setsid: attributes.setsid,
  });
  if (processKind === "thread") return { pgid: parentPgid, sid: parentSid };
  if (setsid) return { pgid: childPid, sid: childPid };
  if (pgroup === undefined) return { pgid: parentPgid, sid: parentSid };
  if (pgroup === 0) return { pgid: childPid, sid: parentSid };
  const scope: GroupScope = { rootPid: parent.rootPid, sid: parentSid };
  if (!groupExists(directory, pgroup, scope))
    throw new ProcessError(ProcessErrno.PERM, `unknown process group ${pgroup} in session`);
  return { pgid: pgroup, sid: parentSid };
}

/** Guest `setpgid(pid, pgid)` serialized on the process owner. */
export function serveGuestSetpgid(
  image: OwnerImage,
  pidArg: number,
  pgidArg: number,
): GroupChangeOutcome {
  const swept = checkSignalCaller(image);
  if (!Number.isInteger(pidArg) || !Number.isInteger(pgidArg) || pidArg < 0 || pgidArg < 0)
    return { result: -ProcessErrno.INVAL, swept };
  const caller = callerOf(image.handle);
  const pid = pidArg === 0 ? caller.pid : pidArg;
  const pgid = pgidArg === 0 ? pid : pgidArg;
  const rows = logicalRows(image.root.directory, pid, caller.row.rootPid);
  if (rows.length === 0) return { result: -ProcessErrno.SRCH, swept };
  const target = leaderOf(rows);
  if (pid !== caller.pid) {
    if (target.processIdentity.parentPid !== caller.pid)
      return { result: -ProcessErrno.SRCH, swept };
    if (sidOf(target) !== caller.sid) return { result: -ProcessErrno.PERM, swept };
    if (execd(target)) return { result: -ProcessErrno.ACCES, swept };
  }
  if (sidOf(target) === pid) return { result: -ProcessErrno.PERM, swept };
  const scope: GroupScope = { rootPid: caller.row.rootPid, sid: caller.sid };
  if (pgid !== pid && !groupExists(image.root.directory, pgid, scope))
    return { result: -ProcessErrno.PERM, swept };
  assign(image.root.directory, rows, pgid, sidOf(target));
  refreshNonOrphanedGroups(image.root);
  return { result: 0, swept };
}

/** Guest `setsid()` serialized on the process owner. */
export function serveGuestSetsid(image: OwnerImage): GroupChangeOutcome {
  const swept = checkSignalCaller(image);
  const caller = callerOf(image.handle);
  if (groupExists(image.root.directory, caller.pid, { rootPid: caller.row.rootPid }))
    return { result: -ProcessErrno.PERM, swept };
  assign(
    image.root.directory,
    logicalRows(image.root.directory, caller.pid, caller.row.rootPid),
    caller.pid,
    caller.pid,
  );
  image.root.ttys.onSetsid(caller.pid);
  refreshNonOrphanedGroups(image.root);
  return { result: caller.pid, swept };
}

function safeSidPgid(row: Row): { readonly sid: number; readonly pgid: number } | undefined {
  try {
    return { sid: sidOf(row), pgid: pgidOf(row) };
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return undefined;
  }
}

/** Record every live `(sid, pgid)` group that is currently non-orphaned (including groups whose
 * parent moved out via `setpgid`). */
function refreshNonOrphanedGroups(root: OwnerRoot, liveLogicalPids?: ReadonlySet<number>): void {
  const live = liveLogicalPids ?? collectLiveLogicalPids(root.directory);
  const seen = new Set<string>();
  for (const row of directoryProcesses(root.directory)) {
    if (row.parentPid === 0 || !rowUnexited(row)) continue;
    const mem = safeSidPgid(row);
    if (!mem || mem.sid <= 0 || mem.pgid <= 0) continue;
    const key = `${mem.sid}:${mem.pgid}`;
    if (seen.has(key) || root.jobControl.nonOrphanedGroups.has(key)) continue;
    seen.add(key);
    if (!isOrphanedProcessGroupLive(root.directory, mem.sid, mem.pgid, live)) {
      root.jobControl.nonOrphanedGroups.add(key);
    }
  }
}

function collectLiveLogicalPids(directory: SharedArrayBuffer): Set<number> {
  const live = new Set<number>();
  for (const row of directoryProcesses(directory)) {
    if (rowUnexited(row)) live.add(row.processIdentity.pid);
  }
  return live;
}

function liveLogicalPidsInGroup(
  directory: SharedArrayBuffer,
  sid: number,
  pgid: number,
  liveLogicalPids: ReadonlySet<number>,
): number[] {
  const seen = new Set<number>();
  for (const row of directoryGroupMembers(directory, pgid)) {
    if (row.parentPid === 0) continue;
    const mem = safeSidPgid(row);
    if (!mem || mem.sid !== sid) continue;
    const logicalPid = row.processIdentity.pid;
    if (liveLogicalPids.has(logicalPid)) seen.add(logicalPid);
  }
  return Array.from(seen);
}

/**
 * Top-level, non-reentrant post-turn reconciliation for POSIX session-leader exit hangup and
 * newly-orphaned process group `SIGHUP` + `SIGCONT`. Computes one `liveLogicalPids` snapshot
 * shared by both steps so Step 2 never double-signals a foreground group already hung up in Step 1.
 */
export function reconcileOwnerGroupLifecycles(
  root: OwnerRoot,
  onSignalNotice?: (outcome: GuestSignalOutcome) => void,
): void {
  const liveLogicalPids = collectLiveLogicalPids(root.directory);
  const signalledFgGroups = new Set<string>();
  for (const sid of root.ttys.attachedSessionIds()) {
    if (liveLogicalPids.has(sid)) continue;
    const detached = root.ttys.onSessionLeaderExit(sid);
    if (detached && detached.pgid > 0) {
      signalledFgGroups.add(`${detached.sid}:${detached.pgid}`);
    }
  }
  for (const logicalPid of root.ttys.trackedLogicalPids()) {
    if (!liveLogicalPids.has(logicalPid)) root.ttys.onProcessExit(logicalPid);
  }
  reconcileDeadLogicalProcesses(root, liveLogicalPids);
  for (const key of Array.from(root.jobControl.nonOrphanedGroups)) {
    const sep = key.indexOf(":");
    const sid = Number(key.slice(0, sep));
    const pgid = Number(key.slice(sep + 1));
    if (!isOrphanedProcessGroupLive(root.directory, sid, pgid, liveLogicalPids)) continue;
    root.jobControl.nonOrphanedGroups.delete(key);
    const members = liveLogicalPidsInGroup(root.directory, sid, pgid, liveLogicalPids);
    if (members.length === 0) continue;
    const anyCompleted = members.some((pid) => hasCompletedLogicalStop(root, pid));
    if (anyCompleted && !signalledFgGroups.has(key)) {
      const hup = deliverTtyGroupSignal(root, sid, pgid, Signal.SIGHUP);
      if (hup.pids.length > 0) onSignalNotice?.(hup);
      const cont = deliverTtyGroupSignal(root, sid, pgid, Signal.SIGCONT);
      if (cont.pids.length > 0) onSignalNotice?.(cont);
    }
    for (let i = 0; i < members.length; i++) cancelIncompleteCatchableStop(root, members[i]!);
  }
  refreshNonOrphanedGroups(root, liveLogicalPids);
}

/** Caller's authoritative POSIX `(logicalPid, pgid, sid, rootPid)` from the shared directory. */
export function readOwnerCallerMembership(sender: DirectoryHandle): {
  readonly row: Row;
  readonly logicalPid: number;
  readonly pgid: number;
  readonly sid: number;
  readonly rootPid: number;
} {
  const caller = callerOf(sender);
  return {
    row: caller.row,
    logicalPid: caller.pid,
    pgid: caller.pgid,
    sid: caller.sid,
    rootPid: caller.row.rootPid,
  };
}

/** True when at least one admitted process in `sessionId` belongs to `pgid`. */
export function hasLiveSessionGroup(
  directory: SharedArrayBuffer,
  sessionId: number,
  pgid: number,
): boolean {
  for (const row of directoryGroupMembers(directory, pgid)) {
    const mem = safeSidPgid(row);
    if (mem && mem.sid === sessionId && rowUnexited(row)) return true;
  }
  return false;
}

/** Deliver an owner-originated TTY signal (ISIG/SIGWINCH/SIGHUP/SIGCONT/SIGTTIN/SIGTTOU) to `(sessionId, pgid)`. */
export function deliverTtyGroupSignal(
  root: OwnerRoot,
  sessionId: number,
  pgid: number,
  signal: number,
  caller?: TtyCaller,
): GroupSignalDeliveryOutcome {
  const grouped = new Map<number, { primary: Row; priority: number; members: Row[] }>();
  for (const row of directoryGroupMembers(root.directory, pgid)) {
    if (row.parentPid === 0) continue;
    const mem = safeSidPgid(row);
    if (!mem || mem.sid !== sessionId) continue;
    const priority = rowPriority(row);
    const existing = grouped.get(row.processIdentity.pid);
    if (!existing) {
      grouped.set(row.processIdentity.pid, { primary: row, priority, members: [row] });
      continue;
    }
    existing.members.push(row);
    if (priority > existing.priority) {
      existing.primary = row;
      existing.priority = priority;
    }
  }
  const targets = Array.from(grouped.values(), ({ primary, members }) => ({ primary, members }));
  if (targets.length === 0) {
    return {
      delivered: false,
      pids: [],
      fatalPids: [],
      signal,
      callerStopped: false,
      callerHandled: false,
    };
  }
  return deliverOwnerGroupTargets(
    root,
    targets,
    signal,
    [],
    caller ? { callerImageKey: caller.imageKey, callerLogicalPid: caller.logicalPid } : undefined,
  );
}

/** Deliver an owner-originated TTY hangup/continue signal to the leader of `sessionId`. */
export function deliverTtySessionLeaderSignal(
  root: OwnerRoot,
  sessionId: number,
  signal: number,
): GuestSignalOutcome {
  const rows: Row[] = [];
  for (const row of directoryLogicalMembers(root.directory, sessionId)) {
    if (row.parentPid === 0) continue;
    const mem = safeSidPgid(row);
    if (!mem || mem.sid !== sessionId) continue;
    rows.push(row);
  }
  if (rows.length === 0) return { pids: [], fatalPids: [], signal };
  let primary = rows[0]!;
  let best = rowPriority(primary);
  for (let i = 1; i < rows.length; i++) {
    const p = rowPriority(rows[i]!);
    if (p > best) {
      best = p;
      primary = rows[i]!;
    }
  }
  return deliverOwnerGroupTargets(root, [{ primary, members: rows }], signal, []);
}

/**
 * Guest `kill_group(pgid, signal)` (including group-wide SIGKILL) serialized on the process owner.
 * Authorization uses POSIX's same-principal rule within the caller's runtime root: any process in
 * the root may signal any group in the root, including its own, and the runtime root itself is
 * never targeted.
 */
export function serveGuestKillGroup(
  image: OwnerImage,
  pgidArg: number,
  signal: number,
): GuestSignalOutcome {
  const preSwept = checkSignalCaller(image);
  const sig = checkedKillSignal(signal);
  if (!Number.isInteger(pgidArg) || pgidArg < 0)
    throw new ProcessError(ProcessErrno.INVAL, "invalid process group");
  const caller = callerOf(image.handle);
  const pgid = pgidArg === 0 ? caller.pgid : pgidArg;
  const targets = selectProcessGroup(image.root.directory, pgid, { rootPid: caller.row.rootPid });
  if (targets.length === 0)
    throw new ProcessError(ProcessErrno.SRCH, `unknown process group ${pgid}`);
  if (sig === 0) {
    return {
      pids: preSwept,
      fatalPids: preSwept,
      signal: preSwept.length > 0 ? Signal.SIGKILL : 0,
    };
  }
  return deliverOwnerGroupTargets(image.root, targets, sig, preSwept, {
    callerLogicalPid: caller.row.processIdentity.pid,
  });
}

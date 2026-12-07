import { controlLoad, controlStore } from "../control.js";
import {
  directoryGroupMembers,
  directoryLogicalMembers,
  directoryState,
  isCollectedProcess,
  type DirectoryHandle,
  type DirectoryMembership,
} from "../directory.js";
import { readOutcome } from "../outcome.js";
import {
  checkedKillSignal,
  checkedSpawnAttributes,
  ProcessErrno,
  ProcessError,
  Signal,
  type ProcessKind,
  type SpawnRequest,
} from "../types.js";
import { checkSignalCaller, deliverOwnerTargets, type GuestSignalOutcome } from "./signals.js";
import type { OwnerImage, OwnerRoot } from "./spawn.js";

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

/** A start that failed never became a process, so it joins no group. */
function started(row: Row): boolean {
  try {
    return readOutcome(row.signals.outcome)?.kind !== "start-failed";
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return false;
  }
}

function admitted(row: Row, scope: GroupScope): boolean {
  if (row.rootPid !== scope.rootPid || !started(row)) return false;
  return scope.sid === undefined || sidOf(row) === scope.sid;
}

function logicalRows(directory: SharedArrayBuffer, pid: number, rootPid: number): Row[] {
  const rows: Row[] = [];
  for (const row of directoryLogicalMembers(directory, pid)) {
    if (pgidOf(row) !== 0 && admitted(row, { rootPid })) rows.push(row);
  }
  return rows;
}

function leaderOf(rows: readonly Row[]): Row {
  for (const row of rows) {
    if (row.processKind === "process") return row;
  }
  return rows[0]!;
}

/** Threads share their process's identity, so every row of it moves together. */
function assign(rows: readonly Row[], pgid: number, sid: number): void {
  for (const row of rows) {
    try {
      controlStore(row.membership, 0, pgid);
      controlStore(row.membership, 1, sid);
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
    }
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
function execd(root: OwnerRoot, row: Row): boolean {
  return Math.abs(controlLoad(row.imageAdmission)) >= 2 || root.execCommitted.has(row.pid);
}

/** The caller's own membership, never unassigned for an admitted image. */
function callerOf(sender: DirectoryHandle): { row: Row; pid: number; pgid: number; sid: number } {
  const row = directoryState(sender);
  const pgid = pgidOf(row);
  if (pgid === 0) throw new ProcessError(ProcessErrno.INVAL, "caller has no process group");
  return { row, pid: row.processIdentity.pid, pgid, sid: sidOf(row) };
}

/**
 * One row per logical process of group `pgid`: the process's own row when it has one, so a
 * process with several worker threads receives one delivery. Reserved children published by
 * Turn C are included immediately; their signal transport works before launch. A runtime root
 * is the embedder's bookkeeping owner and the authorization boundary, never a target.
 */
function selectProcessGroup(directory: SharedArrayBuffer, pgid: number, scope: GroupScope): Row[] {
  const chosen = new Map<number, Row>();
  for (const row of directoryGroupMembers(directory, pgid)) {
    if (row.parentPid === 0 || !admitted(row, scope)) continue;
    const existing = chosen.get(row.processIdentity.pid);
    if (!existing || (existing.processKind !== "process" && row.processKind === "process"))
      chosen.set(row.processIdentity.pid, row);
  }
  return Array.from(chosen.values());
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
    if (execd(image.root, target)) return { result: -ProcessErrno.ACCES, swept };
  }
  if (sidOf(target) === pid) return { result: -ProcessErrno.PERM, swept };
  const scope: GroupScope = { rootPid: caller.row.rootPid, sid: caller.sid };
  if (pgid !== pid && !groupExists(image.root.directory, pgid, scope))
    return { result: -ProcessErrno.PERM, swept };
  assign(rows, pgid, sidOf(target));
  return { result: 0, swept };
}

/** Guest `setsid()` serialized on the process owner. */
export function serveGuestSetsid(image: OwnerImage): GroupChangeOutcome {
  const swept = checkSignalCaller(image);
  const caller = callerOf(image.handle);
  if (groupExists(image.root.directory, caller.pid, { rootPid: caller.row.rootPid }))
    return { result: -ProcessErrno.PERM, swept };
  assign(logicalRows(image.root.directory, caller.pid, caller.row.rootPid), caller.pid, caller.pid);
  return { result: caller.pid, swept };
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
  return deliverOwnerTargets(image.root, targets, sig, true, preSwept);
}

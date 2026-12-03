import { controlLoad, controlStore } from "./control.js";
import {
  directoryGroupMembers,
  directoryLogicalMembers,
  directoryState,
  isCollectedProcess,
  type DirectoryHandle,
} from "./directory.js";
import { readOutcome } from "./outcome.js";
import { OwnerRequest, OwnerSpawnFlags, type OwnerClaim } from "./owner-request.js";
import { ProcessErrno, ProcessError, checkedKillSignal } from "./types.js";
import { arrayAppend, MapConstructor, mapForEach, mapGet, mapSet } from "./intrinsics.ts";

/**
 * POSIX process groups and sessions, owned by the page. Every write to a row's pgid and sid
 * words happens here, inside one owner turn on the page: the broker serving a Worker's request
 * lane, or a page-realm client calling it directly. Membership, exec eligibility, child
 * admission and group-signal target selection therefore share one order
 * (docs/processes.md, "Process groups").
 * Jobs are untouched: a process keeps its job while it moves between groups.
 */
type Row = ReturnType<typeof directoryState>;

export interface GroupScope {
  /** The runtime root whose processes may be selected. */
  readonly rootPid: number;
  /** Restrict selection to one session, as terminal-originated signals do. */
  readonly sid?: number;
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
  const members = directoryLogicalMembers(directory, pid);
  for (let index = 0; index < members.length; index++) {
    const row = members[index]!;
    if (pgidOf(row) !== 0 && admitted(row, { rootPid })) arrayAppend(rows, row);
  }
  return rows;
}
function leaderOf(rows: readonly Row[]): Row {
  for (let index = 0; index < rows.length; index++)
    if (rows[index]!.processKind === "process") return rows[index]!;
  return rows[0]!;
}
/** Threads share their process's identity, so every row of it moves together. */
function assign(rows: readonly Row[], pgid: number, sid: number): void {
  for (let index = 0; index < rows.length; index++) {
    try {
      controlStore(rows[index]!.membership, 0, pgid);
      controlStore(rows[index]!.membership, 1, sid);
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
    }
  }
}
function groupExists(directory: SharedArrayBuffer, pgid: number, scope: GroupScope): boolean {
  const members = directoryGroupMembers(directory, pgid);
  for (let index = 0; index < members.length; index++)
    if (admitted(members[index]!, scope)) return true;
  return false;
}
/** An image generation past the first, current or being replaced, means the process exec'd. */
function execd(row: Row): boolean {
  return Math.abs(controlLoad(row.imageAdmission)) >= 2;
}

/**
 * One row per logical process of group `pgid`: the process's own row when it has one, so a
 * process with several worker threads receives one delivery. Reserved children that have
 * passed their spawn turn are included; their signal transport works before launch. A runtime
 * root is the embedder's bookkeeping owner and the authorization boundary, never a target.
 */
export function selectProcessGroup(
  directory: SharedArrayBuffer,
  pgid: number,
  scope: GroupScope,
): Row[] {
  const chosen = new MapConstructor<number, Row>();
  const members = directoryGroupMembers(directory, pgid);
  for (let index = 0; index < members.length; index++) {
    const row = members[index]!;
    if (row.parentPid === 0 || !admitted(row, scope)) continue;
    const existing = mapGet(chosen, row.processIdentity.pid);
    if (!existing || (existing.processKind !== "process" && row.processKind === "process"))
      mapSet(chosen, row.processIdentity.pid, row);
  }
  const targets: Row[] = [];
  mapForEach(chosen, (row) => arrayAppend(targets, row));
  return targets;
}

/** The caller's own membership, never unassigned for an admitted sender. */
function callerOf(sender: DirectoryHandle): { row: Row; pid: number; pgid: number; sid: number } {
  const row = directoryState(sender);
  const pgid = pgidOf(row);
  if (pgid === 0) throw new ProcessError(ProcessErrno.INVAL, "caller has no process group");
  return { row, pid: row.processIdentity.pid, pgid, sid: sidOf(row) };
}

function reserveSpawn(sender: DirectoryHandle, args: readonly number[]): number {
  const slot = args[0]!,
    pid = args[1]!,
    flags = args[2]!,
    pgroup = args[3]!;
  const caller = callerOf(sender);
  let child: Row;
  try {
    child = directoryState({ directory: sender.directory, slot, pid });
  } catch (error) {
    if (isCollectedProcess(error)) return -ProcessErrno.SRCH;
    throw error;
  }
  if (child.parentPid !== sender.pid) return -ProcessErrno.SRCH;
  if (pgidOf(child) !== 0) return -ProcessErrno.INVAL;
  if ((flags & ~(OwnerSpawnFlags.SETPGROUP | OwnerSpawnFlags.SETSID)) !== 0)
    return -ProcessErrno.INVAL;
  if (child.processKind === "thread") {
    if (flags !== 0) return -ProcessErrno.INVAL;
    assign([child], caller.pgid, caller.sid);
    return 0;
  }
  if (flags & OwnerSpawnFlags.SETSID) {
    // glibc applies SETSID first; a later setpgid on the new leader fails the same way.
    if (flags & OwnerSpawnFlags.SETPGROUP) return -ProcessErrno.PERM;
    assign([child], pid, pid);
    return 0;
  }
  if (!(flags & OwnerSpawnFlags.SETPGROUP) || pgroup === 0) {
    assign([child], flags & OwnerSpawnFlags.SETPGROUP ? pid : caller.pgid, caller.sid);
    return 0;
  }
  const scope = { rootPid: caller.row.rootPid, sid: caller.sid };
  if (pgroup < 0 || !groupExists(sender.directory, pgroup, scope)) return -ProcessErrno.PERM;
  assign([child], pgroup, caller.sid);
  return 0;
}

function setpgid(sender: DirectoryHandle, args: readonly number[]): number {
  const caller = callerOf(sender);
  const pid = args[0] || caller.pid;
  const pgid = args[1] || pid;
  if (pid < 0 || pgid < 0) return -ProcessErrno.INVAL;
  const rows = logicalRows(sender.directory, pid, caller.row.rootPid);
  if (rows.length === 0) return -ProcessErrno.SRCH;
  const target = leaderOf(rows);
  if (pid !== caller.pid) {
    if (target.processIdentity.parentPid !== caller.pid) return -ProcessErrno.SRCH;
    if (sidOf(target) !== caller.sid) return -ProcessErrno.PERM;
    if (execd(target)) return -ProcessErrno.ACCES;
  }
  if (sidOf(target) === pid) return -ProcessErrno.PERM;
  const scope = { rootPid: caller.row.rootPid, sid: caller.sid };
  if (pgid !== pid && !groupExists(sender.directory, pgid, scope)) return -ProcessErrno.PERM;
  assign(rows, pgid, sidOf(target));
  return 0;
}

function setsid(sender: DirectoryHandle): number {
  const caller = callerOf(sender);
  if (groupExists(sender.directory, caller.pid, { rootPid: caller.row.rootPid }))
    return -ProcessErrno.PERM;
  assign(logicalRows(sender.directory, caller.pid, caller.row.rootPid), caller.pid, caller.pid);
  return caller.pid;
}

/** Authorization is POSIX's same-principal rule: every process of the root may signal. */
function killGroup(
  sender: DirectoryHandle,
  args: readonly number[],
  deliver: (targets: readonly Row[], signal: number) => void,
): number {
  const caller = callerOf(sender);
  const signal = checkedKillSignal(args[1]!);
  if (args[0]! < 0) return -ProcessErrno.INVAL;
  const pgid = args[0] || caller.pgid;
  const targets = selectProcessGroup(sender.directory, pgid, { rootPid: caller.row.rootPid });
  if (targets.length === 0) return -ProcessErrno.SRCH;
  if (signal !== 0) deliver(targets, signal);
  return 0;
}

/** Serves one claimed request inside the owner turn. Errors are negative WASI errnos. */
export function serveGroupRequest(
  sender: DirectoryHandle,
  claim: OwnerClaim,
  deliver: (targets: readonly Row[], signal: number) => void,
): number {
  try {
    if (claim.opcode === OwnerRequest.SPAWN) return reserveSpawn(sender, claim.args);
    if (claim.opcode === OwnerRequest.SETPGID) return setpgid(sender, claim.args);
    if (claim.opcode === OwnerRequest.SETSID) return setsid(sender);
    if (claim.opcode === OwnerRequest.KILL_GROUP) return killGroup(sender, claim.args, deliver);
    return -52; // ENOSYS
  } catch (error) {
    if (error instanceof ProcessError) return -error.errno;
    throw error;
  }
}

/** Admission refuses a guest spawn whose reservation skipped the owner's turn. */
export function checkSpawnMembership(child: Row): void {
  if (pgidOf(child) === 0 || sidOf(child) === 0)
    throw new ProcessError(ProcessErrno.INVAL, "spawn reservation has no process group");
}

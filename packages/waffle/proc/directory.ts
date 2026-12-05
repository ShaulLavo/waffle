import { allocateSharedControl } from "../memory/control.ts";
import { requireBootstrapClaim, type BootstrapClaimed } from "../core/control/bootstrap-claim.ts";
import {
  TaggedCells,
  packedControl,
  controlCas,
  controlLoad,
  controlStore,
  type CellValidity,
} from "./control.js";
import { OutcomeCell, claimOutcome, readOutcome } from "./outcome.js";
import { START_DIAGNOSTIC_WORDS } from "./start-diagnostic.ts";
import {
  checkedProcessKind,
  snapshotLogicalProcessIdentity,
  type ProcessKind,
  ProcessErrno,
  ProcessError,
  type ProcessExit,
  type JobLifetime,
} from "./types.js";
import {
  initializeSpawnSignals,
  requestSignal,
  signalMask,
  type SignalTransport,
  type SpawnSignalAttributes,
} from "./signals.js";
import {
  arrayAppend,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  Uint32ArrayConstructor,
  cryptoGetRandomValues,
  typedArraySet,
  typedArraySubarray,
  MapConstructor,
  SetConstructor,
  mapGet,
  mapSet,
  mapHas,
  mapForEach,
  setHas,
  setAdd,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
  sharedArrayBufferByteLength,
  isSharedArrayBuffer,
} from "./intrinsics.ts";

const HEADER_BYTES = 32;
const PROCESS_ID = 79 + START_DIAGNOSTIC_WORDS;
const PROCESS_PARENT = PROCESS_ID + 1;
const PROCESS_KIND = PROCESS_ID + 2;
const IMAGE_ADMISSION = PROCESS_ID + 3;
const PROCESS_WORDS = PROCESS_ID + 4;
const JOB_WORDS = 10;
const INTENT_STEP = 0x100000000n;

function stampDirectoryAdmission(directory: SharedArrayBuffer): BigInt64Array {
  const word = new BigInt64ArrayConstructor(directory, 16, 1);
  for (;;) {
    const before = atomicsLoad(word, 0);
    if (before < 0n || before > 0x7ffffffe00000000n || (before & 0xffffffffn) === 0xffffffffn)
      throw new ProcessError(ProcessErrno.NOTSUP, "process admission identity exhausted");
    if (atomicsCompareExchange(word, 0, before, before + INTENT_STEP + 1n) === before) return word;
  }
}
/** Stamp before spawn preparation can hide a reservation from the page owner. */
export function beginDirectoryAdmission(directory: SharedArrayBuffer): () => void {
  const word = stampDirectoryAdmission(directory);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    atomicsAdd(word, 0, -1n);
    wakeDirectory(directory);
  };
}
/**
 * One admission stamp unit that travels with a spawn across realms: the process owner takes
 * it first in its prepare turn and whichever party settles the spawn releases it. Its own word
 * makes the release exactly one decrement and one directory wake, whoever calls it.
 */
export interface DirectoryStampUnit {
  readonly directory: SharedArrayBuffer;
  readonly held: SharedArrayBuffer;
}
export function takeDirectoryStampUnit(directory: SharedArrayBuffer): DirectoryStampUnit {
  stampDirectoryAdmission(directory);
  const held = allocateSharedControl(4);
  atomicsStore(new Int32ArrayConstructor(held), 0, 1);
  return { directory, held };
}
/** False when another holder already released this unit. */
export function releaseDirectoryStampUnit(unit: DirectoryStampUnit): boolean {
  if (atomicsCompareExchange(new Int32ArrayConstructor(unit.held), 0, 1, 0) !== 1) return false;
  atomicsAdd(new BigInt64ArrayConstructor(unit.directory, 16, 1), 0, -1n);
  wakeDirectory(unit.directory);
  return true;
}
export function isDirectoryStampUnit(value: unknown): value is DirectoryStampUnit {
  return (
    typeof value === "object" &&
    value !== null &&
    isSharedArrayBuffer(Reflect.get(value, "directory")) &&
    isSharedArrayBuffer(Reflect.get(value, "held")) &&
    sharedArrayBufferByteLength(Reflect.get(value, "held") as SharedArrayBuffer) === 4
  );
}

/** A pending stamp is not a cancellable reservation or permission to wait for a child. */
export function directoryAdmissionVersion(directory: SharedArrayBuffer): bigint {
  const version = atomicsLoad(new BigInt64ArrayConstructor(directory, 16, 1), 0);
  if ((version & 0xffffffffn) !== 0n)
    throw new ProcessError(ProcessErrno.NOTSUP, "process admission is unresolved");
  return version;
}

/** The page scope can observe an idle stamp without treating an in-flight spawn as an error. */
export function idleDirectoryAdmission(directory: SharedArrayBuffer): bigint | undefined {
  const version = atomicsLoad(new BigInt64ArrayConstructor(directory, 16, 1), 0);
  if ((version & 0xffffffffn) === 0n) return version;
}

/** Linearize the owner decision against every concurrent earlier spawn intent. No freeze. */
export function commitDirectoryAdmission(directory: SharedArrayBuffer, version: bigint): void {
  const word = new BigInt64ArrayConstructor(directory, 16, 1);
  if (atomicsCompareExchange(word, 0, version, version + INTENT_STEP) !== version)
    throw new ProcessError(ProcessErrno.NOTSUP, "process admission changed during exec");
}
export interface DirectoryHandle extends BootstrapClaimed {
  readonly directory: SharedArrayBuffer;
  readonly slot: number;
  readonly pid: number;
}
export function directoryCapacity(directory: SharedArrayBuffer): number {
  const capacity =
    (sharedArrayBufferByteLength(directory) - HEADER_BYTES) / ((PROCESS_WORDS + JOB_WORDS) * 8);
  if (!Number.isInteger(capacity) || capacity < 1) throw new TypeError("invalid process directory");
  return capacity;
}
export function createDirectory(capacity: number): SharedArrayBuffer {
  const directory = allocateSharedControl(
    HEADER_BYTES + capacity * (PROCESS_WORDS + JOB_WORDS) * 8,
  );
  typedArraySet(
    new Uint32ArrayConstructor(directory, 8, 2),
    cryptoGetRandomValues(new Uint32ArrayConstructor(2)),
  );
  return directory;
}
function row(directory: SharedArrayBuffer, slot: number, job = false): BigInt64Array {
  const capacity = directoryCapacity(directory);
  if (!Number.isInteger(slot) || slot < 0 || slot >= capacity)
    throw new TypeError("invalid process directory slot");
  return new BigInt64ArrayConstructor(
    directory,
    HEADER_BYTES + (job ? capacity * PROCESS_WORDS + slot * JOB_WORDS : slot * PROCESS_WORDS) * 8,
    job ? JOB_WORDS : PROCESS_WORDS,
  );
}
function validity(raw: BigInt64Array, id: number): CellValidity {
  return {
    buffer: typedArrayBuffer(raw) as SharedArrayBuffer,
    byteOffset: typedArrayByteOffset(raw),
    id,
  };
}
export function directoryProcessValidity(handle: DirectoryHandle): CellValidity {
  return validity(row(handle.directory, handle.slot), handle.pid);
}
function cells(raw: BigInt64Array, id: number, offset: number, count = 1): TaggedCells {
  return new TaggedCells(typedArraySubarray(raw, offset, offset + count), id);
}
// Escaping views require a live row; private retirement helpers intentionally retain
// their tagged access while forwarding lifecycle-3 ancestry.
function liveCells(raw: BigInt64Array, id: number, offset: number, count = 1): TaggedCells {
  return new TaggedCells(typedArraySubarray(raw, offset, offset + count), id, validity(raw, id));
}
function identity(raw: BigInt64Array): number {
  return identityOf(atomicsLoad(raw, 0));
}
function identityOf(control: bigint): number {
  return (control & 0xffffffffn) === 1n ? Number(control >> 32n) : 0;
}
function valid(raw: BigInt64Array, id: number): boolean {
  return atomicsLoad(raw, 0) === packedControl(id, 1);
}
function helpProcessCollection(
  directory: SharedArrayBuffer,
  slot: number,
  raw: BigInt64Array,
): void {
  const current = atomicsLoad(raw, 0);
  if ((current & 0xffffffffn) === 3n) finishCollection(directory, slot, Number(current >> 32n));
}
function allocate(
  directory: SharedArrayBuffer,
  id: number,
  job = false,
): { slot: number; raw: BigInt64Array } {
  helpDirectoryJobs(directory);
  for (let slot = 0; slot < directoryCapacity(directory); slot++) {
    const raw = row(directory, slot, job);
    if (!job) helpProcessCollection(directory, slot, raw);
    if (atomicsCompareExchange(raw, 0, 0n, packedControl(id, 2)) === 0n) return { slot, raw };
  }
  throw new ProcessError(
    ProcessErrno.AGAIN,
    job ? "job directory is full" : "process directory is full",
  );
}
export function directorySlots(directory: SharedArrayBuffer): number[] {
  return liveSlots(directory, false);
}
export function directoryJobs(directory: SharedArrayBuffer): number[] {
  return liveSlots(directory, true);
}
/**
 * Slots whose row holds a live identity. One view over the whole table: spawn sweeps every job
 * slot twice, and a view per slot costs more than the atomic reads themselves.
 */
function liveSlots(directory: SharedArrayBuffer, job: boolean): number[] {
  const capacity = directoryCapacity(directory);
  const words = job ? JOB_WORDS : PROCESS_WORDS;
  const table = new BigInt64ArrayConstructor(
    directory,
    HEADER_BYTES + (job ? capacity * PROCESS_WORDS * 8 : 0),
    capacity * words,
  );
  const slots: number[] = [];
  for (let slot = 0; slot < capacity; slot++)
    if (identityOf(atomicsLoad(table, slot * words))) arrayAppend(slots, slot);
  return slots;
}
export function directoryJob(directory: SharedArrayBuffer, slot: number, expected?: number) {
  const raw = row(directory, slot, true),
    id = expected ?? identity(raw);
  if (!id || !valid(raw, id)) throw new ProcessError(ProcessErrno.CHILD, "job has been collected");
  const data = new TaggedCells(raw, id);
  const leaderPid = data.load(2);
  const state = {
    slot,
    id,
    ownerPid: data.load(1),
    leaderPid,
    foreground: data.load(5) !== 0,
    jobLifetime: data.load(8) === 0 ? ("independent" as const) : ("caller-fatal" as const),
    lifetime: liveCells(raw, id, 8),
    retirement: liveCells(raw, id, 9),
    controlParent: liveCells(raw, id, 6),
    rootPid: data.load(7),
    pending: liveCells(raw, id, 4),
    outcome: new OutcomeCell(typedArraySubarray(raw, 3, 4), leaderPid, validity(raw, id)),
  };
  if (!valid(raw, id)) throw new ProcessError(ProcessErrno.CHILD, "job has been collected");
  return state;
}
function directoryProcessKind(kind: number): ProcessKind {
  if (kind === 1) return "thread";
  if (kind === 0) return "process";
  return checkedProcessKind(kind);
}
export function directoryState(handle: DirectoryHandle, slot = handle.slot) {
  // A bootstrap's own handle yields no process authority once the broker retired its image.
  requireBootstrapClaim(handle);
  const raw = row(handle.directory, slot),
    pid = slot === handle.slot ? handle.pid : identity(raw);
  if (!pid || !valid(raw, pid))
    throw new ProcessError(ProcessErrno.SRCH, "process incarnation was collected");
  const data = new TaggedCells(raw, pid),
    job = data.load(2),
    jobSlot = data.load(75);
  const group = directoryJob(handle.directory, jobSlot, job);
  const logicalPid = data.load(PROCESS_ID),
    logicalParent = data.load(PROCESS_PARENT),
    kind = data.load(PROCESS_KIND);
  const processIdentity = snapshotLogicalProcessIdentity({
    pid: logicalPid,
    parentPid: logicalParent,
  });
  const state = {
    slot,
    pid,
    parentPid: data.load(1),
    processIdentity,
    processKind: directoryProcessKind(kind),
    // Spawn/exec alone need this view; ordinary lookup keeps its existing construction bound.
    get imageAdmission() {
      return liveCells(raw, pid, IMAGE_ADMISSION);
    },
    job,
    jobSlot,
    rootPid: data.load(74),
    controlParent: liveCells(raw, pid, 73),
    jobOwner: group.ownerPid,
    jobLeaderPid: group.leaderPid,
    jobForeground: group.foreground,
    jobLifetime: group.jobLifetime,
    jobOutcome: group.outcome,
    jobControlParent: group.controlParent,
    jobPending: group.pending,
    confirmed: liveCells(raw, pid, 71),
    jobConfirmed: liveCells(raw, pid, 72),
    terminalAdmission: liveCells(raw, pid, 76),
    terminalStopped: liveCells(raw, pid, 77),
    signals: {
      interrupt: liveCells(raw, pid, 3),
      requestedSignal: liveCells(raw, pid, 4),
      outcome: new OutcomeCell(
        typedArraySubarray(raw, 5, 6),
        pid,
        validity(raw, pid),
        liveCells(raw, pid, 79, START_DIAGNOSTIC_WORDS),
      ),
      signalState: liveCells(raw, pid, 6, 65),
    } satisfies SignalTransport,
    wake: new Int32ArrayConstructor(handle.directory, 4, 1),
  };
  if (!valid(raw, pid))
    throw new ProcessError(ProcessErrno.SRCH, "process incarnation was collected");
  return state;
}
/** Collected incarnations retain their metadata until both cleanup and native return. */
export function directoryHasProcessSibling(handle: DirectoryHandle, processPid: number): boolean {
  directoryState(handle);
  for (let slot = 0; slot < directoryCapacity(handle.directory); slot++) {
    const raw = row(handle.directory, slot);
    const token = atomicsLoad(raw, 0),
      pid = Number(token >> 32n);
    const phase = token & 0xffffffffn;
    if (pid === handle.pid || (phase !== 1n && phase !== 3n && phase !== 4n)) continue;
    if (atomicsLoad(raw, PROCESS_ID) !== packedControl(pid, processPid)) continue;
    const complete =
      atomicsLoad(raw, 71) === packedControl(pid, 1) &&
      atomicsLoad(raw, 78) === packedControl(pid, 1);
    if (!complete && atomicsLoad(raw, 0) === token) return true;
  }
  return false;
}
/** Scan live identities without constructing state for unrelated process rows. */
export function findDirectoryProcess(handle: DirectoryHandle, pid: number) {
  const capacity = directoryCapacity(handle.directory);
  const processes = new BigInt64ArrayConstructor(
    handle.directory,
    HEADER_BYTES,
    capacity * PROCESS_WORDS,
  );
  for (let slot = 0; slot < capacity; slot++) {
    const token = atomicsLoad(processes, slot * PROCESS_WORDS);
    if ((token & 0xffffffffn) !== 1n || Number(token >> 32n) !== pid) continue;
    // The caller's own physical slot must still belong to its captured incarnation.
    if (slot === handle.slot && pid !== handle.pid) continue;
    try {
      return directoryState({ directory: handle.directory, slot, pid });
    } catch (error) {
      rethrowUnlessCollected(error);
    }
  }
  return undefined;
}
/** Only generation-captured entries escape enumeration; unrelated collection is harmless. */
export function isCollectedProcess(error: unknown): error is ProcessError {
  return (
    error instanceof ProcessError &&
    (error.errno === ProcessErrno.SRCH || error.errno === ProcessErrno.CHILD)
  );
}
function rethrowUnlessCollected(error: unknown): void {
  if (!isCollectedProcess(error)) throw error;
}
export function* directoryProcesses(
  directory: SharedArrayBuffer,
): Generator<ReturnType<typeof directoryState>> {
  for (let slot = 0; slot < directoryCapacity(directory); slot++) {
    const pid = identity(row(directory, slot));
    if (!pid) continue;
    try {
      yield directoryState({ directory, slot, pid });
    } catch (error) {
      rethrowUnlessCollected(error);
    }
  }
}
export function* directoryGroups(
  directory: SharedArrayBuffer,
): Generator<ReturnType<typeof directoryJob>> {
  for (let slot = 0; slot < directoryCapacity(directory); slot++) {
    const group = readDirectoryGroup(directory, slot);
    if (group === undefined) continue;
    try {
      yield group;
    } catch (error) {
      rethrowUnlessCollected(error);
    }
  }
}
/** Read-only execution-handle lookup: ignores processes whose job was sealed/collected. */
export function peekDirectoryProcess(
  directory: SharedArrayBuffer,
  pid: number,
): ReturnType<typeof directoryState> | undefined {
  const capacity = directoryCapacity(directory);
  const processes = new BigInt64ArrayConstructor(directory, HEADER_BYTES, capacity * PROCESS_WORDS);
  for (let slot = 0; slot < capacity; slot++) {
    const token = atomicsLoad(processes, slot * PROCESS_WORDS);
    if ((token & 0xffffffffn) !== 1n || Number(token >> 32n) !== pid) continue;
    const state = readUnsealedDirectoryProcess({ directory, slot, pid });
    if (state) return state;
  }
  return undefined;
}
/** Read-only logical-PID scan: returns live/zombie members whose job is not sealed. */
function peekDirectoryProcessesByLogicalPid(
  directory: SharedArrayBuffer,
  processId: number,
  callerSlot?: number,
  callerPid?: number,
): ReturnType<typeof directoryState>[] {
  const matches: ReturnType<typeof directoryState>[] = [];
  if (!Number.isInteger(processId) || processId <= 0 || processId > 0x7fffffff) return matches;
  const capacity = directoryCapacity(directory);
  const processes = new BigInt64ArrayConstructor(directory, HEADER_BYTES, capacity * PROCESS_WORDS);
  for (let slot = 0; slot < capacity; slot++) {
    const base = slot * PROCESS_WORDS;
    const token = atomicsLoad(processes, base);
    if ((token & 0xffffffffn) !== 1n) continue;
    const pid = Number(token >> 32n);
    if (callerSlot !== undefined && slot === callerSlot && pid !== callerPid) continue;
    if (atomicsLoad(processes, base + PROCESS_ID) !== packedControl(pid, processId)) continue;
    const state = readUnsealedDirectoryProcess({ directory, slot, pid });
    if (state) arrayAppend(matches, state);
  }
  return matches;
}
function readUnsealedDirectoryProcess(
  process: DirectoryHandle,
): ReturnType<typeof directoryState> | undefined {
  try {
    const state = directoryState(process);
    if (controlLoad(state.jobPending, 0) >= 0) return state;
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
  }
  return undefined;
}
/** Read-only execution-handle probe against an authoritative shared directory. */
export function probeDirectoryProcess(
  directory: SharedArrayBuffer,
  callerPid: number,
  pid: number,
): boolean {
  const target = peekDirectoryProcess(directory, pid);
  if (!target) throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
  try {
    return directoryControls(
      directory,
      () => {
        controlLoad(target.controlParent);
        return target.pid;
      },
      callerPid,
    );
  } catch (error) {
    if (isCollectedProcess(error))
      throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
    throw error;
  }
}
/** Read-only logical-PID probe against an authoritative shared directory. */
export function probeDirectoryLogicalPid(
  directory: SharedArrayBuffer,
  callerPid: number,
  processId: number,
  callerSlot?: number,
): boolean {
  const matches = peekDirectoryProcessesByLogicalPid(directory, processId, callerSlot, callerPid);
  let found = false;
  for (let index = 0; index < matches.length; index++) {
    const controlled = probeDirectoryMember(directory, matches[index]!, callerPid);
    if (controlled) return true;
    if (controlled === false) found = true;
  }
  if (!found) throw new ProcessError(ProcessErrno.SRCH, `unknown process ${processId}`);
  return false;
}
function probeDirectoryMember(
  directory: SharedArrayBuffer,
  target: ReturnType<typeof directoryState>,
  callerPid: number,
): boolean | undefined {
  try {
    return directoryControls(
      directory,
      () => {
        controlLoad(target.controlParent);
        return target.pid;
      },
      callerPid,
    );
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return undefined;
  }
}
/** Read-only job probe against an authoritative shared directory. */
export function probeDirectoryJob(
  directory: SharedArrayBuffer,
  callerPid: number,
  job: number,
): boolean {
  const group = peekDirectoryJob(directory, job);
  if (!group) throw new ProcessError(ProcessErrno.SRCH, `unknown job ${job}`);
  try {
    return directoryControls(directory, () => controlLoad(group.controlParent), callerPid, true);
  } catch (error) {
    if (isCollectedProcess(error)) throw new ProcessError(ProcessErrno.SRCH, `unknown job ${job}`);
    throw error;
  }
}
/** Read-only job lookup: never assists sealed collection or wakes the directory. */
export function peekDirectoryJob(
  directory: SharedArrayBuffer,
  id: number,
): ReturnType<typeof directoryJob> | undefined {
  for (let slot = 0; slot < directoryCapacity(directory); slot++) {
    const raw = row(directory, slot, true);
    const token = atomicsLoad(raw, 0);
    if ((token & 0xffffffffn) !== 1n || Number(token >> 32n) !== id) continue;
    try {
      return controlLoad(cells(raw, id, 4)) < 0 ? undefined : directoryJob(directory, slot, id);
    } catch (error) {
      rethrowUnlessCollected(error);
    }
  }
  return undefined;
}
export function findDirectoryJob(
  directory: SharedArrayBuffer,
  id: number,
): ReturnType<typeof directoryJob> | undefined {
  const expected = { id };
  for (let slot = 0; slot < directoryCapacity(directory); slot++) {
    const group = readDirectoryGroup(directory, slot, expected);
    if (group !== undefined) return group;
  }
  return undefined;
}
function readDirectoryGroup(
  directory: SharedArrayBuffer,
  slot: number,
  expected?: { id: number },
): ReturnType<typeof directoryJob> | undefined {
  const raw = row(directory, slot, true);
  const token = atomicsLoad(raw, 0);
  const id = Number(token >> 32n);
  if (!id) return undefined;
  const phase = token & 0xffffffffn;
  try {
    if (helpSealedJob(directory, slot, raw, id, phase)) return undefined;
    if (phase === 1n && (expected === undefined || id === expected.id))
      return directoryJob(directory, slot, id);
  } catch (error) {
    rethrowUnlessCollected(error);
  }
  return undefined;
}
/** Retiring ancestors remain traversable until every incoming link has been forwarded. */
function directoryParent(
  directory: SharedArrayBuffer,
  pid: number,
  retiringOnly = false,
): number | undefined {
  for (let slot = 0; slot < directoryCapacity(directory); slot++) {
    const raw = row(directory, slot),
      token = atomicsLoad(raw, 0);
    if (
      Number(token >> 32n) !== pid ||
      ((token & 0xffffffffn) !== 1n && (token & 0xffffffffn) !== 3n)
    )
      continue;
    if (retiringOnly && (token & 0xffffffffn) === 1n) return 0;
    try {
      const edge = controlLoad(cells(raw, pid, 73));
      const parent = edge < 0 ? -edge - 1 : edge;
      return atomicsLoad(raw, 0) === token ? parent : undefined;
    } catch (error) {
      rethrowUnlessCollected(error);
    }
  }
  return undefined;
}
export function directoryControls(
  directory: SharedArrayBuffer,
  first: () => number,
  caller: number,
  retiringOnly = false,
): boolean {
  // A vanished intermediate row implies forwarding progress. Restart from a live source
  // rather than treating that transient gap as failed authorization.
  for (let attempt = 0; attempt <= directoryCapacity(directory); attempt++) {
    const controlled = directoryControlAttempt(directory, first(), caller, retiringOnly);
    if (controlled !== undefined) return controlled;
  }
  return false;
}
function directoryControlAttempt(
  directory: SharedArrayBuffer,
  pid: number,
  caller: number,
  retiringOnly: boolean,
): boolean | undefined {
  const seen = new SetConstructor<number>();
  while (pid !== 0 && !setHas(seen, pid)) {
    if (pid === caller) return true;
    setAdd(seen, pid);
    const parent = directoryParent(directory, pid, retiringOnly);
    if (parent === undefined) return undefined;
    pid = parent;
  }
  return false;
}
function initializeDirectoryJob(
  raw: BigInt64Array,
  job: number,
  ownerPid: number,
  leaderPid: number,
  rootPid: number,
  foreground: boolean,
  jobLifetime: JobLifetime,
): void {
  for (let i = 1; i < typedArrayLength(raw); i++) atomicsStore(raw, i, packedControl(job, 0));
  atomicsStore(raw, 1, packedControl(job, ownerPid));
  atomicsStore(raw, 2, packedControl(job, leaderPid));
  atomicsStore(raw, 3, BigInt(leaderPid) << 3n);
  atomicsStore(raw, 4, packedControl(job, 1));
  atomicsStore(raw, 5, packedControl(job, Number(foreground)));
  atomicsStore(raw, 6, packedControl(job, ownerPid));
  atomicsStore(raw, 7, packedControl(job, rootPid));
  atomicsStore(raw, 8, packedControl(job, jobLifetime === "caller-fatal" ? 1 : 0));
}
function refuseCompletedDirectoryJob(count: number): void {
  if (count <= 0) throw new ProcessError(ProcessErrno.CHILD, "job has completed or been collected");
}
/** A known job's header can be collected, or recycled under its captured tag, while a spawn
 * reserves its row. Report that as spawn's collected-job error, not a stale process tag. */
function knownDirectoryJob(check: () => void): void {
  try {
    check();
  } catch (error) {
    if (!(error instanceof ProcessError) || error.errno !== ProcessErrno.SRCH) throw error;
    throw new ProcessError(ProcessErrno.CHILD, "unknown or collected job", { cause: error });
  }
}
/** Refuse a closing, completed or collected job, so capacity cannot mask that terminal error.
 * Like every admission check, it first settles caller-fatal job lifetimes, which can close a
 * job, publish its SIGKILL and wake the directory. It leaves the job's count untouched. */
function checkDirectoryJobJoinable(
  directory: SharedArrayBuffer,
  existing: ReturnType<typeof directoryJob>,
): void {
  knownDirectoryJob(() => {
    checkDirectoryJobAdmission(directory, existing);
    refuseCompletedDirectoryJob(controlLoad(existing.pending));
  });
}
type DirectoryCaller = ReturnType<typeof directoryState> | undefined;
function directoryCallerExited(caller: DirectoryCaller): boolean {
  if (!caller) return false;
  try {
    return readOutcome(caller.signals.outcome) !== null;
  } catch (error) {
    if (isCollectedProcess(error)) return true;
    throw error;
  }
}
/** An early join would have pinned the job, so the reservation would have succeeded and the
 * worker's final admission would have reported a caller that had already died before this
 * check. Keep that order at the join. */
function lateDirectoryJobRefusal(caller: DirectoryCaller, check: () => void): void {
  // Sample first: the check's own lifetime sweep can close a caller-fatal job and kill a
  // member caller, and that refusal must stay ECHILD as the worker's later check reports it.
  const exited = directoryCallerExited(caller);
  try {
    knownDirectoryJob(check);
  } catch (error) {
    const refused = error instanceof ProcessError && error.errno === ProcessErrno.CHILD;
    if (!refused || !exited) throw error;
    throw new ProcessError(ProcessErrno.SRCH, "process has exited", { cause: error });
  }
}
/** The target's own terminal state, without a directory-wide lifetime sweep. */
function refuseTerminalDirectoryJob(existing: ReturnType<typeof directoryJob>): void {
  refuseClosingDirectoryJob(existing);
  refuseCompletedDirectoryJob(controlLoad(existing.pending));
}
/** Capacity is retryable only while the target job can still accept the member. A job that
 * became terminal after the first check keeps its ECHILD over a full directory. */
function allocateDirectoryMember(
  directory: SharedArrayBuffer,
  pid: number,
  existing: ReturnType<typeof directoryJob> | undefined,
): ReturnType<typeof allocate> {
  try {
    return allocate(directory, pid);
  } catch (error) {
    const full = error instanceof ProcessError && error.errno === ProcessErrno.AGAIN;
    if (existing && full) knownDirectoryJob(() => refuseTerminalDirectoryJob(existing));
    throw error;
  }
}
/** The count increment linearizes the join for readers of the published job count. It runs
 * after every fallible step, so a refused or failed spawn never makes the job look occupied. */
function joinDirectoryJob(
  directory: SharedArrayBuffer,
  existing: ReturnType<typeof directoryJob>,
  caller: DirectoryCaller,
): void {
  lateDirectoryJobRefusal(caller, () => {
    // Check here, after row allocation, so a job that closed meanwhile is still refused.
    checkDirectoryJobAdmission(directory, existing);
    for (;;) {
      const count = controlLoad(existing.pending);
      refuseCompletedDirectoryJob(count);
      if (controlCas(existing.pending, 0, count, count + 1) === count) return;
    }
  });
}
export function reserveDirectoryProcess(
  handle: DirectoryHandle,
  pid: number,
  parentPid: number,
  job: number,
  ownerPid: number,
  jobSlot?: number,
  foreground = true,
  jobLifetime: JobLifetime = "independent",
  processKind: ProcessKind = "process",
): ReturnType<typeof reserveDirectoryProcessIntent> {
  // Root bootstrap starts with a fresh directory. Descendants must own a live caller row
  // before even the admission stamp may change this shared directory.
  if (parentPid !== 0) directoryState(handle);
  const release = beginDirectoryAdmission(handle.directory);
  try {
    return reserveDirectoryProcessIntent(
      handle,
      pid,
      parentPid,
      job,
      ownerPid,
      jobSlot,
      foreground,
      jobLifetime,
      processKind,
    );
  } finally {
    release();
  }
}

/**
 * The process owner's commit turn. The owner took this spawn's stamp unit in its prepare
 * turn and keeps it until the page registers or rejects the child, so this takes none.
 */
export function reserveDirectorySpawn(
  parent: DirectoryHandle,
  pid: number,
  job: number,
  ownerPid: number,
  jobSlot: number | undefined,
  foreground: boolean,
  jobLifetime: JobLifetime,
  processKind: ProcessKind,
  signals: SpawnSignalAttributes,
): ReturnType<typeof reserveDirectoryProcessIntent> {
  return reserveDirectoryProcessIntent(
    parent,
    pid,
    parent.pid,
    job,
    ownerPid,
    jobSlot,
    foreground,
    jobLifetime,
    processKind,
    signals,
  );
}

function reserveDirectoryProcessIntent(
  handle: DirectoryHandle,
  pid: number,
  parentPid: number,
  job: number,
  ownerPid: number,
  jobSlot?: number,
  foreground = true,
  jobLifetime: JobLifetime = "independent",
  processKind: ProcessKind = "process",
  signals: SpawnSignalAttributes = {},
): DirectoryHandle & { readonly kind: "directory"; readonly lifetime: SharedArrayBuffer } {
  const kind = checkedProcessKind(processKind);
  const parent = parentPid === 0 ? undefined : directoryState(handle);
  if (parentPid === 0 && kind === "thread")
    throw new ProcessError(ProcessErrno.INVAL, "root cannot be a thread");
  const processIdentity =
    kind === "thread"
      ? parent!.processIdentity
      : { pid, parentPid: parent?.processIdentity.pid ?? 0 };
  const lifetime = allocateSharedControl(16);
  const observation = new BigInt64ArrayConstructor(lifetime);
  atomicsStore(
    observation,
    0,
    atomicsLoad(new BigInt64ArrayConstructor(handle.directory, 8, 1), 0),
  );
  atomicsStore(observation, 1, packedControl(pid, 1));
  let created: ReturnType<typeof allocate> | undefined;
  let reserved: ReturnType<typeof allocate> | undefined;
  try {
    let group: { slot: number; rootPid: number };
    let existing: ReturnType<typeof directoryJob> | undefined;
    if (jobSlot === undefined) {
      const rootPid = parentPid === 0 ? pid : directoryState(handle).rootPid;
      created = allocate(handle.directory, job, true);
      initializeDirectoryJob(created.raw, job, ownerPid, pid, rootPid, foreground, jobLifetime);
      group = { slot: created.slot, rootPid };
    } else {
      existing = directoryJob(handle.directory, jobSlot, job);
      checkDirectoryJobJoinable(handle.directory, existing);
      group = existing;
    }
    // Phase-2 rows are invisible to job and process readers until publication below.
    reserved = allocateDirectoryMember(handle.directory, pid, existing);
    const raw = reserved.raw;
    for (let i = 1; i < typedArrayLength(raw); i++) atomicsStore(raw, i, packedControl(pid, 0));
    atomicsStore(raw, 1, packedControl(pid, parentPid));
    atomicsStore(raw, 2, packedControl(pid, job));
    atomicsStore(raw, 73, packedControl(pid, parentPid));
    atomicsStore(raw, 74, packedControl(pid, group.rootPid));
    atomicsStore(raw, 75, packedControl(pid, group.slot));
    atomicsStore(raw, PROCESS_ID, packedControl(pid, processIdentity.pid));
    atomicsStore(raw, PROCESS_PARENT, packedControl(pid, processIdentity.parentPid));
    atomicsStore(raw, PROCESS_KIND, packedControl(pid, kind === "thread" ? 1 : 0));
    atomicsStore(raw, IMAGE_ADMISSION, packedControl(pid, 1));
    atomicsStore(raw, 5, BigInt(pid) << 3n);
    // Spawn attributes and the inherited mask take effect before anyone can signal the child.
    initializeSpawnSignals(
      cells(raw, pid, 6, 65),
      parent ? signalMask(parent.signals.signalState) : 0n,
      signals,
    );
    // Last fallible step. Nothing after the count increment can throw, so it needs no undo.
    if (existing) joinDirectoryJob(handle.directory, existing, parent);
    // A new job stays private until its leader owns an initialized process row.
    // No fallible allocation remains once other workers can join the published job.
    if (created) atomicsStore(created.raw, 0, packedControl(job, 1));
    atomicsStore(raw, 0, packedControl(pid, 1));
    return { kind: "directory", directory: handle.directory, slot: reserved.slot, pid, lifetime };
  } catch (error) {
    if (reserved) atomicsCompareExchange(reserved.raw, 0, packedControl(pid, 2), 0n);
    if (created) atomicsCompareExchange(created.raw, 0, packedControl(job, 2), 0n);
    throw error;
  }
}
export function wakeDirectory(directory: SharedArrayBuffer): void {
  const wake = new Int32ArrayConstructor(directory, 4, 1);
  atomicsAdd(wake, 0, 1);
  atomicsNotify(wake, 0);
}
export function confirmDirectoryProcess(handle: DirectoryHandle): void {
  const state = directoryState(handle);
  const outcome = readOutcome(state.signals.outcome);
  if (!outcome) throw new Error("cannot confirm a running process");
  // Cache the typed leader outcome before a consuming wait can recycle its process row.
  if (state.pid === state.jobLeaderPid) claimOutcome(state.jobOutcome, outcome);
  controlStore(state.confirmed, 0, 1);
  if (controlCas(state.jobConfirmed, 0, 0, 1) === 0) releaseJobPending(state);
  retireOrphans(handle);
  wakeDirectory(handle.directory);
}
/**
 * The last pending decrement lets a waiter collect the job before `add` rechecks the header,
 * so a collected job here means the confirmation already counted.
 */
function releaseJobPending(state: ReturnType<typeof directoryState>): void {
  try {
    state.jobPending.add(0, -1);
  } catch (error) {
    rethrowUnlessCollected(error);
  }
}
function find(directory: SharedArrayBuffer, pid: number): DirectoryHandle | undefined {
  for (let slot = 0; slot < directoryCapacity(directory); slot++)
    if (identity(row(directory, slot)) === pid) return { directory, slot, pid };
  return undefined;
}
function settleJobLifetime(directory: SharedArrayBuffer, slot: number): boolean {
  try {
    const group = directoryJob(directory, slot);
    const lifetime = controlLoad(group.lifetime);
    // Another sweep may have closed this job and not yet signalled its members: finish it.
    if (lifetime === 3) return signalDirectoryJob(directory, group.id);
    if (lifetime !== 1) return false;
    const owner = find(directory, group.ownerPid);
    // A concurrent sweep can settle the job and let its owner be collected after our sample.
    if (!owner && controlLoad(group.lifetime) !== 1) return settleJobLifetime(directory, slot);
    if (!owner) throw new Error("owned job lost its owner identity");
    const outcome = readOutcome(directoryState(owner).signals.outcome);
    if (!outcome) return false;
    const next = outcome.kind === "signaled" ? 3 : 2;
    if (controlCas(group.lifetime, 0, 1, next) !== 1) return false;
    if (next === 3) signalDirectoryJob(directory, group.id);
    wakeDirectory(directory);
    return true;
  } catch (error) {
    if (isCollectedProcess(error)) return false;
    throw error;
  }
}
/** True when this delivery chose a member's outcome; a repeated SIGKILL changes nothing. */
function signalDirectoryJob(directory: SharedArrayBuffer, job: number): boolean {
  const slots = directorySlots(directory);
  let changed = false;
  for (let index = 0; index < slots.length; index++)
    changed = signalDirectoryMember(directory, slots[index]!, job) || changed;
  return changed;
}
function signalDirectoryMember(directory: SharedArrayBuffer, slot: number, job: number): boolean {
  try {
    const state = directoryState({ directory, slot, pid: identity(row(directory, slot)) });
    if (state.job !== job) return false;
    return requestSignal(state.signals, 9).action !== "settled";
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return false;
  }
}
/**
 * Shared reservations must observe owner death even before their spawn notice is admitted.
 * Every closing job's members get SIGKILL, including a job another sweep closed and paused
 * before signalling, and the sweep repeats until nothing changes, so a killed member's own
 * caller-fatal jobs close too.
 */
export function settleDirectoryJobLifetimes(directory: SharedArrayBuffer): void {
  let changed: boolean;
  do {
    changed = false;
    const jobs = directoryJobs(directory);
    for (let index = 0; index < jobs.length; index++)
      changed = settleJobLifetime(directory, jobs[index]!) || changed;
  } while (changed);
}
export function checkDirectoryJobAdmission(
  directory: SharedArrayBuffer,
  group: ReturnType<typeof directoryJob>,
): void {
  settleDirectoryJobLifetimes(directory);
  refuseClosingDirectoryJob(group);
}
function refuseClosingDirectoryJob(group: ReturnType<typeof directoryJob>): void {
  if (controlLoad(group.lifetime) === 3)
    throw new ProcessError(ProcessErrno.CHILD, "owned job is closing");
}
/** A collector freezes its forwarding edge before moving descendants. A frozen edge is
 * a shared, helpable dependency: its parent cannot be freed until that collection finishes.
 * Consequently a suspended helper cannot later reinstall a freed ancestor: all CAS sources
 * naming its collected child have already disappeared before that child's slot is freed. */
function finishCollection(directory: SharedArrayBuffer, slot: number, pid: number): void {
  // Explicit frames keep a full-capacity chain of suspended collectors off the JS stack.
  const pending = [{ slot, pid }];
  while (pending.length) {
    const frame = pending[pending.length - 1]!;
    const dependency = finishCollectionStep(directory, frame.slot, frame.pid);
    if (dependency) arrayAppend(pending, dependency);
    else pending.length--;
  }
}
function finishCollectionStep(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
): { slot: number; pid: number } | undefined {
  const raw = row(directory, slot),
    retiring = packedControl(pid, 3);
  if (atomicsLoad(raw, 0) !== retiring) return;
  const forwarding = cells(raw, pid, 73);
  const parent = collectionParent(raw, pid, forwarding);
  if (parent === undefined) return;
  for (;;) {
    if (atomicsLoad(raw, 0) !== retiring) return;
    const forwarded = forwardProcessChildren(directory, slot, pid, parent);
    if (typeof forwarded !== "boolean") return forwarded;
    forwardProcessJobs(directory, pid, parent);
    if (forwarded) continue;
    // No positive link or frozen forwarding dependency can now introduce a new link to pid.
    atomicsCompareExchange(raw, 0, retiring, packedControl(pid, 4));
    freeReturnedProcess(raw, pid);
    wakeDirectory(directory);
    return;
  }
}

function freezeCollectionParent(
  raw: BigInt64Array,
  pid: number,
  forwarding: TaggedCells,
): number | undefined {
  const retiring = packedControl(pid, 3);
  for (;;) {
    if (atomicsLoad(raw, 0) !== retiring) return undefined;
    const previous = controlLoad(forwarding);
    if (previous < 0) return -previous - 1;
    if (controlCas(forwarding, 0, previous, -(previous + 1)) === previous) return previous;
  }
}
function collectionParent(
  raw: BigInt64Array,
  pid: number,
  forwarding: TaggedCells,
): number | undefined {
  try {
    return freezeCollectionParent(raw, pid, forwarding);
  } catch (error) {
    rethrowUnlessMissingProcess(error);
    return undefined;
  }
}
function rethrowUnlessMissingProcess(error: unknown): void {
  if (!(error instanceof ProcessError) || error.errno !== ProcessErrno.SRCH) throw error;
}
function forwardProcessChildren(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
  parent: number,
): boolean | { slot: number; pid: number } {
  let changed = false;
  for (let childSlot = 0; childSlot < directoryCapacity(directory); childSlot++) {
    const child = row(directory, childSlot);
    const token = atomicsLoad(child, 0);
    if (token === 0n || childSlot === slot) continue;
    const forwarded = forwardProcessChild(child, token, childSlot, pid, parent);
    if (typeof forwarded !== "boolean") return forwarded;
    changed = forwarded || changed;
  }
  return changed;
}
function forwardProcessChild(
  raw: BigInt64Array,
  token: bigint,
  slot: number,
  pid: number,
  parent: number,
): boolean | { slot: number; pid: number } {
  const child = Number(token >> 32n);
  const phase = Number(token & 0xffffffffn);
  if (phase !== 1 && phase !== 3) return false;
  const edge = cells(raw, child, 73);
  try {
    const current = controlLoad(edge);
    if (current === pid) {
      controlCas(edge, 0, pid, parent);
      return true;
    }
    // Help the descendant whose frozen forwarding edge pins this process row.
    if (current === -(pid + 1) && phase === 3) return { slot, pid: child };
  } catch (error) {
    rethrowUnlessMissingProcess(error);
  }
  return false;
}
function forwardProcessJobs(directory: SharedArrayBuffer, pid: number, parent: number): void {
  for (let slot = 0; slot < directoryCapacity(directory); slot++) {
    const raw = row(directory, slot, true);
    const id = identity(raw);
    if (!id) continue;
    try {
      controlCas(cells(raw, id, 6), 0, pid, parent);
    } catch (error) {
      rethrowUnlessMissingProcess(error);
    }
  }
}

export function collectDirectoryProcess(handle: DirectoryHandle): ProcessExit {
  settleDirectoryJobLifetimes(handle.directory);
  // Individual collection can race an already-sealed job. Only this process's
  // captured identity and safety fences are needed; the job header may be retiring.
  const raw = row(handle.directory, handle.slot);
  if (!valid(raw, handle.pid))
    throw new ProcessError(ProcessErrno.CHILD, "child was already collected");
  if (!controlLoad(cells(raw, handle.pid, 71)) || !controlLoad(cells(raw, handle.pid, 72)))
    throw new ProcessError(ProcessErrno.AGAIN, "child has not exited safely");
  const result = readOutcome(
    new OutcomeCell(typedArraySubarray(raw, 5, 6), handle.pid, validity(raw, handle.pid)),
  )!;
  if (
    atomicsCompareExchange(raw, 0, packedControl(handle.pid, 1), packedControl(handle.pid, 3)) !==
    packedControl(handle.pid, 1)
  )
    throw new ProcessError(ProcessErrno.CHILD, "child was already collected");
  finishCollection(handle.directory, handle.slot, handle.pid);
  return result;
}
/** Recover any sealed job, including a claimant suspended before publishing lifecycle 3. */
export function helpDirectoryJobs(directory: SharedArrayBuffer): void {
  for (let slot = 0; slot < directoryCapacity(directory); slot++) {
    const raw = row(directory, slot, true),
      token = atomicsLoad(raw, 0),
      phase = token & 0xffffffffn;
    if (!token || (phase !== 1n && phase !== 3n)) continue;
    const id = Number(token >> 32n);
    try {
      helpSealedJob(directory, slot, raw, id, phase);
    } catch (error) {
      rethrowUnlessCollected(error);
    }
  }
}
function helpSealedJob(
  directory: SharedArrayBuffer,
  slot: number,
  raw: BigInt64Array,
  id: number,
  phase: bigint,
): boolean {
  if (phase !== 3n && (phase !== 1n || controlLoad(cells(raw, id, 4)) >= 0)) return false;
  finishDirectoryJob(directory, slot, id);
  return true;
}
/** The negative pending count is the durable consuming claim. Every subsequent step is
 * helpable without the original worker or its final notification to the host. */
function finishDirectoryJob(directory: SharedArrayBuffer, slot: number, job: number): void {
  const group = row(directory, slot, true),
    ready = packedControl(job, 1),
    retiring = packedControl(job, 3);
  let token = atomicsLoad(group, 0);
  if (token === ready) {
    // A helper may have retired and reused the header after our lifecycle read.
    if (atomicsLoad(group, 4) !== packedControl(job, -1)) return;
    atomicsCompareExchange(group, 0, ready, retiring);
    token = atomicsLoad(group, 0);
  }
  if (token !== retiring) return;
  const members = new MapConstructor<number, RetiringJobMember>();
  for (let processSlot = 0; processSlot < directoryCapacity(directory); processSlot++)
    freezeRetiringJobMember(directory, processSlot, job, members);
  const forwarded = new MapConstructor<number, number>();
  const destination = (pid: number) => jobMemberDestination(members, forwarded, pid);
  // One pass forwards a whole retired job, rather than one full-directory scan per member.
  // Outside collectors whose frozen edges pin a member are helped before freeing that row.
  for (;;) {
    if (atomicsLoad(group, 0) !== retiring) return;
    if (!forwardRetiringJobEdges(directory, members, destination)) break;
  }
  // Once no outside incoming edge can recreate a member link, collapse the frozen
  // internal edges too. A helper resuming after partial freeing can then reconstruct
  // the same outside destination without any history of already-freed members.
  mapForEach(members, (member, pid) =>
    collapseJobMemberEdge(directory, member, pid, destination(pid)),
  );
  mapForEach(members, (member, pid) => {
    const raw = row(directory, member.slot);
    atomicsCompareExchange(raw, 0, packedControl(pid, 3), packedControl(pid, 4));
    freeReturnedProcess(raw, pid);
  });
  atomicsCompareExchange(group, 0, retiring, 0n);
  wakeDirectory(directory);
}
type RetiringJobMember = { slot: number; parent: number };

function freezeRetiringJobMember(
  directory: SharedArrayBuffer,
  slot: number,
  job: number,
  members: Map<number, RetiringJobMember>,
): void {
  const raw = row(directory, slot);
  const token = atomicsLoad(raw, 0);
  const pid = Number(token >> 32n);
  const phase = token & 0xffffffffn;
  if (!pid || (phase !== 1n && phase !== 3n)) return;
  try {
    if (controlLoad(cells(raw, pid, 2)) !== job) return;
    if (phase === 1n && atomicsCompareExchange(raw, 0, token, packedControl(pid, 3)) !== token)
      return;
    const parent = freezeCollectionParent(raw, pid, cells(raw, pid, 73));
    if (parent !== undefined) mapSet(members, pid, { slot, parent });
  } catch (error) {
    rethrowUnlessCollected(error);
  }
}
function jobMemberDestination(
  members: ReadonlyMap<number, RetiringJobMember>,
  forwarded: Map<number, number>,
  pid: number,
): number {
  const trail: number[] = [];
  while (mapHas(members, pid) && !mapHas(forwarded, pid)) {
    arrayAppend(trail, pid);
    pid = mapGet(members, pid)!.parent;
  }
  const parent = mapGet(forwarded, pid) ?? pid;
  for (let index = 0; index < trail.length; index++) mapSet(forwarded, trail[index]!, parent);
  return parent;
}
function forwardRetiringJobEdges(
  directory: SharedArrayBuffer,
  members: ReadonlyMap<number, RetiringJobMember>,
  destination: (pid: number) => number,
): boolean {
  let changed = false;
  for (let slot = 0; slot < directoryCapacity(directory); slot++)
    changed = forwardOutsideProcess(directory, slot, members, destination) || changed;
  for (let slot = 0; slot < directoryCapacity(directory); slot++)
    changed = forwardOutsideJob(directory, slot, members, destination) || changed;
  return changed;
}
function forwardOutsideProcess(
  directory: SharedArrayBuffer,
  slot: number,
  members: ReadonlyMap<number, RetiringJobMember>,
  destination: (pid: number) => number,
): boolean {
  const raw = row(directory, slot);
  const token = atomicsLoad(raw, 0);
  const pid = Number(token >> 32n);
  const phase = token & 0xffffffffn;
  if (!pid || mapHas(members, pid) || (phase !== 1n && phase !== 3n)) return false;
  try {
    const edge = cells(raw, pid, 73);
    const parent = controlLoad(edge);
    if (mapHas(members, parent)) {
      controlCas(edge, 0, parent, destination(parent));
      return true;
    }
    if (parent < 0 && mapHas(members, -parent - 1) && phase === 3n) {
      finishCollection(directory, slot, pid);
      return true;
    }
  } catch (error) {
    rethrowUnlessCollected(error);
  }
  return false;
}
function forwardOutsideJob(
  directory: SharedArrayBuffer,
  slot: number,
  members: ReadonlyMap<number, RetiringJobMember>,
  destination: (pid: number) => number,
): boolean {
  const raw = row(directory, slot, true);
  const token = atomicsLoad(raw, 0);
  const id = Number(token >> 32n);
  const phase = token & 0xffffffffn;
  if (!id || (phase !== 1n && phase !== 3n)) return false;
  try {
    const edge = cells(raw, id, 6);
    const parent = controlLoad(edge);
    if (!mapHas(members, parent)) return false;
    controlCas(edge, 0, parent, destination(parent));
    return true;
  } catch (error) {
    rethrowUnlessCollected(error);
    return false;
  }
}
function collapseJobMemberEdge(
  directory: SharedArrayBuffer,
  member: RetiringJobMember,
  pid: number,
  parent: number,
): void {
  if (parent === member.parent) return;
  try {
    controlCas(cells(row(directory, member.slot), pid, 73), 0, -(member.parent + 1), -(parent + 1));
  } catch (error) {
    rethrowUnlessCollected(error);
  }
}
export function collectDirectoryJob(
  directory: SharedArrayBuffer,
  slot: number,
  job: number,
): ProcessExit {
  let result: ProcessExit;
  try {
    const group = directoryJob(directory, slot, job);
    const outcome = readOutcome(group.outcome);
    const pending = controlLoad(group.pending);
    if (pending < 0) throw new ProcessError(ProcessErrno.CHILD, "job was already collected");
    if (!outcome || pending !== 0)
      throw new ProcessError(ProcessErrno.AGAIN, "job has not become empty");
    result = outcome;
  } catch (error) {
    if (isCollectedProcess(error))
      throw new ProcessError(ProcessErrno.CHILD, "job was already collected");
    throw error;
  }
  // This tagged CAS is the consuming linearization point. Once it succeeds, a
  // helper may immediately free/reuse the header, so a post-CAS live-row check
  // would discard our successful claim. The complete expected word rejects a
  // competing collector and every replacement incarnation without touching it.
  const pending = typedArraySubarray(row(directory, slot, true), 4, 5);
  if (
    atomicsCompareExchange(pending, 0, packedControl(job, 0), packedControl(job, -1)) !==
    packedControl(job, 0)
  ) {
    throw new ProcessError(ProcessErrno.CHILD, "job was already collected");
  }
  finishDirectoryJob(directory, slot, job);
  return result;
}

function retireOrphans(handle: DirectoryHandle): void {
  for (let slot = 0; slot < directoryCapacity(handle.directory); slot++) {
    const pid = identity(row(handle.directory, slot));
    if (!pid) continue;
    retireOrphan({ directory: handle.directory, slot, pid });
  }
}
function retireOrphan(process: DirectoryHandle): void {
  try {
    const state = directoryState(process);
    if (!controlLoad(state.confirmed) || !controlLoad(state.jobConfirmed)) return;
    if (!directoryParentLive(process.directory, state.parentPid) && state.parentPid !== 0)
      collectDirectoryProcess({ directory: process.directory, slot: state.slot, pid: state.pid });
  } catch (error) {
    rethrowUnlessCollected(error);
  }
}
function directoryParentLive(directory: SharedArrayBuffer, pid: number): boolean {
  const parent = find(directory, pid);
  if (!parent) return false;
  try {
    return !readOutcome(directoryState(parent).signals.outcome);
  } catch (error) {
    rethrowUnlessCollected(error);
    return false;
  }
}

/** Exact captured storage, not ordinary live process authority. */
export function directoryObservationLocation(handle: DirectoryHandle): {
  readonly identity: BigInt64Array;
  readonly outcome: BigInt64Array;
  readonly nativeReturn: BigInt64Array;
  readonly domain: bigint;
} {
  const raw = row(handle.directory, handle.slot);
  return {
    identity: typedArraySubarray(raw, 0, 1),
    outcome: typedArraySubarray(raw, 5, 6),
    nativeReturn: typedArraySubarray(raw, 78, 79),
    domain: atomicsLoad(new BigInt64ArrayConstructor(handle.directory, 8, 1), 0),
  };
}
function freeReturnedProcess(raw: BigInt64Array, pid: number): void {
  if (atomicsLoad(raw, 78) !== packedControl(pid, 1)) return;
  atomicsCompareExchange(raw, 0, packedControl(pid, 4), 0n);
}
/** Called only after the stable observation token has expired. */
export function returnDirectoryProcess(handle: DirectoryHandle): void {
  const raw = row(handle.directory, handle.slot);
  if (Number(atomicsLoad(raw, 0) >> 32n) !== handle.pid) return;
  atomicsCompareExchange(raw, 78, packedControl(handle.pid, 0), packedControl(handle.pid, 1));
  freeReturnedProcess(raw, handle.pid);
  wakeDirectory(handle.directory);
}

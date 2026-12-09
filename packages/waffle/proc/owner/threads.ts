import { controlLoad, type ControlCells } from "../control.js";
import { directoryState, isCollectedProcess, type DirectoryHandle } from "../directory.js";
import {
  ArbiterState,
  MAIN_THREAD_ID,
  readArbiter,
  THREAD_ID_LIMIT,
} from "../directory/arbiter.js";
import { atomicsLoad, atomicsStore, objectFreeze } from "../intrinsics.ts";
import { ParkLaneWord, PermitState } from "../../core/control/park-lane.js";
import { JOB_STOP_ACK_FUTEX, wakeParkWord } from "../signals.js";
import { ProcessErrno, ProcessError } from "../types.js";

type DirectoryProcess = ReturnType<typeof directoryState>;

export const ThreadImagePhase = objectFreeze({
  /** Permit `PENDING`: no guest instruction has run; teardown can still refuse it. */
  STARTING: "starting",
  /** Permit `GRANTED`: in the stop quorum and teardown's join set until its stop witness. */
  GRANTED: "granted",
  /** Permit `REVOKED`: the Worker returns without running guest code. */
  REVOKED: "revoked",
} as const);
export type ThreadImagePhase = (typeof ThreadImagePhase)[keyof typeof ThreadImagePhase];

/** Worker-count policy: secondary threads per process. */
const MAX_PROCESS_THREADS = 4;

export interface ThreadImage {
  readonly tid: number;
  readonly key: number;
  /** The process incarnation's image generation the image belongs to. */
  readonly epoch: number;
  phase: ThreadImagePhase;
  readonly permit?: Int32Array;
  readonly park?: Int32Array;
  /** The image's job-stop acknowledgement word. */
  readonly ack?: ControlCells;
}

interface ProcessThreadSet {
  readonly handle: DirectoryHandle;
  readonly logicalPid: number;
  epoch: number;
  mainImage?: number;
  nextTid: number;
  /** Every registered image of the row, across an exec overlap, keyed by owner image key. */
  readonly images: Map<number, ThreadImage>;
}

export interface ThreadImageRegistration {
  readonly key: number;
  readonly handle: DirectoryHandle;
  readonly generation: number;
  readonly parkLane?: SharedArrayBuffer;
  readonly ack?: ControlCells;
}

export interface ThreadAdmission {
  readonly key: number;
  readonly parkLane: SharedArrayBuffer;
  readonly ack: ControlCells;
}

/** What permit decisions read: the process's job-stop state, owned by `stop.ts`. */
export interface ThreadGate {
  jobStopped(logicalPid: number): boolean;
}

function laneWord(lane: SharedArrayBuffer | undefined, index: number): Int32Array | undefined {
  if (!lane || lane.byteLength < (index + 1) * 4) return undefined;
  return new Int32Array(lane, index * 4, 1);
}

/** Refuse the start of an image the owner never joined (its root or registration is gone). */
export function refuseStartPermit(parkLane: SharedArrayBuffer | undefined): void {
  const permit = laneWord(parkLane, ParkLaneWord.PERMIT);
  if (!permit) return;
  atomicsStore(permit, 0, PermitState.REVOKED);
  wakeParkWord(laneWord(parkLane, ParkLaneWord.PARK));
}

function liveRow(handle: DirectoryHandle): DirectoryProcess | undefined {
  try {
    return directoryState(handle);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return undefined;
  }
}

/** Whether the row still admits images of `epoch`: unsealed, not exiting, not superseded. */
function epochOpen(row: DirectoryProcess | undefined, epoch: number): boolean {
  if (!row) return false;
  try {
    if (controlLoad(row.imageAdmission, 0) !== epoch) return false;
    return readArbiter(row.signals.arbiter).kind === ArbiterState.RUNNING;
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return false;
  }
}

function writePermit(image: ThreadImage, state: number, phase: ThreadImagePhase): void {
  image.phase = phase;
  if (image.permit) atomicsStore(image.permit, 0, state);
  wakeParkWord(image.park);
}

function acked(ack: ControlCells | undefined, token: number): boolean {
  if (!ack) return false;
  try {
    const value = controlLoad(ack, 0);
    return value === token || value === JOB_STOP_ACK_FUTEX;
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return false;
  }
}

/**
 * The process owner's thread membership: per process row, the images of each incarnation,
 * their start permits, the main image, and tid allocation. Every method runs in an owner turn.
 * A permit is the image's private park-lane word (`park-lane.ts`): only these turns write it,
 * and the Worker runs no guest code unless it reads `GRANTED`.
 */
export class OwnerThreads {
  readonly #processes = new Map<number, ProcessThreadSet>();
  readonly #byKey = new Map<number, ProcessThreadSet>();

  constructor(private readonly gate: ThreadGate) {}

  /**
   * Register the initial image of a process incarnation. It becomes `mainImage` with tid 1,
   * and its permit is decided in this turn. A newer generation starts a new thread set; the
   * predecessor's images stay until their stop witnesses.
   */
  registerMain(registration: ThreadImageRegistration): ThreadImage {
    const set = this.#set(registration.handle, registration.generation);
    const image = this.#add(set, MAIN_THREAD_ID, registration.generation, registration);
    if (registration.generation === set.epoch) set.mainImage = registration.key;
    this.settlePermits(registration.handle.pid);
    return image;
  }

  /**
   * Admit a secondary thread of the current epoch: the image starts `PENDING` and its permit
   * is decided by `settlePermits`. Refuses with `EAGAIN` once the epoch closed or the cap is met.
   */
  admitThread(handle: DirectoryHandle, epoch: number, admission: ThreadAdmission): ThreadImage {
    const set = this.#processes.get(handle.pid);
    if (!set || set.epoch !== epoch || !epochOpen(liveRow(handle), epoch))
      throw new ProcessError(ProcessErrno.AGAIN, "process no longer admits threads");
    if (this.#threadCount(set) >= MAX_PROCESS_THREADS || set.nextTid >= THREAD_ID_LIMIT)
      throw new ProcessError(ProcessErrno.AGAIN, "process thread limit reached");
    const tid = set.nextTid++;
    return this.#add(set, tid, epoch, admission);
  }

  /**
   * Decide every `PENDING` permit of row `pid`. Grants only while the image's epoch is running
   * and unsealed and no job stop is in progress or reported; a stop leaves the permit pending
   * until continue; an exit, exec seal or newer epoch revokes it.
   */
  settlePermits(pid: number): void {
    const set = this.#processes.get(pid);
    if (!set) return;
    const row = liveRow(set.handle);
    const stopped = this.gate.jobStopped(set.logicalPid);
    for (const image of set.images.values()) {
      if (image.phase !== ThreadImagePhase.STARTING) continue;
      if (!epochOpen(row, image.epoch))
        writePermit(image, PermitState.REVOKED, ThreadImagePhase.REVOKED);
      else if (!stopped) writePermit(image, PermitState.GRANTED, ThreadImagePhase.GRANTED);
    }
  }

  /** Decide pending permits of every process of `logicalPid` (after continue or stop cancel). */
  settleLogical(logicalPid: number): void {
    for (const set of Array.from(this.#processes.values()))
      if (set.logicalPid === logicalPid) this.settlePermits(set.handle.pid);
  }

  /**
   * A thread reports that its start section ran. Accepted only from a granted image of the
   * current epoch; a retired image or an older epoch is ignored and never reopens admission.
   */
  ready(key: number, epoch: number): ThreadImage | undefined {
    const set = this.#byKey.get(key);
    const image = set?.images.get(key);
    if (!set || !image || image.epoch !== epoch || set.epoch !== epoch) return undefined;
    return image.phase === ThreadImagePhase.GRANTED ? image : undefined;
  }

  /** The page retired the image: a permit still pending is refused; a granted one stays in the quorum until its stop witness. */
  retire(key: number): void {
    const image = this.image(key);
    if (image?.phase === ThreadImagePhase.STARTING)
      writePermit(image, PermitState.REVOKED, ThreadImagePhase.REVOKED);
  }

  /** The image's physical stop witness: it leaves the stop quorum and the thread set. */
  imageStopped(key: number): void {
    const set = this.#byKey.get(key);
    if (!set) return;
    this.#byKey.delete(key);
    set.images.delete(key);
    if (set.mainImage === key) set.mainImage = undefined;
    if (set.images.size === 0) this.#processes.delete(set.handle.pid);
  }

  /** Every image of `(pid, epoch)` stopped or never launched (an unlaunched member's witness). */
  epochStopped(pid: number, epoch: number): void {
    const set = this.#processes.get(pid);
    if (!set) return;
    for (const image of Array.from(set.images.values()))
      if (image.epoch === epoch) this.imageStopped(image.key);
  }

  /** The image whose front-end owns the process's signal claims. */
  mainImage(pid: number): ThreadImage | undefined {
    const set = this.#processes.get(pid);
    return set?.mainImage === undefined ? undefined : set.images.get(set.mainImage);
  }

  image(key: number): ThreadImage | undefined {
    return this.#byKey.get(key)?.images.get(key);
  }

  /**
   * Job-stop quorum for member `(pid, generation)`: every image of that epoch with a granted
   * permit and no stop witness has acknowledged `token`. Undefined when no image of the epoch
   * is registered yet, so the row's own acknowledgement decides.
   */
  quorumAcked(pid: number, generation: number, token: number): boolean | undefined {
    const set = this.#processes.get(pid);
    if (!set) return undefined;
    let registered = false;
    for (const image of set.images.values()) {
      if (image.epoch !== generation) continue;
      registered = true;
      if (image.phase === ThreadImagePhase.GRANTED && !acked(image.ack, token)) return false;
    }
    return registered ? true : undefined;
  }

  #set(handle: DirectoryHandle, generation: number): ProcessThreadSet {
    const existing = this.#processes.get(handle.pid);
    if (existing && existing.handle.slot === handle.slot && existing.epoch >= generation) {
      return existing;
    }
    const row = liveRow(handle);
    const set: ProcessThreadSet = {
      handle,
      logicalPid: row?.processIdentity.pid ?? handle.pid,
      epoch: generation,
      nextTid: MAIN_THREAD_ID + 1,
      images: existing?.handle.slot === handle.slot ? existing.images : new Map(),
    };
    this.#processes.set(handle.pid, set);
    for (const key of set.images.keys()) this.#byKey.set(key, set);
    return set;
  }

  #add(
    set: ProcessThreadSet,
    tid: number,
    epoch: number,
    source: {
      readonly key: number;
      readonly parkLane?: SharedArrayBuffer;
      readonly ack?: ControlCells;
    },
  ): ThreadImage {
    const key = source.key;
    if (this.#byKey.has(key)) throw new ProcessError(ProcessErrno.INVAL, "image already joined");
    const permit = laneWord(source.parkLane, ParkLaneWord.PERMIT);
    const image: ThreadImage = {
      tid,
      key,
      epoch,
      phase:
        permit && atomicsLoad(permit, 0) === PermitState.REVOKED
          ? ThreadImagePhase.REVOKED
          : ThreadImagePhase.STARTING,
      ...(permit ? { permit } : {}),
      ...(source.parkLane ? { park: laneWord(source.parkLane, ParkLaneWord.PARK) } : {}),
      ...(source.ack ? { ack: source.ack } : {}),
    };
    set.images.set(key, image);
    this.#byKey.set(key, set);
    return image;
  }

  #threadCount(set: ProcessThreadSet): number {
    let count = 0;
    for (const image of set.images.values()) {
      if (image.epoch === set.epoch && image.tid !== MAIN_THREAD_ID) count++;
    }
    return count;
  }
}

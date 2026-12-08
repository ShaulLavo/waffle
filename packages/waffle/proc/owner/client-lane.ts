import type { OwnerSpawnTicket } from "../abi.js";
import { type ControlCells, controlLoad } from "../control.js";
import {
  directoryLogicalMembers,
  directoryMembershipEligible,
  isCollectedProcess,
  type directoryState,
} from "../directory.js";
import {
  atomicsLoad,
  atomicsWait,
  Int32ArrayConstructor,
  WeakMapConstructor,
  weakMapGet,
  weakMapSet,
} from "../intrinsics.ts";
import { ProcessErrno, ProcessError } from "../types.js";
import type { WorkerProcessOwner } from "../worker-client.js";
import { OwnerAttachmentPort, type SpawnAttachment } from "./attachment.js";
import { OwnerRequestLane } from "./lane.js";

/**
 * One request is outstanding per owner lane. Every client over a lane in this realm shares one
 * id sequence and one queue, so concurrent page-root spawns wait their turn instead of failing
 * as busy. A guest image has one client and one blocking caller, so it never queues.
 */
export interface OwnerLaneTurns {
  readonly lane: OwnerRequestLane;
  tail: Promise<unknown>;
}

const ownerLanes = new WeakMapConstructor<SharedArrayBuffer, OwnerLaneTurns>();

export function ownerLaneTurns(owner: WorkerProcessOwner): OwnerLaneTurns {
  const existing = weakMapGet(ownerLanes, owner.lane);
  if (existing) return existing;
  const area = { lane: owner.lane, body: owner.body };
  const created = {
    lane: new OwnerRequestLane(area, owner.doorbell, owner.kick),
    tail: Promise.resolve(),
  };
  weakMapSet(ownerLanes, owner.lane, created);
  return created;
}

export function isOwnerFaulted(fault: SharedArrayBuffer): boolean {
  return atomicsLoad(new Int32ArrayConstructor(fault), 0) !== 0;
}

function checkOwnerImageReady(
  owner: WorkerProcessOwner,
  admission: ControlCells,
  generation: number,
  checkAlive: () => void,
): void {
  if (isOwnerFaulted(owner.fault)) throw new ProcessError(29, "process owner has faulted");
  if (controlLoad(admission) !== generation)
    throw new ProcessError(ProcessErrno.SRCH, "spawning image is no longer current");
  checkAlive();
}

export function publishOwnerSpawnTicket(
  owner: WorkerProcessOwner,
  lane: OwnerRequestLane,
  admission: ControlCells,
  generation: number,
  body: Uint8Array,
  attachment: SpawnAttachment | undefined,
  onSpawned?: () => void,
): OwnerSpawnTicket {
  if (isOwnerFaulted(owner.fault)) throw new ProcessError(29, "process owner has faulted");
  if (controlLoad(admission) !== generation)
    throw new ProcessError(ProcessErrno.SRCH, "spawning image is no longer current");
  lane.checkIdle();
  const attachments = attachment
    ? new OwnerAttachmentPort(owner.attachments, () => lane.announce())
    : undefined;
  const id = lane.publish(
    body,
    attachment ? (next) => attachments!.postAttach(next, attachment) : undefined,
  );
  return {
    poll: () => {
      const result = lane.result(id);
      if (result === undefined) {
        if (isOwnerFaulted(owner.fault)) throw new ProcessError(29, "process owner has faulted");
        if (controlLoad(admission) !== generation)
          throw new ProcessError(ProcessErrno.SRCH, "spawning image is no longer current");
        return undefined;
      }
      if (result < 0) throw new ProcessError(-result, "spawn refused");
      onSpawned?.();
      return result;
    },
    cancel: () => {
      if (!lane.cancel(id)) return false;
      attachments?.postWithdrawn(id);
      return true;
    },
  };
}

function readEligibleMembershipWord(
  entry: ReturnType<typeof directoryState>,
  rootPid: number,
  index: 0 | 1,
): number | undefined {
  if (entry.rootPid !== rootPid || !directoryMembershipEligible(entry)) return undefined;
  try {
    const value = controlLoad(entry.membership, index);
    return value !== 0 ? value : undefined;
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return undefined;
  }
}

/** Sample POSIX pgid (`0`) or sid (`1`) coherently for `pid` (0 selects caller). */
export function sampleDirectoryMembershipWord(
  directory: SharedArrayBuffer,
  self: ReturnType<typeof directoryState>,
  selfLogicalPid: number,
  pid: number,
  index: 0 | 1,
): number | undefined {
  if (pid === 0 || pid === selfLogicalPid) {
    if (!directoryMembershipEligible(self)) return undefined;
    const own = controlLoad(self.membership, index);
    return own !== 0 ? own : undefined;
  }
  const rows = directoryLogicalMembers(directory, pid);
  for (let row = 0; row < rows.length; row++) {
    const found = readEligibleMembershipWord(rows[row]!, self.rootPid, index);
    if (found !== undefined) return found;
  }
  return undefined;
}

function awaitOwnerReplyLoop(
  owner: WorkerProcessOwner,
  lane: OwnerRequestLane,
  admission: ControlCells,
  generation: number,
  wake: Int32Array,
  id: number,
  failureMessage: string,
  checkAlive: () => void,
): Uint8Array {
  for (;;) {
    const sequence = atomicsLoad(wake, 0);
    const result = lane.result(id);
    if (result !== undefined) {
      if (result < 0) throw new ProcessError(-result, failureMessage);
      return lane.reply(id);
    }
    checkOwnerImageReady(owner, admission, generation, checkAlive);
    atomicsWait(wake, 0, sequence);
  }
}

/** Execute one blocking owner-lane frame and return the copied reply payload bytes. */
export function runOwnerReplyBlocking(
  owner: WorkerProcessOwner,
  lane: OwnerRequestLane,
  admission: ControlCells,
  generation: number,
  wake: Int32Array,
  body: Uint8Array,
  failureMessage: string,
  checkAlive: () => void,
): Uint8Array {
  checkOwnerImageReady(owner, admission, generation, checkAlive);
  lane.checkIdle();
  const id = lane.publish(body);
  try {
    return awaitOwnerReplyLoop(
      owner,
      lane,
      admission,
      generation,
      wake,
      id,
      failureMessage,
      checkAlive,
    );
  } catch (error) {
    lane.cancel(id);
    throw error;
  }
}

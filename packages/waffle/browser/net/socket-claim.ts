// Pinning the descriptor slot a lane request names, so the socket stays the one the guest
// addressed for the whole operation.
import { EACCES, EBADF, ENOTSOCK } from "../../core/control/errno.js";
import { SLOT_CLOSED } from "../../core/slot-closed.js";
import {
  SlotKind,
  pinSharedSlot,
  readSharedSlotStatus,
  unpinSharedSlot,
  type SharedSlotSnapshot,
} from "../../vfs/kernel/slot-table.js";
import type { KernelSocketEndpoint } from "./endpoints.js";
import { NET_WORD_DESC_ID, NET_WORD_FD, NET_WORD_INCARNATION } from "./socket-lane-layout.js";

export interface ClaimedSocket {
  readonly endpoint: KernelSocketEndpoint;
  readonly snapshot: SharedSlotSnapshot;
  release(): void;
}

/** The lane fields a claim reads: the request words, the descriptor table and its pin slot. */
export interface ClaimLane {
  readonly words: Int32Array;
  readonly slotTable: Int32Array;
  readonly pinIndex: number;
}

/**
 * Pin the request's descriptor slot with `requiredAccess` and resolve its endpoint. Fails with
 * the errno a stale, closed, foreign or under-privileged descriptor gets.
 */
export function claimLaneSocket(
  lane: ClaimLane,
  pinWords: Int32Array,
  requiredAccess: number,
  endpointOf: (id: number) => KernelSocketEndpoint | undefined,
): ClaimedSocket | { readonly error: number } {
  const kernelFd = Atomics.load(lane.words, NET_WORD_FD);
  const expectedDescId = Atomics.load(lane.words, NET_WORD_DESC_ID);
  const expectedIncarnation = Atomics.load(lane.words, NET_WORD_INCARNATION) >>> 0;
  if (expectedDescId === 0 || expectedIncarnation === 0) return { error: EBADF };
  const snap = pinSharedSlot(
    lane.slotTable,
    kernelFd,
    pinWords,
    lane.pinIndex,
    SlotKind.SOCKET,
    requiredAccess,
    undefined,
    expectedIncarnation,
  );
  if (!snap) {
    const status = { descId: expectedDescId, incarnation: expectedIncarnation, requiredAccess };
    return { error: diagnosePinFailure(lane.slotTable, kernelFd, status) };
  }
  const endpoint = endpointOf(snap.endpointId);
  const stale = snap.descId !== expectedDescId || snap.slotIncarnation !== expectedIncarnation;
  if (stale || !endpoint || endpoint.fdsClosed || endpoint.destroyed) {
    unpinSharedSlot(pinWords, lane.pinIndex);
    return { error: EBADF };
  }
  let released = false;
  return {
    endpoint,
    snapshot: snap,
    release: () => {
      if (released) return;
      released = true;
      unpinSharedSlot(pinWords, lane.pinIndex);
    },
  };
}

interface ExpectedSlot {
  readonly descId: number;
  readonly incarnation: number;
  readonly requiredAccess: number;
}

function diagnosePinFailure(slotTable: Int32Array, kernelFd: number, expected: ExpectedSlot) {
  const status = readSharedSlotStatus(slotTable, kernelFd);
  if (!status || status === SLOT_CLOSED) return EBADF;
  if (status.slotIncarnation !== expected.incarnation) return EBADF;
  if (status.descId !== expected.descId) return EBADF;
  if (status.kind !== SlotKind.SOCKET) return ENOTSOCK;
  const access = expected.requiredAccess;
  if ((status.access & access) !== access) return EACCES;
  return EBADF;
}

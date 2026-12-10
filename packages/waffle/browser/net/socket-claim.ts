// Pinning the descriptor slot a lane request names, so the socket stays the one the guest
// addressed for the whole operation.
import { EACCES, EBADF, ENOTSOCK } from "../../core/control/errno.js";
import { SLOT_CLOSED } from "../../core/slot-closed.js";
import {
  SlotKind,
  pinSharedSlot,
  readSharedSlotGeneration,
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

/** A claim that settled: the pinned socket, or the errno the request fails with. */
export type ClaimResult = ClaimedSocket | { readonly error: number };

/**
 * A claim that met its slot mid-publish (another thread changing the descriptor's flags, say).
 * No stable read contradicted the request, so the claim is retried once the publish lands.
 */
export const CLAIM_CONTENDED = "contended";
/** A contended claim whose request the guest cancelled before the slot settled. */
export const CLAIM_CANCELLED = "cancelled";

export type ClaimAttempt = ClaimResult | typeof CLAIM_CONTENDED;

/** How a contended claim is retried: from timers, backing off to `maxDelayMs`, `attempts` times. */
const ClaimRetry = { attempts: 64, maxDelayMs: 16 } as const;

/** The lane fields a claim reads: the request words, the descriptor table and its pin slot. */
export interface ClaimLane {
  readonly words: Int32Array;
  readonly slotTable: Int32Array;
  readonly pinIndex: number;
}

/**
 * Pin the request's descriptor slot with `requiredAccess` and resolve its endpoint. Fails with
 * the errno a stale, closed, foreign or under-privileged descriptor gets, and returns
 * `CLAIM_CONTENDED` when only a publish in flight kept the pin from settling.
 */
export function claimLaneSocket(
  lane: ClaimLane,
  pinWords: Int32Array,
  requiredAccess: number,
  endpointOf: (id: number) => KernelSocketEndpoint | undefined,
): ClaimAttempt {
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
    const failure = diagnosePinFailure(lane.slotTable, kernelFd, status);
    return failure === CLAIM_CONTENDED ? failure : { error: failure };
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

/**
 * Retry a contended claim from timers until it settles. The router serves every lane on the page,
 * so it never waits on a slot synchronously. A slot that stays mid-publish for the whole retry
 * budget is refused with `EBADF`, as a slot that cannot be read is refused today.
 */
export async function settleContendedClaim(
  attempt: () => ClaimAttempt,
  cancelled: () => boolean,
): Promise<ClaimResult | typeof CLAIM_CANCELLED> {
  for (let retry = 0; retry < ClaimRetry.attempts; retry++) {
    await new Promise((resolve) => setTimeout(resolve, claimRetryDelay(retry)));
    if (cancelled()) return CLAIM_CANCELLED;
    const result = attempt();
    if (result !== CLAIM_CONTENDED) return result;
  }
  return { error: EBADF };
}

/** The next task first, then 1, 2, 4… ms up to `ClaimRetry.maxDelayMs`. */
function claimRetryDelay(retry: number): number {
  if (retry === 0) return 0;
  return Math.min(2 ** (retry - 1), ClaimRetry.maxDelayMs);
}

interface ExpectedSlot {
  readonly descId: number;
  readonly incarnation: number;
  readonly requiredAccess: number;
}

/**
 * Why a pin failed. A stable read that contradicts the request gives its errno. A slot in the
 * table that no read could settle, or one whose stable read agrees with the request, only lost a
 * race with a publish, so the claim is contended.
 */
function diagnosePinFailure(
  slotTable: Int32Array,
  kernelFd: number,
  expected: ExpectedSlot,
): number | typeof CLAIM_CONTENDED {
  const status = readSharedSlotStatus(slotTable, kernelFd);
  if (status === undefined) {
    return readSharedSlotGeneration(slotTable, kernelFd) === undefined ? EBADF : CLAIM_CONTENDED;
  }
  if (status === SLOT_CLOSED) return EBADF;
  if (status.slotIncarnation !== expected.incarnation) return EBADF;
  if (status.descId !== expected.descId) return EBADF;
  if (status.kind !== SlotKind.SOCKET) return ENOTSOCK;
  const access = expected.requiredAccess;
  if ((status.access & access) !== access) return EACCES;
  return CLAIM_CONTENDED;
}

// Socket readiness for `poll_oneoff`: the readiness mask a lane op replies with, the endpoint
// watches that wake a parked poll, and the guest's external poll wake word.
import { SlotAccess } from "../../vfs/kernel/slot-table.js";
import {
  NET_POLL_ERROR,
  NET_POLL_HANGUP,
  NET_POLL_READABLE,
  NET_POLL_WRITABLE,
  wakeSocketWord,
} from "./socket-lane-layout.js";
import { withClaim, type AttachedLane, type SocketOpServices } from "./socket-router-lane.js";
import { doneReply, type ReplySpec } from "./socket-router-helpers.js";

const WAKE_WORD_BYTES = Int32Array.BYTES_PER_ELEMENT;

/** Reply with the socket's readiness mask, and with `watch` keep waking the lane on changes. */
export function opPollReadiness(
  services: SocketOpServices,
  lane: AttachedLane,
  watch: boolean,
): Promise<ReplySpec> {
  return withClaim(services, lane, SlotAccess.POLL, (claimed) => {
    const ep = claimed.endpoint;
    if (watch && !lane.pollWatches.has(ep.id)) {
      const unsub = ep.onStateChange(() => {
        wakeSocketWord(lane.pollNotify);
        wakeSocketWord(lane.park);
        if (lane.externalPollWake) wakeSocketWord(lane.externalPollWake);
      });
      lane.pollWatches.set(ep.id, unsub);
    }
    const r = ep.readiness();
    let mask = 0;
    if (r.readable) mask |= NET_POLL_READABLE;
    if (r.writable) mask |= NET_POLL_WRITABLE;
    if (r.hangup) mask |= NET_POLL_HANGUP;
    if (r.error) mask |= NET_POLL_ERROR;
    return doneReply(0, mask, ep.peekSoError());
  });
}

export function clearPollWatches(lane: AttachedLane): void {
  for (const unsub of lane.pollWatches.values()) unsub();
  lane.pollWatches.clear();
}

/** Adopt the guest's external poll wake word when it names an aligned word inside `wake`. */
export function setExternalPollWake(lane: AttachedLane, wake: unknown, byteOffset: number): void {
  if (!(wake instanceof SharedArrayBuffer)) return;
  if (!Number.isInteger(byteOffset) || byteOffset < 0) return;
  if (byteOffset % WAKE_WORD_BYTES !== 0) return;
  if (byteOffset + WAKE_WORD_BYTES > wake.byteLength) return;
  lane.externalPollWake = new Int32Array(wake, byteOffset, 1);
}

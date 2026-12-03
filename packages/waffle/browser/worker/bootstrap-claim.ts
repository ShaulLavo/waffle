import { allocateSharedControl } from "../../memory/control.js";
import {
  Int32ArrayConstructor,
  atomicsCompareExchange,
  isSharedArrayBuffer,
  sharedArrayBufferByteLength,
} from "../../proc/intrinsics.js";

const UNCLAIMED = 0;
const CLAIMED = 1;
const RETIRED = 2;

/**
 * One never-reused word per Worker image that decides, by a single compare-and-swap, whether
 * that Worker handles its bootstrap or the broker retires it first. A Worker claims the word
 * as it starts handling its bootstrap, before it reports, enters the guest or any section, so
 * a claimed Worker already holds the bootstrap's ports. A Worker the broker retired never
 * enters, so terminating it abandons nothing. See "Terminated Worker stays alive after a
 * received port's peer closes" in plans/browser-workarounds.md.
 */
export function allocateBootstrapClaim(): Int32Array<SharedArrayBuffer> {
  return new Int32Array(allocateSharedControl(4));
}

/** Broker side: true when the Worker had not claimed its bootstrap and now never will. */
export function retireBootstrap(claim: Int32Array<SharedArrayBuffer>): boolean {
  return Atomics.compareExchange(claim, 0, UNCLAIMED, RETIRED) !== CLAIMED;
}

/** Worker side: false when the broker retired this Worker; it must then not start. */
export function claimBootstrap(buffer: SharedArrayBuffer | undefined): boolean {
  if (buffer === undefined) return true;
  if (!isSharedArrayBuffer(buffer) || sharedArrayBufferByteLength(buffer) !== 4)
    throw new TypeError("bootstrap claim requires one shared 32-bit word");
  const claim = new Int32ArrayConstructor(buffer);
  return atomicsCompareExchange(claim, 0, UNCLAIMED, CLAIMED) !== RETIRED;
}

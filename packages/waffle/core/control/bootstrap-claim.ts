import {
  Int32ArrayConstructor,
  atomicsAnd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  typedArrayLength,
} from "../../proc/intrinsics/core.ts";
import { ProcessErrno, ProcessError } from "./errors.ts";

const CLAIMED = 1;
const RETIRED = 2;
const RESERVING_PIPE = 4;
/** The lane claimed a reply's releases (`ReplyFlagBit.RELEASE_HERE`) and has not yet run them. */
const RELEASING = 8;
/** A section the broker's stop waits out before it terminates the Worker. */
const IN_SECTION = RESERVING_PIPE | RELEASING;
const OWNER_SHIFT = 4;
const MAX_OWNER = 0xffffffff >>> OWNER_SHIFT;
let nextOwner = 0;

/**
 * One never-reused 4-byte shared word per Worker image, allocated by the broker, decides by a
 * single compare-and-swap whether that Worker uses its bootstrap or the broker retires it
 * first. The broker's bootstrap builder (browser/process-broker/bootstrap-claims) puts the word
 * on every runtime-owned capability record the bootstrap publishes, and every reader of those
 * claims it before it yields any authority: process state (`directoryState`), the pipe
 * registry, pipe and pty endpoints, inherited bindings, the filesystem client and its sections,
 * and the outcome that commits entry. A Worker that claimed already holds its ports and may be
 * inside a section, so it keeps the fenced stop. A retired Worker can claim nothing, so it
 * holds no section, and terminating it abandons nothing. The same word marks the two sections a
 * stop waits out before it ends a claimed Worker: a pipe slot reservation, and the run of ring and
 * terminal releases its lane claimed from a reply. See "Terminated Worker stays alive
 * after a received port's peer closes" in plans/browser-workarounds.md.
 */
export interface BootstrapClaimed {
  readonly bootstrapClaim?: SharedArrayBuffer;
}

/** Page side. An image tag distinguishes even two exec generations of the same PID. */
export function initializeBootstrapClaim(claim: Int32Array<SharedArrayBuffer>): void {
  if (nextOwner === MAX_OWNER) throw new RangeError("Worker image reservation tags exhausted");
  atomicsStore(claim, 0, ++nextOwner << OWNER_SHIFT);
}

export function pipeReservationOwner(claim: Int32Array | undefined): number {
  return claim ? atomicsLoad(claim, 0) >>> OWNER_SHIFT : 0;
}

/** Broker side: true when the Worker had not claimed its bootstrap and now never will. */
export function retireBootstrap(claim: Int32Array<SharedArrayBuffer>): boolean {
  for (;;) {
    const state = atomicsLoad(claim, 0);
    if (state & CLAIMED) return false;
    if (atomicsCompareExchange(claim, 0, state, state | RETIRED) === state) return true;
  }
}

/**
 * Worker side: false when the broker retired this Worker's image; it must then use nothing from
 * the bootstrap. A capability without a claim word belongs to no retirable image.
 */
export function claimBootstrap(holder: BootstrapClaimed | undefined): boolean {
  const buffer = holder?.bootstrapClaim;
  if (buffer === undefined) return true;
  const claim = new Int32ArrayConstructor(buffer);
  if (typedArrayLength(claim) !== 1)
    throw new TypeError("bootstrap claim requires one shared 32-bit word");
  for (;;) {
    const state = atomicsLoad(claim, 0);
    if (state & CLAIMED) return true;
    if (state & RETIRED) return false;
    if (atomicsCompareExchange(claim, 0, state, state | CLAIMED) === state) return true;
  }
}

/** Worker side: claims `holder`'s image, or throws SRCH when the broker retired it. */
export function requireBootstrapClaim(holder: BootstrapClaimed | undefined): void {
  if (!claimBootstrap(holder))
    throw new ProcessError(ProcessErrno.SRCH, "process image was retired before it started");
}

/** Slot reservation runs synchronously on one Worker and invokes no guest callbacks. */
export function enterPipeReservation(claim: Int32Array | undefined): void {
  if (!claim) return;
  for (;;) {
    const state = atomicsLoad(claim, 0);
    if (state & RETIRED) throw new ProcessError(ProcessErrno.SRCH, "process image is stopping");
    if (state & RESERVING_PIPE) throw new Error("pipe slot reservation is already active");
    if (atomicsCompareExchange(claim, 0, state, state | RESERVING_PIPE) === state) return;
  }
}

/**
 * Page side. Close admission to both sections, and return the value to wait on while the Worker
 * is inside one (`stopSectionsLeft` tells when it has left them).
 */
export function closeStopAdmission(claim: Int32Array<SharedArrayBuffer>): number | undefined {
  const state = Atomics.or(claim, 0, RETIRED);
  if (state & IN_SECTION) return state | RETIRED;
}

/** Page side: whether `state`, read after `closeStopAdmission`, is outside both sections. */
export function stopSectionsLeft(state: number): boolean {
  return (state & IN_SECTION) === 0;
}

/**
 * Lane side, before it claims a reply's releases: false once the broker is stopping the image,
 * which leaves the releases to the kernel; otherwise the image is in its release section until
 * `leaveClaimedReleases`. A lane without a claim word belongs to no retirable image.
 */
export function enterClaimedReleases(claim: Int32Array | undefined): boolean {
  if (!claim) return true;
  for (;;) {
    const state = atomicsLoad(claim, 0);
    if (state & RETIRED) return false;
    if (atomicsCompareExchange(claim, 0, state, state | RELEASING) === state) return true;
  }
}

/** Lane side: the claimed releases ran, or the claim lost to the kernel's. */
export function leaveClaimedReleases(claim: Int32Array | undefined): void {
  if (!claim) return;
  const previous = atomicsAnd(claim, 0, ~RELEASING);
  if (previous & RETIRED) atomicsNotify(claim, 0);
}

/** Page side: whether the Worker was ended between claiming a reply's releases and running them. */
export function releasesClaimed(claim: Int32Array): boolean {
  return (atomicsLoad(claim, 0) & RELEASING) !== 0;
}

/** Clear only the reservation bit. A late Worker release can race the broker's clear. */
export function clearPipeReservation(claim: Int32Array | undefined): boolean {
  if (!claim) return false;
  const previous = atomicsAnd(claim, 0, ~RESERVING_PIPE);
  if (!(previous & RESERVING_PIPE)) return false;
  if (previous & RETIRED) atomicsNotify(claim, 0);
  return true;
}

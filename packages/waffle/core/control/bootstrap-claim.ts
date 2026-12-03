import {
  Int32ArrayConstructor,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  typedArrayLength,
} from "../../proc/intrinsics/core.ts";
import { ProcessErrno, ProcessError } from "./errors.ts";

const UNCLAIMED = 0;
const CLAIMED = 1;
const RETIRED = 2;
// The low bits keep the bootstrap flags while the upper bits count pipe reservations.
const RESERVATION = 4;

/**
 * One never-reused 4-byte shared word per Worker image, allocated by the broker, decides by a
 * single compare-and-swap whether that Worker uses its bootstrap or the broker retires it
 * first. The broker's bootstrap builder (browser/process-broker/bootstrap-claims) puts the word
 * on every runtime-owned capability record the bootstrap publishes, and every reader of those
 * claims it before it yields any authority: process state (`directoryState`), the pipe
 * registry, pipe and pty endpoints, inherited bindings, the filesystem client and its sections,
 * and the outcome that commits entry. A Worker that claimed already holds its ports and may be
 * inside a section, so it keeps the fenced stop. A retired Worker can claim nothing, so it
 * holds no section, and terminating it abandons nothing. See "Terminated Worker stays alive
 * after a received port's peer closes" in plans/browser-workarounds.md.
 */
export interface BootstrapClaimed {
  readonly bootstrapClaim?: SharedArrayBuffer;
}

/** Broker side: true when the Worker had not claimed its bootstrap and now never will. */
export function retireBootstrap(claim: Int32Array<SharedArrayBuffer>): boolean {
  return (atomicsCompareExchange(claim, 0, UNCLAIMED, RETIRED) & CLAIMED) === 0;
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
  if (atomicsLoad(claim, 0) & CLAIMED) return true;
  return atomicsCompareExchange(claim, 0, UNCLAIMED, CLAIMED) !== RETIRED;
}

/** Worker side: claims `holder`'s image, or throws SRCH when the broker retired it. */
export function requireBootstrapClaim(holder: BootstrapClaimed | undefined): void {
  if (!claimBootstrap(holder))
    throw new ProcessError(ProcessErrno.SRCH, "process image was retired before it started");
}

/** Reserve a synchronous pipe slot operation before it can acquire shared state. */
export function enterPipeReservation(claim: Int32Array | undefined): void {
  if (!claim) return;
  for (;;) {
    const state = atomicsLoad(claim, 0);
    if (state & RETIRED) throw new ProcessError(ProcessErrno.SRCH, "process image is stopping");
    if (atomicsCompareExchange(claim, 0, state, state + RESERVATION) === state) return;
  }
}

export function leavePipeReservation(claim: Int32Array | undefined): void {
  if (claim && atomicsAdd(claim, 0, -RESERVATION) === (CLAIMED | RETIRED | RESERVATION))
    atomicsNotify(claim, 0);
}

type WaitForChange = (
  claim: Int32Array<SharedArrayBuffer>,
  index: number,
  observed: number,
) => { value: string | Promise<string> };

/** Broker side: retire admission without clearing the claim that protects port teardown. */
export function joinPipeReservations(
  claim: Int32Array<SharedArrayBuffer>,
  wait: WaitForChange,
): void | Promise<void> {
  if (Atomics.or(claim, 0, RETIRED) >= RESERVATION) return waitForPipeReservations(claim, wait);
}

async function waitForPipeReservations(
  claim: Int32Array<SharedArrayBuffer>,
  wait: WaitForChange,
): Promise<void> {
  for (;;) {
    const observed = atomicsLoad(claim, 0);
    if (observed < RESERVATION) return;
    await wait(claim, 0, observed).value;
  }
}

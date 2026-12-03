import {
  Int32ArrayConstructor,
  atomicsCompareExchange,
  atomicsLoad,
  typedArrayLength,
} from "../../proc/intrinsics/core.ts";
import { ProcessErrno, ProcessError } from "./errors.ts";

const UNCLAIMED = 0;
const CLAIMED = 1;
const RETIRED = 2;

/**
 * One never-reused 4-byte shared word per Worker image, allocated by the broker, decides by a
 * single compare-and-swap whether that Worker uses its bootstrap or the broker retires it
 * first. `stampBootstrapClaim` puts the word on every identity, handle and token the bootstrap
 * publishes, however nested, and every reader of those claims it before it yields any
 * authority: process state (`directoryState`), the pipe registry, pipe and pty endpoints,
 * inherited bindings, the filesystem client and its sections, and the outcome that commits
 * entry. A Worker that claimed already holds its ports and may be inside a section, so it
 * keeps the fenced stop. A retired Worker can claim nothing, so it holds no
 * section, and terminating it abandons nothing. See "Terminated Worker stays alive after a
 * received port's peer closes" in plans/browser-workarounds.md.
 */
export interface BootstrapClaimed {
  readonly bootstrapClaim?: SharedArrayBuffer;
}

/**
 * Broker side: copies `value` with the image's claim on every plain object in it that holds
 * shared memory directly. Each identity, handle or token sharing a counter the stop fence joins
 * holds its shared memory that way, so none can reach the Worker unclaimed. Other values,
 * ports and typed arrays among them, pass through unchanged.
 */
export function stampBootstrapClaim<T>(value: T, claim: SharedArrayBuffer): T {
  if (Array.isArray(value)) return value.map((item) => stampBootstrapClaim(item, claim)) as T;
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype)
    return value;
  const copy: Record<string, unknown> = {};
  let shared = false;
  for (const [key, field] of Object.entries(value)) {
    shared ||= field instanceof SharedArrayBuffer;
    copy[key] = stampBootstrapClaim(field, claim);
  }
  if (shared) copy.bootstrapClaim = claim;
  return copy as T;
}

/** Broker side: true when the Worker had not claimed its bootstrap and now never will. */
export function retireBootstrap(claim: Int32Array<SharedArrayBuffer>): boolean {
  return Atomics.compareExchange(claim, 0, UNCLAIMED, RETIRED) !== CLAIMED;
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
  if (atomicsLoad(claim, 0) === CLAIMED) return true;
  return atomicsCompareExchange(claim, 0, UNCLAIMED, CLAIMED) !== RETIRED;
}

/** Worker side: claims `holder`'s image, or throws SRCH when the broker retired it. */
export function requireBootstrapClaim(holder: BootstrapClaimed | undefined): void {
  if (!claimBootstrap(holder))
    throw new ProcessError(ProcessErrno.SRCH, "process image was retired before it started");
}

import { directoryState, type DirectoryHandle } from "../directory.js"
import { CATCHABLE_SIGNALS_MASK, SignalMaskHow, signalMask } from "../signals.js"
import { ProcessErrno, ProcessError } from "../types.js"
import { checkImageCaller } from "./signals.ts"
import type { OwnerImage } from "./spawn.ts"

/** An image as `creatorSignalMask` reads it. */
export interface SignalMaskCreator {
  readonly key: number
  /** The epoch's main image key: a main image is its own holder. */
  readonly holder: number
  readonly handle: DirectoryHandle
  readonly signalMask?: bigint
}

/**
 * The mask a thread created by `creator` starts with: a shared secondary's own mask, or the
 * process mask when a process row's main image creates it. Own-memory members, and every thread
 * they create, have no mask of their own, so their threads get none.
 */
export function creatorSignalMask(creator: SignalMaskCreator): bigint | undefined {
  if (creator.signalMask !== undefined) return creator.signalMask
  if (creator.key !== creator.holder) return undefined
  const row = directoryState(creator.handle)
  return row.processKind === "thread" ? undefined : signalMask(row.signals.signalState)
}

/** True for a shared secondary of a process row, the only image with a mask of its own. */
export function hasOwnSignalMask(image: OwnerImage): image is OwnerImage & { signalMask: bigint } {
  return image.signalMask !== undefined
}

/** `previous` changed as sigprocmask's `how` asks. SIGKILL, SIGSTOP and unknown bits never stay. */
function changedMask(previous: bigint, how: number, set: bigint): bigint {
  if (how === SignalMaskHow.BLOCK) return (previous | set) & CATCHABLE_SIGNALS_MASK
  if (how === SignalMaskHow.UNBLOCK) return previous & ~set
  if (how === SignalMaskHow.SETMASK) return set & CATCHABLE_SIGNALS_MASK
  throw new ProcessError(ProcessErrno.INVAL, "invalid signal mask operation")
}

/**
 * Guest `SIGNAL_MASK` from a shared secondary: reads or changes only the thread's own mask and
 * returns the previous one. It checks that the image is current and its process alive, but
 * sweeps no closing job and claims nothing, because the process mask alone decides delivery.
 */
export function serveThreadSignalMask(
  image: OwnerImage & { signalMask: bigint },
  how: number,
  set: bigint | undefined,
): bigint {
  checkImageCaller(image)
  const previous = image.signalMask
  if (set !== undefined) image.signalMask = changedMask(previous, how, set)
  return previous
}

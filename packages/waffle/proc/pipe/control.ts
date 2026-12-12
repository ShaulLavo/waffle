import { EAGAIN, EBADF, EINTR, EINVAL, ENFILE, EPIPE } from "../../core/control/errno.ts"
import {
  Int32ArrayConstructor,
  SharedArrayBufferConstructor,
  atomicsAdd,
  atomicsNotify,
  atomicsWaitAsync,
  objectFreeze,
} from "../intrinsics.ts"

export const PipeErrno = objectFreeze({
  AGAIN: EAGAIN,
  BADF: EBADF,
  INTR: EINTR,
  INVAL: EINVAL,
  NFILE: ENFILE,
  PIPE: EPIPE,
})

/** Word indexes of a pipe's control array (`PipeState.control`). */
export const PipeControl = objectFreeze({
  RELAY: 0,
  SUPERVISOR: 2,
  DISPOSED: 3,
  STAGED: 4,
  GENERATION: 5,
})
/** Which owner can release this particular reference, shared by every imported proxy. */
export const PipeLifetime = objectFreeze({ OPEN: 0, CLOSED: 1, KERNEL: 2 } as const)
/** Values of the pipe control flags. */
export const PipeFlag = objectFreeze({ CLEAR: 0, SET: 1 })
/** Admission generation that no endpoint can enter any more. */
export const PIPE_CLOSED_GENERATION = -1
/** Values of a ring's reference-count word (`Ring.refs`). */
export const RingRefs = objectFreeze({ NONE: 0, FIRST: 1, FROZEN: -1 })
/** A ring's owner word while no process holds the slot. */
export const RING_UNOWNED = 0
/** A reader's demand word while it wants no bytes, and the relay's staged-byte word when empty. */
export const NO_DEMAND = 0
export const NO_STAGED = 0
/** Bytes of one endpoint cell: its int32 lifetime word, or its descriptor flags word. */
export const ENDPOINT_CELL_BYTES = 4

let defaultWake: Int32Array | undefined
export function defaultPipeWake(): Int32Array {
  return (defaultWake ??= new Int32ArrayConstructor(
    new SharedArrayBufferConstructor(Int32ArrayConstructor.BYTES_PER_ELEMENT),
  ))
}
export function waitChanged(word: Int32Array, observed: number): Promise<unknown> {
  const result = atomicsWaitAsync(word, 0, observed)
  return Promise.resolve(result.value)
}
export function notify(word: Int32Array): void {
  atomicsAdd(word, 0, 1)
  atomicsNotify(word, 0)
}
export function validLimit(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= 65536
}

export function allocatePipeBuffer(length: number, maxByteLength?: number): SharedArrayBuffer {
  if (maxByteLength === undefined) return new SharedArrayBufferConstructor(length)
  // The configured TypeScript library predates growable shared buffers.
  const SharedBuffer = SharedArrayBufferConstructor as unknown as {
    new (length: number, options: { __proto__: null; maxByteLength: number }): SharedArrayBuffer
  }
  return new SharedBuffer(length, { __proto__: null, maxByteLength })
}

import { EAGAIN, EBADF, EINTR, EINVAL, ENFILE, EPIPE } from "../../core/control/errno.ts";
import {
  Int32ArrayConstructor,
  SharedArrayBufferConstructor,
  atomicsAdd,
  atomicsNotify,
  atomicsWaitAsync,
  objectFreeze,
} from "../intrinsics.ts";

/** The end of a pipe an endpoint holds: the reading end or the writing end. */
export const PipeMode = objectFreeze({ READ: "read", WRITE: "write" } as const);
export type PipeMode = (typeof PipeMode)[keyof typeof PipeMode];

export const PipeErrno = objectFreeze({
  AGAIN: EAGAIN,
  BADF: EBADF,
  INTR: EINTR,
  INVAL: EINVAL,
  NFILE: ENFILE,
  PIPE: EPIPE,
});

/** Word indexes of a pipe's control array (`PipeState.control`). */
export const PipeControl = objectFreeze({
  RELAY: 0,
  SUPERVISOR: 2,
  DISPOSED: 3,
  STAGED: 4,
  GENERATION: 5,
});
/** Values of the flag words: the control flags and an endpoint's lifetime cell. */
export const PipeFlag = objectFreeze({ CLEAR: 0, SET: 1 });
/** Admission generation that no endpoint can enter any more. */
export const PIPE_CLOSED_GENERATION = -1;
/** Values of a ring's reference-count word (`Ring.refs`). */
export const RingRefs = objectFreeze({ NONE: 0, FIRST: 1, FROZEN: -1 });
/** A ring's owner word while no process holds the slot. */
export const RING_UNOWNED = 0;
/** A reader's demand word while it wants no bytes, and the relay's staged-byte word when empty. */
export const NO_DEMAND = 0;
export const NO_STAGED = 0;

let defaultWake: Int32Array | undefined;
export function defaultPipeWake(): Int32Array {
  return (defaultWake ??= new Int32ArrayConstructor(new SharedArrayBufferConstructor(4)));
}
export function waitChanged(word: Int32Array, observed: number): Promise<unknown> {
  const result = atomicsWaitAsync(word, 0, observed);
  return Promise.resolve(result.value);
}
export function notify(word: Int32Array): void {
  atomicsAdd(word, 0, 1);
  atomicsNotify(word, 0);
}
export function validLimit(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= 65536;
}

export function allocatePipeBuffer(length: number, maxByteLength?: number): SharedArrayBuffer {
  if (maxByteLength === undefined) return new SharedArrayBufferConstructor(length);
  // The configured TypeScript library predates growable shared buffers.
  const SharedBuffer = SharedArrayBufferConstructor as unknown as {
    new (length: number, options: { __proto__: null; maxByteLength: number }): SharedArrayBuffer;
  };
  return new SharedBuffer(length, { __proto__: null, maxByteLength });
}

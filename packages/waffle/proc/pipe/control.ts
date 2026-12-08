import { EAGAIN, EBADF, EINTR, EINVAL, ENFILE, EPIPE } from "../../core/control/errno.ts";
import {
  Int32ArrayConstructor,
  SharedArrayBufferConstructor,
  atomicsAdd,
  atomicsNotify,
  atomicsWaitAsync,
  objectFreeze,
} from "../intrinsics.ts";

export const PipeErrno = objectFreeze({
  AGAIN: EAGAIN,
  BADF: EBADF,
  INTR: EINTR,
  INVAL: EINVAL,
  NFILE: ENFILE,
  PIPE: EPIPE,
});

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

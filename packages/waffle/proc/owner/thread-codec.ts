import {
  DataViewConstructor,
  dataViewGetUint32,
  dataViewSetUint32,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteOffset,
  Uint8ArrayConstructor,
} from "../intrinsics.ts";
import { ProcessErrno, ProcessError } from "../types.js";

const REQUEST_VERSION = 1;
const THREAD_SPAWN_BYTES = 6;
const START_ARG_OFFSET = 2;

export const ThreadOwnerRequestKind = objectFreeze({
  THREAD_SPAWN: 33,
} as const);

export type DecodedThreadOwnerRequest = {
  readonly kind: typeof ThreadOwnerRequestKind.THREAD_SPAWN;
  /** The guest's `wasi_thread_start` argument, passed through unread. */
  readonly startArg: number;
};

const malformed = () => new ProcessError(ProcessErrno.INVAL, "malformed thread owner frame");

/** `thread-spawn` from a threaded image: reserve a thread id and launch an image for it. */
export function encodeOwnerThreadSpawn(startArg: number): Uint8Array {
  const bytes = new Uint8ArrayConstructor(THREAD_SPAWN_BYTES);
  const view = new DataViewConstructor(typedArrayBuffer(bytes), 0, THREAD_SPAWN_BYTES);
  bytes[0] = REQUEST_VERSION;
  bytes[1] = ThreadOwnerRequestKind.THREAD_SPAWN;
  dataViewSetUint32(view, START_ARG_OFFSET, startArg >>> 0, true);
  return bytes;
}

export function isThreadOwnerRequestKind(kind: number): boolean {
  return kind === ThreadOwnerRequestKind.THREAD_SPAWN;
}

/** Decode a frame whose version byte the caller checked and whose kind is a thread kind. */
export function decodeThreadOwnerRequestFrame(
  bytes: Uint8Array,
  frameLength: number,
): DecodedThreadOwnerRequest {
  if (frameLength !== THREAD_SPAWN_BYTES) throw malformed();
  const view = new DataViewConstructor(
    typedArrayBuffer(bytes),
    typedArrayByteOffset(bytes),
    frameLength,
  );
  return {
    kind: ThreadOwnerRequestKind.THREAD_SPAWN,
    startArg: dataViewGetUint32(view, START_ARG_OFFSET, true),
  };
}

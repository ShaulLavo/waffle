import {
  DataViewConstructor,
  dataViewGetUint32,
  dataViewSetUint32,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteOffset,
  Uint8ArrayConstructor,
} from "../intrinsics.ts"
import { ProcessErrno, ProcessError } from "../types.js"

const REQUEST_VERSION = 1
/** Every thread frame is the version, the kind and one u32 scalar. */
const SCALAR_FRAME_BYTES = 6
const SCALAR_OFFSET = 2

export const ThreadOwnerRequestKind = objectFreeze({
  THREAD_SPAWN: 33,
  THREAD_ID_OF: 36,
} as const)

export type DecodedThreadOwnerRequest =
  | {
      readonly kind: typeof ThreadOwnerRequestKind.THREAD_SPAWN
      /** The guest's `wasi_thread_start` argument, passed through unread. */
      readonly startArg: number
    }
  | {
      readonly kind: typeof ThreadOwnerRequestKind.THREAD_ID_OF
      /** The guest's local thread selector as an unsigned word. The owner range-checks it. */
      readonly selector: number
    }

type ThreadOwnerRequestKind = (typeof ThreadOwnerRequestKind)[keyof typeof ThreadOwnerRequestKind]

const malformed = () => new ProcessError(ProcessErrno.INVAL, "malformed thread owner frame")

function encodeScalar(kind: ThreadOwnerRequestKind, value: number): Uint8Array {
  const bytes = new Uint8ArrayConstructor(SCALAR_FRAME_BYTES)
  const view = new DataViewConstructor(typedArrayBuffer(bytes), 0, SCALAR_FRAME_BYTES)
  bytes[0] = REQUEST_VERSION
  bytes[1] = kind
  dataViewSetUint32(view, SCALAR_OFFSET, value >>> 0, true)
  return bytes
}

/** `thread-spawn` from a threaded image: reserve a thread id and launch an image for it. */
export function encodeOwnerThreadSpawn(startArg: number): Uint8Array {
  return encodeScalar(ThreadOwnerRequestKind.THREAD_SPAWN, startArg)
}

/** `thread_id_of`: the public task ID of a local thread in the caller's current thread set. */
export function encodeOwnerThreadIdOf(selector: number): Uint8Array {
  return encodeScalar(ThreadOwnerRequestKind.THREAD_ID_OF, selector)
}

export function isThreadOwnerRequestKind(kind: number): kind is ThreadOwnerRequestKind {
  return (
    kind === ThreadOwnerRequestKind.THREAD_SPAWN || kind === ThreadOwnerRequestKind.THREAD_ID_OF
  )
}

/** Decode a frame whose version byte the caller checked and whose kind is a thread kind. */
export function decodeThreadOwnerRequestFrame(
  kind: ThreadOwnerRequestKind,
  bytes: Uint8Array,
  frameLength: number,
): DecodedThreadOwnerRequest {
  if (frameLength !== SCALAR_FRAME_BYTES) throw malformed()
  const view = new DataViewConstructor(
    typedArrayBuffer(bytes),
    typedArrayByteOffset(bytes),
    frameLength,
  )
  const value = dataViewGetUint32(view, SCALAR_OFFSET, true)
  if (kind === ThreadOwnerRequestKind.THREAD_ID_OF) return { kind, selector: value }
  return { kind, startArg: value }
}

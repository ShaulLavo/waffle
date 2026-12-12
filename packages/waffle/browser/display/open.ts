import {
  GraphicsMessage,
  OPEN_CONTROL_BYTES,
  RECORD_RING_HEADER_BYTES,
  type GraphicsOpen,
} from "./protocol.js"
import {
  sharedArrayBufferByteLength,
  SharedArrayBufferConstructor,
  reflectApply,
} from "../../proc/intrinsics.js"
import { descriptor } from "../../proc/intrinsics/core.js"
import { gpuPayloadLayout } from "./generated/graphics-layout.js"
const growableGetter = SharedArrayBufferConstructor
  ? descriptor(SharedArrayBufferConstructor.prototype, "growable")?.get
  : undefined
function fixedBuffer(value: unknown, bytes: number): value is SharedArrayBuffer {
  if (!SharedArrayBufferConstructor || !(value instanceof SharedArrayBufferConstructor))
    return false
  return (
    sharedArrayBufferByteLength(value) === bytes &&
    (!growableGetter || reflectApply(growableGetter, value, []) !== true)
  )
}
export function validGraphicsOpen(
  data: unknown,
  commandBytes: number,
  completionBytes: number,
): data is GraphicsOpen {
  if (!data || typeof data !== "object" || !("type" in data) || data.type !== GraphicsMessage.OPEN)
    return false
  if (!("id" in data) || !Number.isSafeInteger(data.id) || Number(data.id) <= 0) return false
  if (!("control" in data) || !fixedBuffer(data.control, OPEN_CONTROL_BYTES)) return false
  const commandRingBytes = commandBytes + RECORD_RING_HEADER_BYTES
  if (!("commands" in data) || !fixedBuffer(data.commands, commandRingBytes)) return false
  const replyRingBytes = completionBytes + RECORD_RING_HEADER_BYTES
  if (!("replies" in data) || !fixedBuffer(data.replies, replyRingBytes)) return false
  if (!("arena" in data) || !fixedBuffer(data.arena, gpuPayloadLayout.byteLength)) return false
  return distinctBuffers(data.control, data.commands, data.replies, data.arena)
}

/** The four rings of one display must not alias each other. */
function distinctBuffers(
  control: SharedArrayBuffer,
  commands: SharedArrayBuffer,
  replies: SharedArrayBuffer,
  arena: SharedArrayBuffer,
): boolean {
  if (control === commands || control === replies || commands === replies) return false
  return arena !== control && arena !== commands && arena !== replies
}

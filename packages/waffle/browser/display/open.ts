import {
  GraphicsMessage,
  OPEN_CONTROL_BYTES,
  RECORD_RING_HEADER_BYTES,
  type GraphicsOpen,
} from "./protocol.js";
import {
  sharedArrayBufferByteLength,
  SharedArrayBufferConstructor,
  reflectApply,
} from "../../proc/intrinsics.js";
import { descriptor } from "../../proc/intrinsics/core.js";
import { gpuPayloadLayout } from "./generated/graphics-layout.js";
const growableGetter = SharedArrayBufferConstructor
  ? descriptor(SharedArrayBufferConstructor.prototype, "growable")?.get
  : undefined;
function fixedBuffer(value: unknown, bytes: number): value is SharedArrayBuffer {
  if (!SharedArrayBufferConstructor || !(value instanceof SharedArrayBufferConstructor))
    return false;
  return (
    sharedArrayBufferByteLength(value) === bytes &&
    (!growableGetter || reflectApply(growableGetter, value, []) !== true)
  );
}
export function validGraphicsOpen(
  data: unknown,
  commandBytes: number,
  completionBytes: number,
): data is GraphicsOpen {
  if (!data || typeof data !== "object" || !("type" in data) || data.type !== GraphicsMessage.OPEN)
    return false;
  return (
    "id" in data &&
    Number.isSafeInteger(data.id) &&
    Number(data.id) > 0 &&
    "control" in data &&
    fixedBuffer(data.control, OPEN_CONTROL_BYTES) &&
    "commands" in data &&
    fixedBuffer(data.commands, commandBytes + RECORD_RING_HEADER_BYTES) &&
    "replies" in data &&
    fixedBuffer(data.replies, completionBytes + RECORD_RING_HEADER_BYTES) &&
    "arena" in data &&
    fixedBuffer(data.arena, gpuPayloadLayout.byteLength) &&
    data.control !== data.commands &&
    data.control !== data.replies &&
    data.commands !== data.replies &&
    data.arena !== data.control &&
    data.arena !== data.commands &&
    data.arena !== data.replies
  );
}

import { typedArrayLength } from "../proc/intrinsics/core.js";

export interface MemoryInfo {
  readonly memorySize: number;
  readonly memoryAlignment: number;
  readonly tableSize: number;
  readonly tableAlignment: number;
}

interface Cursor {
  at: number;
}

function readU32(
  payload: Uint8Array,
  cursor: Cursor,
  end: number,
  fail: (message: string) => never,
): number {
  let result = 0;
  for (let shift = 0; shift <= 28; shift += 7) {
    const byte = cursor.at < end ? payload[cursor.at++] : undefined;
    if (byte === undefined) fail("truncated binary");
    if (shift === 28 && byte > 15) fail("u32 overflow");
    result += (byte & 127) * 2 ** shift;
    if (byte < 128) return result;
  }
  return fail("invalid u32");
}

/** Walks `dylink.0` subsections, bounds-checking each payload before invoking `onSubsection`. */
export function readDylinkSubsections(
  payload: Uint8Array,
  fail: (message: string) => never,
  onSubsection: (kind: number, start: number, end: number) => void,
): void {
  const length = typedArrayLength(payload);
  const cursor: Cursor = { at: 0 };
  while (cursor.at < length) {
    const kind = payload[cursor.at++];
    if (kind === undefined) fail("truncated binary");
    const size = readU32(payload, cursor, length, fail);
    if (size > length - cursor.at) fail("truncated section");
    const start = cursor.at;
    const end = start + size;
    onSubsection(kind, start, end);
    cursor.at = end;
  }
}

/** Decodes `dylink.0` subsection 1 (`memory-info`) within `[start, end)`. */
export function decodeDylinkMemoryInfo(
  payload: Uint8Array,
  start: number,
  end: number,
  fail: (message: string) => never,
): MemoryInfo {
  const length = typedArrayLength(payload);
  if (start < 0 || end < start || end > length) fail("truncated section");
  const cursor: Cursor = { at: start };
  const memorySize = readU32(payload, cursor, end, fail);
  const memoryAlignment = readU32(payload, cursor, end, fail);
  const tableSize = readU32(payload, cursor, end, fail);
  const tableAlignment = readU32(payload, cursor, end, fail);
  if (memoryAlignment > 31 || tableAlignment > 31) fail("alignment exponent exceeds wasm32");
  if (cursor.at !== end) fail("unexpected trailing bytes");
  return { memorySize, memoryAlignment, tableSize, tableAlignment };
}

const NativeTypeError = TypeError;

function failType(message: string): never {
  throw new NativeTypeError(message);
}

/** Reads `memory-info` (subsection 1) from a `dylink.0` payload, skipping other valid subsections. */
export function readDylinkMemoryInfo(payload: Uint8Array): MemoryInfo {
  let info: MemoryInfo | undefined;
  readDylinkSubsections(payload, failType, (kind, start, end) => {
    if (kind !== 1) return;
    if (info) failType("duplicate dylink.0 memory-info");
    info = decodeDylinkMemoryInfo(payload, start, end, failType);
  });
  if (!info) failType("dylink.0 lacks memory-info");
  return info;
}

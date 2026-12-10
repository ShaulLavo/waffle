import type { PipeRing } from "../../core/filesystem.js";
import { Errno, VfsErrnoError } from "../errno.js";

/**
 * One ring in an `INSTALL_ENDPOINT` or `INSTALL_PIPE` request payload: process, ring slot, ring
 * incarnation, `RingFlag` bits and the pipe id's UTF-8 length, then the id itself.
 */
const RingLayout = {
  PID: 0,
  SLOT: 4,
  INCARNATION: 8,
  FLAGS: 12,
  ID_LENGTH: 16,
  BYTES: 20,
} as const;

const RingFlag = {
  /** `PipeRing.directoryWake`. */
  DIRECTORY_WAKE: 1,
} as const;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Encode `rings` as an install request payload, one entry per end in install order. */
export function encodePipeRings(rings: readonly PipeRing[]): Uint8Array {
  const ids = rings.map((ring) => encoder.encode(ring.pipeId));
  let length = 0;
  for (const id of ids) length += RingLayout.BYTES + id.byteLength;
  const payload = new Uint8Array(length);
  const view = new DataView(payload.buffer);
  let offset = 0;
  for (let index = 0; index < rings.length; index++) {
    const ring = rings[index]!;
    const id = ids[index]!;
    view.setUint32(offset + RingLayout.PID, ring.pid, true);
    view.setUint32(offset + RingLayout.SLOT, ring.slot, true);
    view.setUint32(offset + RingLayout.INCARNATION, ring.incarnation, true);
    view.setUint32(
      offset + RingLayout.FLAGS,
      ring.directoryWake ? RingFlag.DIRECTORY_WAKE : 0,
      true,
    );
    view.setUint32(offset + RingLayout.ID_LENGTH, id.byteLength, true);
    payload.set(id, offset + RingLayout.BYTES);
    offset += RingLayout.BYTES + id.byteLength;
  }
  return payload;
}

/**
 * Decode the `count` rings an install request names, or none from an empty payload: a lane that
 * installs an end without a ring keeps releasing it itself.
 */
export function decodePipeRings(payload: Uint8Array, count: number): readonly PipeRing[] {
  if (payload.byteLength === 0) return [];
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const rings: PipeRing[] = [];
  let offset = 0;
  for (let index = 0; index < count; index++) {
    if (offset + RingLayout.BYTES > payload.byteLength) throw truncated();
    const idLength = view.getUint32(offset + RingLayout.ID_LENGTH, true);
    const idStart = offset + RingLayout.BYTES;
    if (idStart + idLength > payload.byteLength) throw truncated();
    rings.push({
      pid: view.getUint32(offset + RingLayout.PID, true),
      slot: view.getUint32(offset + RingLayout.SLOT, true),
      incarnation: view.getUint32(offset + RingLayout.INCARNATION, true),
      directoryWake:
        (view.getUint32(offset + RingLayout.FLAGS, true) & RingFlag.DIRECTORY_WAKE) !== 0,
      pipeId: decoder.decode(payload.subarray(idStart, idStart + idLength)),
    });
    offset = idStart + idLength;
  }
  return rings;
}

/** The longest shared-cursor id an install names, in UTF-8 bytes. */
const MAX_CURSOR_ID_BYTES = 64;

/**
 * A synthetic file's `INSTALL_ENDPOINT` payload: the id its lane published the file's shared
 * cursor under, as UTF-8.
 */
export function encodeCursorId(id: string): Uint8Array {
  return encoder.encode(id);
}

/** The shared-cursor id a device install names, or `undefined` from an empty payload. */
export function decodeCursorId(payload: Uint8Array): string | undefined {
  if (payload.byteLength === 0) return undefined;
  if (payload.byteLength > MAX_CURSOR_ID_BYTES) {
    throw new VfsErrnoError(Errno.EINVAL, "Shared cursor id is too long");
  }
  return decoder.decode(payload);
}

function truncated(): VfsErrnoError {
  return new VfsErrnoError(Errno.EINVAL, "Truncated pipe ring");
}

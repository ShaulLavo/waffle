import { allocateSharedControl } from "../memory/allocator.ts"
import { BigInt64ArrayConstructor, reflectApply } from "../proc/intrinsics/core.ts"
import {
  DeviceEndpoint,
  deviceEndpoint,
  type Stream,
  type VirtualFileState,
} from "./descriptors.js"
import { DeviceNumber, ReservedDevice, type FileStat, type KernelEndpoint } from "./filesystem.js"
import { NodeKinds } from "./node-kinds.js"
import { SyntheticKind, SyntheticName } from "./synthetic-names.js"
import {
  NULL_DEVICE_INODE,
  syntheticFileCode,
  syntheticFileInode,
  type SyntheticFileName,
} from "./synthetic-files.ts"
import {
  CURSOR_CELL_BYTES,
  CursorCell,
  VirtualWhence,
  type VirtualCursor,
} from "./virtual-cursor.js"

const BigIntConstructor = BigInt
const Uint8ArrayConstructor = Uint8Array
const WeakMapConstructor = WeakMap
const weakMapGet = WeakMap.prototype.get
const weakMapSet = WeakMap.prototype.set
const stringCharCodeAt = String.prototype.charCodeAt
const copyBytes = Uint8Array.prototype.set
const sliceBytes = Uint8Array.prototype.subarray
const apply = reflectApply

const virtualCursors = new WeakMapConstructor<VirtualFileState, VirtualCursor>()

function discard(chunks: readonly Uint8Array[]): number {
  let total = 0
  for (let i = 0; i < chunks.length; i++) total += chunks[i]!.length
  return total
}

/** Encode a synthetic file's ASCII text as its bytes. */
function encodeSyntheticText(text: string): Uint8Array {
  const bytes = new Uint8ArrayConstructor(text.length)
  for (let i = 0; i < text.length; i++) bytes[i] = apply(stringCharCodeAt, text, [i])
  return bytes
}

/** Copy from a read-only virtual byte buffer starting at `offset` into guest iovecs. */
export function readVirtualFileBytes(
  data: Uint8Array,
  chunks: readonly Uint8Array[],
  offset: number,
): number {
  let pos = offset
  let total = 0
  for (let i = 0; i < chunks.length; i++) {
    if (pos >= data.length) break
    const chunk = chunks[i]!
    const count = Math.min(chunk.length, data.length - pos)
    if (count > 0) {
      apply(copyBytes, chunk, [apply(sliceBytes, data, [pos, pos + count])])
      pos += count
      total += count
    }
  }
  return total
}

/** The name that opens the null device, whether or not a filesystem has an entry there. */
export const NULL_DEVICE_PATH = "/dev/null"

/**
 * The null device with no filesystem entry behind it stats as devfs's `/dev/null` does: a
 * character device numbered 1:3 that everyone may read and write.
 */
export function nullDeviceStat(): FileStat {
  return {
    kind: NodeKinds.FILE,
    dev: ReservedDevice.RUNTIME,
    ino: NULL_DEVICE_INODE,
    nlink: 1,
    size: 0,
    atime: 0n,
    mtime: 0n,
    ctime: 0n,
    mode: 0o666,
    rdev: DeviceNumber.NULL,
  }
}

const NULL_ENDPOINT = deviceEndpoint(DeviceEndpoint.NULL)
/** Process-local character devices do not create nodes or retain filesystem payloads. */
export function createNullDevice(fdflags = 0): Stream {
  return {
    kind: NodeKinds.DEVICE,
    device: SyntheticName.NULL,
    kernelEndpoint: NULL_ENDPOINT,
    fdflags,
    read: () => 0,
    tryRead: () => 0,
    write: discard,
    tryWrite: discard,
    readiness: () => ({ readable: true, writable: true, hangup: false }),
    close() {},
  }
}

function cursorForState(state: VirtualFileState): VirtualCursor {
  const cursor = apply(weakMapGet, virtualCursors, [state]) as VirtualCursor | undefined
  if (!cursor) throw new TypeError("missing virtual file cursor")
  return cursor
}

/** The current 64-bit byte offset of a virtual regular file, or a negative WASI errno. */
export function tellVirtualFile(state: VirtualFileState): bigint | number {
  return cursorForState(state).tell()
}

/** Seek a virtual regular file; returns the new 64-bit offset or a negative WASI errno. */
export function seekVirtualFile(
  state: VirtualFileState,
  delta: bigint,
  whence: number,
): bigint | number {
  return cursorForState(state).seek(delta, whence, state.data.length)
}

/**
 * Promote a synthetic file's cursor to shared memory for cross-process transfer. A cursor another
 * realm serves cannot move here, and the exec or spawn that would carry it is refused first.
 */
export function shareSyntheticFileOffset(state: VirtualFileState): SharedArrayBuffer {
  return shareCursorCell(state, allocateSharedControl)
}

/** Move a synthetic file's cursor into a cell `allocate` makes, once; later calls return it. */
function shareCursorCell(
  state: VirtualFileState,
  allocate: (bytes: number) => SharedArrayBuffer,
): SharedArrayBuffer {
  const cursor = cursorForState(state)
  if (!(cursor instanceof CursorCell)) {
    throw new TypeError("synthetic file cursor is served by another realm")
  }
  if (cursor.buffer) return cursor.buffer
  const buffer = allocate(CURSOR_CELL_BYTES)
  cursor.share(new BigInt64ArrayConstructor(buffer))
  return buffer
}

/** Where a new description's offset starts: a byte offset, a shared cell, or a served cursor. */
export type SyntheticFileOrigin = number | SharedArrayBuffer | VirtualCursor

function cursorFrom(origin: SyntheticFileOrigin): VirtualCursor {
  if (typeof origin === "number") {
    return new CursorCell(undefined, BigIntConstructor(Math.max(0, Math.trunc(origin))))
  }
  if (origin instanceof SharedArrayBuffer) {
    return new CursorCell(new BigInt64ArrayConstructor(origin))
  }
  return origin
}

/**
 * The kernel slot of synthetic `file`: its device unit names the file, and a cursor this realm
 * holds can be shared with the process's other lanes through the kernel.
 */
function syntheticFileEndpoint(
  file: SyntheticFileName,
  state: VirtualFileState,
  cursor: VirtualCursor,
): KernelEndpoint {
  const endpoint = deviceEndpoint(DeviceEndpoint.SYNTHETIC_FILE, syntheticFileCode(file))
  if (!(cursor instanceof CursorCell)) return endpoint
  return { ...endpoint, shareCursor: (allocate) => shareCursorCell(state, allocate) }
}

/** One open description of a synthetic `/etc` file (core/synthetic-files.ts): read-only text. */
export function createSyntheticFile(
  file: SyntheticFileName,
  text: string,
  fdflags = 0,
  origin: SyntheticFileOrigin = 0,
): Stream {
  const data = encodeSyntheticText(text)
  const cursor = cursorFrom(origin)
  const state: VirtualFileState = {
    ino: syntheticFileInode(file),
    file,
    text,
    data,
    get offset(): number {
      const offset = cursor.tell()
      return typeof offset === "number" ? 0 : Number(offset)
    },
    set offset(next: number) {
      if (!Number.isFinite(next)) return
      cursor.seek(BigIntConstructor(Math.max(0, Math.trunc(next))), VirtualWhence.SET, data.length)
    },
  }
  apply(weakMapSet, virtualCursors, [state, cursor])
  const read = (chunks: readonly Uint8Array[]): number => {
    let requested = 0
    for (let i = 0; i < chunks.length; i++) requested += chunks[i]!.length
    const start = cursor.claim(data.length, requested)
    return start < 0 ? start : readVirtualFileBytes(data, chunks, start)
  }
  return {
    kind: NodeKinds.DEVICE,
    device: SyntheticKind.SYNTHETIC_FILE,
    kernelEndpoint: syntheticFileEndpoint(file, state, cursor),
    virtualFile: state,
    fdflags,
    read,
    tryRead: read,
    write: () => -2,
    tryWrite: () => -2,
    readiness: () => {
      const remaining = cursor.remaining(data.length)
      if (remaining < 0) {
        return { readable: false, writable: false, hangup: false, error: -remaining }
      }
      return { readable: true, writable: false, hangup: false, nbytes: remaining }
    },
    close() {},
  }
}

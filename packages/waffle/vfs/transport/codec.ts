import { Errno, VfsErrnoError } from "../errno.js"
import type { DirectoryEntry, EntryVersion, NodeKind, PathStat } from "../types.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { WatchBatchKind, WatchDrainKind } from "../../core/watch-batch-kind.js"

export interface GuestWatchEvent {
  readonly type: "change" | "rename"
  readonly id: string
  readonly name: string | null
}

/** One watch's batch: a WATCH_READ reply, and the body of a WATCH_DRAIN entry. */
export type SerializedGuestWatchBatch =
  | { readonly kind: typeof WatchBatchKind.events; readonly events: readonly GuestWatchEvent[] }
  | { readonly kind: typeof WatchBatchKind.overflow; readonly events: readonly [] }
  | { readonly kind: typeof WatchBatchKind.closed; readonly events: readonly [] }

/**
 * One watch's batch in a WATCH_DRAIN reply, a JSON array of entries. Kind "read" carries no
 * events: the watch's next event fits only a WATCH_READ reply of its own, so the caller reads that
 * watch by id. A drain never discards an event that WATCH_READ can deliver.
 */
export type SerializedGuestWatchEntry = { readonly id: number } & (
  | SerializedGuestWatchBatch
  | { readonly kind: typeof WatchDrainKind.READ; readonly events: readonly [] }
)

/** Length prefix of the first path in a two-path payload. */
const PATH_LENGTH_BYTES = Uint32Array.BYTES_PER_ELEMENT
/** One POLL record: an i32 fd, then i32 events in a request or revents in a reply. */
export const POLL_RECORD_BYTES = 2 * Int32Array.BYTES_PER_ELEMENT
export const POLL_EVENTS_OFFSET = Int32Array.BYTES_PER_ELEMENT

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

const NODE_KINDS: readonly NodeKind[] = [
  NodeKinds.FILE,
  NodeKinds.DIRECTORY,
  NodeKinds.SYMLINK,
  NodeKinds.DEVICE,
  NodeKinds.FIFO,
  NodeKinds.SOCKET,
]

function encodeKind(kind: NodeKind): number {
  const idx = NODE_KINDS.indexOf(kind)
  return idx >= 0 ? idx : 0
}

function decodeKind(code: number): NodeKind {
  return NODE_KINDS[code] ?? NodeKinds.FILE
}

function writeString(dst: Uint8Array, view: DataView, offset: number, str: string): number {
  const bytes = utf8Encoder.encode(str)
  if (offset + 2 + bytes.byteLength > dst.byteLength) {
    throw new VfsErrnoError(Errno.ERANGE, "Transport payload overflow encoding string")
  }
  view.setUint16(offset, bytes.byteLength, true)
  dst.set(bytes, offset + 2)
  return offset + 2 + bytes.byteLength
}

function readString(
  src: Uint8Array,
  view: DataView,
  offset: number,
): { value: string; next: number } {
  const len = view.getUint16(offset, true)
  const start = offset + 2
  const value = utf8Decoder.decode(src.subarray(start, start + len))
  return { value, next: start + len }
}

/** Encode a PathStat into a 64 KiB lane payload buffer; returns byte length written. */
export function encodePathStat(stat: PathStat, dst: Uint8Array): number {
  const view = new DataView(dst.buffer, dst.byteOffset, dst.byteLength)
  let off = 0
  view.setBigUint64(off, stat.ino, true)
  off += 8
  view.setBigUint64(off, stat.dev, true)
  off += 8
  dst[off++] = encodeKind(stat.kind)
  view.setUint32(off, stat.mode, true)
  off += 4
  view.setUint32(off, stat.uid, true)
  off += 4
  view.setUint32(off, stat.gid, true)
  off += 4
  view.setBigUint64(off, stat.nlink, true)
  off += 8
  view.setBigUint64(off, stat.size, true)
  off += 8
  view.setBigUint64(off, stat.blocks, true)
  off += 8
  view.setBigUint64(off, stat.atimeNs, true)
  off += 8
  view.setBigUint64(off, stat.mtimeNs, true)
  off += 8
  view.setBigUint64(off, stat.ctimeNs, true)
  off += 8
  view.setBigUint64(off, stat.rdev ?? 0n, true)
  off += 8
  off = writeString(dst, view, off, stat.version.file)
  off = writeString(dst, view, off, stat.version.entry)
  off = writeString(dst, view, off, stat.version.content)
  off = writeString(dst, view, off, stat.version.metadata)
  return off
}

/** Decode a PathStat from a private snapshot of the lane payload. */
export function decodePathStat(src: Uint8Array): PathStat {
  const view = new DataView(src.buffer, src.byteOffset, src.byteLength)
  let off = 0
  const ino = view.getBigUint64(off, true)
  off += 8
  const dev = view.getBigUint64(off, true)
  off += 8
  const kind = decodeKind(src[off++]!)
  const mode = view.getUint32(off, true)
  off += 4
  const uid = view.getUint32(off, true)
  off += 4
  const gid = view.getUint32(off, true)
  off += 4
  const nlink = view.getBigUint64(off, true)
  off += 8
  const size = view.getBigUint64(off, true)
  off += 8
  const blocks = view.getBigUint64(off, true)
  off += 8
  const atimeNs = view.getBigUint64(off, true)
  off += 8
  const mtimeNs = view.getBigUint64(off, true)
  off += 8
  const ctimeNs = view.getBigUint64(off, true)
  off += 8
  // Only a character device has a number; zero is none, as Linux reports for other files.
  const rdev = view.getBigUint64(off, true)
  off += 8
  const file = readString(src, view, off)
  const entry = readString(src, view, file.next)
  const content = readString(src, view, entry.next)
  const metadata = readString(src, view, content.next)
  return {
    ino,
    dev,
    kind,
    mode,
    uid,
    gid,
    nlink,
    size,
    blocks,
    atimeNs,
    mtimeNs,
    ctimeNs,
    ...(rdev === 0n ? {} : { rdev }),
    version: {
      file: file.value,
      entry: entry.value,
      content: content.value,
      metadata: metadata.value,
    },
  }
}

/** Encode EntryVersion header into dst; returns byte offset immediately after header. */
export function encodeEntryVersion(version: EntryVersion, dst: Uint8Array, offset = 0): number {
  const view = new DataView(dst.buffer, dst.byteOffset, dst.byteLength)
  let off = offset
  off = writeString(dst, view, off, version.file)
  off = writeString(dst, view, off, version.entry)
  off = writeString(dst, view, off, version.content)
  off = writeString(dst, view, off, version.metadata)
  return off
}

export function decodeEntryVersion(
  src: Uint8Array,
  offset = 0,
): { readonly version: EntryVersion; readonly next: number } {
  const view = new DataView(src.buffer, src.byteOffset, src.byteLength)
  const file = readString(src, view, offset)
  const entry = readString(src, view, file.next)
  const content = readString(src, view, entry.next)
  const metadata = readString(src, view, content.next)
  return {
    version: {
      file: file.value,
      entry: entry.value,
      content: content.value,
      metadata: metadata.value,
    },
    next: metadata.next,
  }
}

/** Encode a bounded directory page into a 64 KiB payload buffer. */
export function encodeDirectoryEntries(
  entries: readonly DirectoryEntry[],
  dst: Uint8Array,
): number {
  const view = new DataView(dst.buffer, dst.byteOffset, dst.byteLength)
  let off = 4
  let written = 0
  for (const item of entries) {
    const needed = 8 + 1 + 2 + item.name.byteLength
    if (off + needed > dst.byteLength) break
    view.setBigUint64(off, item.ino, true)
    off += 8
    dst[off++] = encodeKind(item.kind)
    view.setUint16(off, item.name.byteLength, true)
    off += 2
    dst.set(item.name, off)
    off += item.name.byteLength
    written++
  }
  view.setUint32(0, written, true)
  return off
}

export function decodeDirectoryEntries(src: Uint8Array): DirectoryEntry[] {
  const view = new DataView(src.buffer, src.byteOffset, src.byteLength)
  const count = view.getUint32(0, true)
  const out: DirectoryEntry[] = []
  let off = 4
  for (let i = 0; i < count; i++) {
    const ino = view.getBigUint64(off, true)
    off += 8
    const kind = decodeKind(src[off++]!)
    const nameLen = view.getUint16(off, true)
    off += 2
    const name = src.slice(off, off + nameLen)
    off += nameLen
    out.push({ name, ino, kind })
  }
  return out
}

/**
 * Direct iovec scatter/gather cursor for 2-copy/B regular I/O (guest iovec <-> lane payload):
 * avoids allocating a temporary contiguous buffer across readv/writev calls.
 */
export interface IovecCursor {
  index: number
  offset: number
}

export function totalIovecBytes(iovecs: readonly Uint8Array[]): number {
  let total = 0
  for (const buf of iovecs) total += buf.byteLength
  return total
}

function transferIovecs(
  iovecs: readonly Uint8Array[],
  cursor: IovecCursor,
  buf: Uint8Array,
  limit: number,
  direction: "gather" | "scatter",
): number {
  let moved = 0
  while (moved < limit && cursor.index < iovecs.length) {
    const vec = iovecs[cursor.index]!
    const avail = vec.byteLength - cursor.offset
    if (avail <= 0) {
      cursor.index++
      cursor.offset = 0
      continue
    }
    const take = Math.min(avail, limit - moved)
    if (direction === "gather") {
      buf.set(vec.subarray(cursor.offset, cursor.offset + take), moved)
    } else {
      vec.set(buf.subarray(moved, moved + take), cursor.offset)
    }
    moved += take
    cursor.offset += take
    if (cursor.offset >= vec.byteLength) {
      cursor.index++
      cursor.offset = 0
    }
  }
  return moved
}

/** Gather up to `maxBytes` from `iovecs` starting at `cursor` directly into `dst`. */
export function gatherFromIovecs(
  iovecs: readonly Uint8Array[],
  cursor: IovecCursor,
  dst: Uint8Array,
  maxBytes: number,
): number {
  return transferIovecs(iovecs, cursor, dst, maxBytes, "gather")
}

/** Scatter `byteLength` bytes from `src` directly into `iovecs` starting at `cursor`. */
export function scatterIntoIovecs(
  src: Uint8Array,
  byteLength: number,
  iovecs: readonly Uint8Array[],
  cursor: IovecCursor,
): number {
  return transferIovecs(iovecs, cursor, src, byteLength, "scatter")
}

/** Encode two length-prefixed paths into a single self-describing payload buffer. */
export function encodeTwoPaths(first: Uint8Array, second: Uint8Array): Uint8Array {
  const out = new Uint8Array(PATH_LENGTH_BYTES + first.byteLength + second.byteLength)
  new DataView(out.buffer).setUint32(0, first.byteLength, true)
  out.set(first, PATH_LENGTH_BYTES)
  out.set(second, PATH_LENGTH_BYTES + first.byteLength)
  return out
}

/** Decode two length-prefixed paths encoded with `encodeTwoPaths`. */
export function decodeTwoPaths(payload: Uint8Array): readonly [Uint8Array, Uint8Array] {
  if (payload.byteLength < PATH_LENGTH_BYTES)
    throw new VfsErrnoError(Errno.EINVAL, "Truncated path pair")
  const firstLen = new DataView(payload.buffer, payload.byteOffset, PATH_LENGTH_BYTES).getUint32(
    0,
    true,
  )
  const secondStart = PATH_LENGTH_BYTES + firstLen
  if (secondStart > payload.byteLength) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid path pair length")
  }
  return [payload.subarray(PATH_LENGTH_BYTES, secondStart), payload.subarray(secondStart)]
}

export function decodeAppendReply(reply: { readonly res: bigint; readonly payload: Uint8Array }): {
  readonly written: number
  readonly offset: number
} {
  const end = new DataView(
    reply.payload.buffer,
    reply.payload.byteOffset,
    BigUint64Array.BYTES_PER_ELEMENT,
  ).getBigUint64(0, true)
  return { written: Number(reply.res), offset: Number(end) }
}

export function encodePollFds(
  fds: readonly { readonly fd: number; readonly events: number }[],
): Uint8Array {
  const payload = new Uint8Array(fds.length * POLL_RECORD_BYTES)
  const v = new DataView(payload.buffer)
  for (let i = 0; i < fds.length; i++) {
    v.setInt32(i * POLL_RECORD_BYTES, fds[i]!.fd, true)
    v.setInt32(i * POLL_RECORD_BYTES + POLL_EVENTS_OFFSET, fds[i]!.events, true)
  }
  return payload
}

export function decodePollResults(res: {
  readonly res: bigint
  readonly payload: Uint8Array
}): readonly { readonly fd: number; readonly revents: number }[] {
  const count = Number(res.res)
  const out: { readonly fd: number; readonly revents: number }[] = []
  const rv = new DataView(res.payload.buffer, res.payload.byteOffset, count * POLL_RECORD_BYTES)
  for (let i = 0; i < count; i++) {
    const record = i * POLL_RECORD_BYTES
    out.push({
      fd: rv.getInt32(record, true),
      revents: rv.getInt32(record + POLL_EVENTS_OFFSET, true),
    })
  }
  return out
}

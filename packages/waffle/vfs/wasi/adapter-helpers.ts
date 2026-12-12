import {
  FilesystemError,
  type FileHandle,
  type FileLockConflict,
  type FileLockSystem,
  type KernelSystemInfo,
  type LockWaitControl,
  type RetainIntent,
  type WatchBatch,
  type WatchDrainResult,
  type WatchFileSystem,
  type WasiOpenRequest,
} from "../../core/filesystem.js"
import {
  F_RDLCK,
  F_UNLCK,
  F_WRLCK,
  LOCK_EX,
  LOCK_NB,
  LOCK_SH,
  LOCK_UN,
} from "../../core/wasi/lock-commands.js"
import { atomicsLoad, atomicsStore } from "../../proc/intrinsics/core.js"
import { decodePathBytes, isCanonicalPath } from "../../core/path-bytes.js"
import { ExecutionUnwind } from "../../core/unwind.js"
import { EBADF } from "../../core/control/errno.js"
import type { SlotDescription } from "../kernel/ofd.js"
import type { VfsGuestClient } from "../transport/guest-client.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { SerializedGuestWatchBatch, SerializedGuestWatchEntry } from "../transport/codec.js"
import {
  LaneState,
  OpenFlagBit,
  VfsOwnerLostError,
  openAccessFlags,
  VfsOpcode,
  WORD_OWNER_EPOCH,
  WORD_STATE,
  laneWatchCells,
  WORD_WATCH_KICK_ARMED,
} from "../transport/lane-layout.js"
import { KickFlag } from "../../proc/intrinsics/host.js"
import { LockStyle } from "../locks.js"
import type { DirectoryEntry as VfsDirectoryEntry, OpenOptions } from "../types.js"
import { posixToWasiErrno, toWasiDirent, wasiErrnoFromError, type WasiDirent } from "./errno-map.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { WatchBatchKind, WatchDrainKind } from "../../core/watch-batch-kind.js"
export { wasiErrnoFromError as mapErrno }

/**
 * An error a best-effort close may drop: the kernel refused the close because the slot is already
 * gone or replaced (`EBADF`), or the lane's owner is gone. The client's own errors (a busy lane, an
 * interrupted attach, a transport mismatch) and anything else, such as a page main thread refusing
 * the blocking wait, mean the close never ran and the descriptor is still open.
 */
export function isLaneCloseError(error: unknown): boolean {
  return (
    (error instanceof VfsErrnoError && error.errno === Errno.EBADF) ||
    error instanceof VfsOwnerLostError
  )
}

/** `operation`'s result, with a kernel errno it fails with as the matching WASI filesystem error. */
export async function wasiErrors<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation
  } catch (err) {
    if (err instanceof VfsErrnoError) throw new FilesystemError(posixToWasiErrno(err.errno))
    throw err
  }
}

/** The result word and payload of one kernel query supply both libc system calls. */
export function querySystemInfo(client: VfsGuestClient): KernelSystemInfo | number {
  try {
    const reply = client.invokeSync(VfsOpcode.SYSTEM_INFO, 0, 0n, 0n, 0n)
    if (reply.errno !== 0) return posixToWasiErrno(reply.errno)
    return { cpus: Number(reply.res), release: decodePathBytes(reply.payload) }
  } catch (err) {
    return wasiErrnoFromError(err)
  }
}

/**
 * Cookies one open directory has handed out, each naming the entry it resumes after. An entry
 * keeps its cookie across rescans, and no cookie expires while the descriptor is open: closing
 * the descriptor drops the whole cursor.
 */
export interface DirCursor {
  readonly names: Map<bigint, Uint8Array>
  readonly cookies: Map<string, bigint>
  next: bigint
}

/** Lossless map key for raw entry-name bytes (at most NAME_MAX, so one call suffices). */
function nameKey(name: Uint8Array): string {
  return String.fromCharCode.apply(null, name as unknown as number[])
}

export function splitParentAndLeaf(path: string): {
  readonly parent: string
  readonly leaf: string
  readonly trailingSlash: boolean
  readonly terminalDot: boolean
} {
  const trailingSlash = path.length > 1 && path.endsWith("/")
  let end = path.length
  while (end > 1 && path.charCodeAt(end - 1) === 47) end--
  const trimmed = path.slice(0, end)
  const slash = trimmed.lastIndexOf("/")
  const leaf = slash >= 0 ? trimmed.slice(slash + 1) : trimmed
  let parent = ""
  if (slash === 0) parent = "/"
  else if (slash > 0) parent = trimmed.slice(0, slash)
  const terminalDot = leaf === "." || leaf === ".."
  return { parent, leaf, trailingSlash, terminalDot }
}

export function joinRel(parent: string, name: string): string {
  if (!parent || parent === ".") return name
  if (parent === "/") return `/${name}`
  return `${parent}/${name}`
}

/** Drop only empty and `.` components: `..` after a symlink names the link target's parent, so
 * the kernel walk resolves it, never lexical folding. */
export function preopenPath(path: string): string {
  const parts = path.split("/").filter((part) => part !== "" && part !== ".")
  return `/${parts.join("/")}`
}

/** Host string ingress rejects alternate spellings of the same bytes before any mutation. */
export function canonical(...paths: readonly string[]): boolean {
  return paths.every(isCanonicalPath)
}

/** A fatal signal unwinds through a lock wait; it is control flow, never a lock errno. */
function lockErrno(err: unknown): number {
  if (err instanceof ExecutionUnwind) throw err
  return wasiErrnoFromError(err)
}

function decodeFlockOp(op: number): "unlock" | "shared" | "exclusive" | null {
  const base = op & ~LOCK_NB
  if (base === LOCK_UN) return "unlock"
  if (base === LOCK_SH) return "shared"
  if (base === LOCK_EX) return "exclusive"
  return null
}

function decodeRangeLockType(type: number): "unlock" | "shared" | "exclusive" | null {
  if (type === F_UNLCK) return "unlock"
  if (type === F_RDLCK) return "shared"
  if (type === F_WRLCK) return "exclusive"
  return null
}

export function copySliceIntoChunks(
  src: Uint8Array,
  offset: number,
  chunks: readonly Uint8Array[],
): number {
  let pos = offset
  let copied = 0
  for (const dst of chunks) {
    if (pos >= src.byteLength) break
    const take = Math.min(dst.byteLength, src.byteLength - pos)
    if (take <= 0) continue
    dst.set(src.subarray(pos, pos + take), 0)
    pos += take
    copied += take
  }
  return copied
}

export function copyChunksPrefix(chunks: readonly Uint8Array[], length: number): Uint8Array {
  const out = new Uint8Array(length)
  let off = 0
  for (const c of chunks) {
    if (off >= length) break
    const take = Math.min(c.byteLength, length - off)
    if (take <= 0) continue
    out.set(c.subarray(0, take), off)
    off += take
  }
  return out
}

export function pushDirent(
  records: WasiDirent[],
  cookie: bigint,
  ino: bigint,
  name: Uint8Array,
): number {
  records.push({ cookie, ino, kind: NodeKinds.DIRECTORY, nameBytes: name })
  return 24 + name.byteLength
}

/** The entry's cookie, minted on its first appearance in this open directory. */
function cookieFor(cursor: DirCursor, name: Uint8Array): bigint {
  const key = nameKey(name)
  const existing = cursor.cookies.get(key)
  if (existing !== undefined) return existing
  const cookie = cursor.next++
  cursor.cookies.set(key, cookie)
  cursor.names.set(cookie, name)
  return cookie
}

/** Issue a cookie per entry while room remains; returns the room left. */
export function takeDirents(
  cursor: DirCursor,
  entries: readonly VfsDirectoryEntry[],
  room: number,
  records: WasiDirent[],
): number {
  for (const entry of entries) {
    if (room <= 0) break
    records.push(toWasiDirent(cookieFor(cursor, entry.name), entry))
    room -= 24 + entry.name.byteLength
  }
  return room
}

/** Cache entries grouped by descriptor incarnation, so closing one drops exactly its entries. */
export class ScopedCache<V> {
  private readonly scopes = new Map<number, Map<string, V>>()
  private size = 0

  constructor(private readonly limit: number) {}

  get(scope: number | undefined, key: string): V | undefined {
    return scope === undefined ? undefined : this.scopes.get(scope)?.get(key)
  }

  set(scope: number | undefined, key: string, value: V): void {
    if (scope === undefined) return
    if (this.size >= this.limit) this.clear()
    let bucket = this.scopes.get(scope)
    if (!bucket) {
      bucket = new Map()
      this.scopes.set(scope, bucket)
    }
    if (!bucket.has(key)) this.size++
    bucket.set(key, value)
  }

  drop(scope: number): void {
    const bucket = this.scopes.get(scope)
    if (!bucket) return
    this.size -= bucket.size
    this.scopes.delete(scope)
  }

  clear(): void {
    this.scopes.clear()
    this.size = 0
  }
}

export function encodeIntentOpenFlags(
  access: OpenOptions["access"],
  intent?: RetainIntent | RelativeOpenOptions,
): number {
  let flags = openAccessFlags(access)
  if (intent?.grant?.cloexec) flags |= OpenFlagBit.CLOEXEC
  if (intent?.truncate) flags |= OpenFlagBit.TRUNCATE
  if (intent?.append) flags |= OpenFlagBit.APPEND
  if (intent?.sync) flags |= OpenFlagBit.SYNC
  if (intent?.nonblock) flags |= OpenFlagBit.NONBLOCK
  return flags
}

/** An `OPENAT` relative to a directory descriptor, as the adapter's lazy opens issue it. */
export interface RelativeOpenOptions {
  readonly access: OpenOptions["access"]
  readonly directory?: boolean
  readonly noFollow?: boolean
  readonly rooted?: boolean
  readonly append?: boolean
  readonly sync?: boolean
  readonly nonblock?: boolean
  /** `O_TRUNC`: the kernel empties a regular file and leaves any other kind untouched. */
  readonly truncate?: boolean
  /** Reopen the directory descriptor's own inode (`O_EMPTY_PATH`); the path is empty. */
  readonly emptyPath?: boolean
  /** A lookup base only the adapter holds: allocated in the runtime band (`OpenFlagBit.RUNTIME`). */
  readonly runtime?: boolean
  readonly grant?: WasiOpenRequest | undefined
  /** The blocking-wait hooks of an open that can park in the kernel (a FIFO's). */
  readonly control?: LockWaitControl
}

/** A kernel fd an `OPENAT` produced, with the slot description its reply carried, if any. */
export interface OpenedFd {
  readonly fd: number
  readonly description?: SlotDescription
}

export function encodeRelativeOpenFlags(
  options: RelativeOpenOptions,
  inGrantScope: boolean,
): number {
  let flags = encodeIntentOpenFlags(options.access, options)
  if (options.directory) flags |= OpenFlagBit.DIRECTORY
  if (options.noFollow) flags |= OpenFlagBit.NOFOLLOW
  if (options.rooted) flags |= OpenFlagBit.ROOTED
  if (options.emptyPath) flags |= OpenFlagBit.EMPTY_PATH
  // Only the granted result of a guest open belongs in the guest table. Its temporary
  // parent and leaf must never take the number of a directory still held by the call.
  if (options.runtime || (inGrantScope && !options.grant)) flags |= OpenFlagBit.RUNTIME
  return flags
}

export function createVfsLockAdapter(
  client: VfsGuestClient,
  requireOpenFd: (handle: FileHandle) => number | null,
  lookupOpenFd: (handle: FileHandle) => number | null,
): FileLockSystem {
  return {
    flock: (handle, _ofdId, operation, control) => {
      const fd = requireOpenFd(handle)
      if (fd === null) return EBADF
      const mode = decodeFlockOp(operation)
      if (!mode) return 28
      try {
        client.flockSync(fd, mode, (operation & LOCK_NB) !== 0, control)
        return 0
      } catch (err) {
        return lockErrno(err)
      }
    },
    setRangeLock: (handle, ofdId, _pid, range, blocking, control) => {
      const fd = requireOpenFd(handle)
      if (fd === null) return EBADF
      const type = decodeRangeLockType(range.type)
      if (!type) return 28
      try {
        client.fcntlLockSync(fd, {
          style: ofdId ? LockStyle.OFD : LockStyle.POSIX,
          type,
          ...(range.whence ? { whence: range.whence } : {}),
          start: BigInt(range.start),
          length: BigInt(range.len),
          wait: blocking,
          ...(control ? { control } : {}),
        })
        return 0
      } catch (err) {
        return lockErrno(err)
      }
    },
    getRangeLock: (handle, ofdId, range): FileLockConflict | number => {
      const fd = requireOpenFd(handle)
      if (fd === null) return EBADF
      const type = decodeRangeLockType(range.type)
      if (!type || type === "unlock") return 28
      try {
        const conflict = client.fcntlGetLockSync(fd, {
          style: ofdId ? LockStyle.OFD : LockStyle.POSIX,
          type,
          ...(range.whence ? { whence: range.whence } : {}),
          start: BigInt(range.start),
          length: BigInt(range.len),
        })
        if (!conflict) {
          return { type: F_UNLCK, pid: 0, start: Number(range.start), len: Number(range.len) }
        }
        return {
          type: conflict.type === "exclusive" ? F_WRLCK : F_RDLCK,
          pid: conflict.pid,
          start: Number(conflict.start),
          len: Number(conflict.length),
        }
      } catch (err) {
        return lockErrno(err)
      }
    },
    releaseOfd: () => {},
    // POSIX close semantics: closing any descriptor drops the process's record locks on the
    // inode, even when a WASI dup keeps the shared kernel descriptor open.
    releasePosix: (handle) => {
      const fd = lookupOpenFd(handle)
      if (fd === null) return
      try {
        client.fcntlLockSync(fd, { style: LockStyle.POSIX, type: "unlock" })
      } catch {
        // A closed lane or exited process has already released them in the kernel.
      }
    },
  }
}

function decodeWatchBatch(raw: SerializedGuestWatchBatch): WatchBatch {
  if (raw.kind === WatchBatchKind.overflow) return { kind: WatchBatchKind.overflow, events: [] }
  if (raw.kind === WatchBatchKind.closed) return { kind: WatchBatchKind.closed, events: [] }
  return {
    kind: WatchBatchKind.events,
    events: raw.events.map((event) => ({
      type: event.type,
      id: BigInt(event.id),
      name: event.name,
    })),
  }
}

export function createVfsWatchAdapter(
  client: VfsGuestClient,
  requireOpenFd: (handle: FileHandle) => number | null,
): WatchFileSystem {
  const cells = laneWatchCells(client.view.sab)
  const ctrl = client.view.ctrl
  const ownerEpoch = client.ownerEpoch
  const decoder = new TextDecoder()
  const read = (id: number): WatchBatch => {
    const reply = client.invokeSync(VfsOpcode.WATCH_READ, 0, BigInt(id), 0n, 0n)
    if (reply.errno !== 0) throw new FilesystemError(posixToWasiErrno(reply.errno))
    return decodeWatchBatch(JSON.parse(decoder.decode(reply.payload)))
  }
  const drainEntry = (entry: SerializedGuestWatchEntry): WatchDrainResult["entries"][number] => {
    if (entry.kind !== WatchDrainKind.READ) return { id: entry.id, batch: decodeWatchBatch(entry) }
    try {
      return { id: entry.id, batch: read(entry.id) }
    } catch (error) {
      if (!(error instanceof FilesystemError)) throw error
      return { id: entry.id, errno: error.errno }
    }
  }
  return {
    cells,
    get revoked() {
      return (
        atomicsLoad(ctrl, WORD_OWNER_EPOCH) !== ownerEpoch ||
        atomicsLoad(ctrl, WORD_STATE) === LaneState.OWNER_LOST
      )
    },
    open: (handle, recursive, group) => {
      const fd = requireOpenFd(handle)
      if (fd === null) throw new FilesystemError(8, "Invalid watch directory handle")
      const reply = client.invokeSync(
        VfsOpcode.WATCH_OPEN,
        recursive ? 1 : 0,
        BigInt(fd),
        BigInt(group),
        0n,
      )
      if (reply.errno !== 0) throw new FilesystemError(posixToWasiErrno(reply.errno))
      return Number(reply.res)
    },
    read,
    drain: (group): WatchDrainResult => {
      const reply = client.invokeSync(VfsOpcode.WATCH_DRAIN, 0, BigInt(group), 0n, 0n)
      if (reply.errno !== 0) throw new FilesystemError(posixToWasiErrno(reply.errno))
      const entries = JSON.parse(decoder.decode(reply.payload)) as SerializedGuestWatchEntry[]
      return { more: reply.res === 1n, entries: entries.map(drainEntry) }
    },
    armWatchKick: () => {
      atomicsStore(ctrl, WORD_WATCH_KICK_ARMED, KickFlag.ARMED)
      return () => {
        atomicsStore(ctrl, WORD_WATCH_KICK_ARMED, KickFlag.DISARMED)
      }
    },
    close: (id) => {
      client.invokeSync(VfsOpcode.WATCH_CLOSE, 0, BigInt(id), 0n, 0n)
    },
  }
}

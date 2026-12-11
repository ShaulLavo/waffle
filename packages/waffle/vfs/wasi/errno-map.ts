import {
  FilesystemError,
  TtyDeviceKind,
  type DirectoryEntry as WasiDirectoryEntry,
  type FileStat,
  type TtyDeviceIdentity,
} from "../../core/filesystem.js"
import { encodePathBytes } from "../../core/path-bytes.js"
import {
  FT_CHAR,
  FT_DIR,
  FT_FILE,
  FT_SOCKET,
  FT_SYMLINK,
  FT_UNKNOWN,
} from "../../core/wasi/preview1-flags.js"
import {
  E2BIG,
  EACCES,
  EADDRINUSE,
  EAGAIN,
  EALREADY,
  EBADF,
  EBUSY,
  ECANCELED,
  ECONNREFUSED,
  ECONNRESET,
  EDEADLK,
  EEXIST,
  EFBIG,
  EINTR,
  EINVAL,
  EIO,
  EISCONN,
  EISDIR,
  ELOOP,
  EMFILE,
  EMLINK,
  ENAMETOOLONG,
  ENFILE,
  ENODEV,
  ENOENT,
  ENOEXEC,
  ENOLCK,
  ENOMEM,
  ENOSPC,
  ENOSYS,
  ENOTCAPABLE,
  ENOTCONN,
  ENOTDIR,
  ENOTEMPTY,
  ENOTSOCK,
  ENOTSUP,
  ENOTTY,
  ENXIO,
  EOVERFLOW,
  EPERM,
  EPIPE,
  EPROTOTYPE,
  ERANGE,
  EROFS,
  ESRCH,
  ESTALE,
  ETXTBSY,
  EXDEV,
  SUCCESS,
} from "../../core/control/errno.js"
import { Errno, isVfsErrnoError } from "../errno.js"
import type { DirectoryEntry as VfsDirectoryEntry, NodeKind, PathStat } from "../types.js"
import { NodeKinds } from "../../core/node-kinds.js"

const POSIX_TO_WASI: Readonly<Record<number, number>> = {
  [Errno.EPERM]: EPERM,
  [Errno.ENOENT]: ENOENT,
  [Errno.ESRCH]: ESRCH,
  [Errno.EINTR]: EINTR,
  [Errno.EIO]: EIO,
  [Errno.ENXIO]: ENXIO,
  [Errno.E2BIG]: E2BIG,
  [Errno.ENOEXEC]: ENOEXEC,
  [Errno.EBADF]: EBADF,
  [Errno.EAGAIN]: EAGAIN,
  [Errno.ENOMEM]: ENOMEM,
  [Errno.EACCES]: EACCES,
  [Errno.EBUSY]: EBUSY,
  [Errno.EEXIST]: EEXIST,
  [Errno.EXDEV]: EXDEV,
  [Errno.ENODEV]: ENODEV,
  [Errno.ENOTDIR]: ENOTDIR,
  [Errno.EISDIR]: EISDIR,
  [Errno.EINVAL]: EINVAL,
  [Errno.ENFILE]: ENFILE,
  [Errno.EMFILE]: EMFILE,
  [Errno.ENOTTY]: ENOTTY,
  [Errno.ETXTBSY]: ETXTBSY,
  [Errno.EFBIG]: EFBIG,
  [Errno.ENOSPC]: ENOSPC,
  [Errno.EROFS]: EROFS,
  [Errno.EMLINK]: EMLINK,
  [Errno.EPIPE]: EPIPE,
  [Errno.ERANGE]: ERANGE,
  [Errno.EDEADLK]: EDEADLK,
  [Errno.ENAMETOOLONG]: ENAMETOOLONG,
  [Errno.ENOLCK]: ENOLCK,
  [Errno.ENOSYS]: ENOSYS,
  [Errno.ENOTEMPTY]: ENOTEMPTY,
  [Errno.ELOOP]: ELOOP,
  [Errno.EOVERFLOW]: EOVERFLOW,
  [Errno.ENOTSOCK]: ENOTSOCK,
  [Errno.EPROTOTYPE]: EPROTOTYPE,
  [Errno.ENOTSUP]: ENOTSUP,
  [Errno.EADDRINUSE]: EADDRINUSE,
  [Errno.ECONNRESET]: ECONNRESET,
  [Errno.EISCONN]: EISCONN,
  [Errno.ENOTCONN]: ENOTCONN,
  [Errno.ECONNREFUSED]: ECONNREFUSED,
  [Errno.EALREADY]: EALREADY,
  [Errno.ESTALE]: ESTALE,
  [Errno.ECANCELED]: ECANCELED,
  [Errno.ENOTCAPABLE]: ENOTCAPABLE,
}

/** Convert a Linux POSIX errno from `VfsEngine`/`VfsGuestClient` to its WASI Preview1 errno. */
export function posixToWasiErrno(errno: number): number {
  if (errno === 0) return SUCCESS
  return POSIX_TO_WASI[errno] ?? EIO
}

/** Convert any thrown filesystem or VFS error into a positive WASI Preview1 errno code. */
export function wasiErrnoFromError(error: unknown): number {
  if (error instanceof FilesystemError) return error.errno
  if (isVfsErrnoError(error)) return posixToWasiErrno(error.errno)
  return EIO
}

function vfsKindToWasiKind(kind: NodeKind): FileStat["kind"] {
  if (kind === NodeKinds.DIRECTORY) return "directory"
  if (kind === NodeKinds.SYMLINK) return "symlink"
  if (kind === NodeKinds.SOCKET) return "socket"
  if (kind === NodeKinds.FIFO) return "fifo"
  return "file"
}

function parseTtyDeviceIdentity(stat: PathStat): TtyDeviceIdentity | undefined {
  if (stat.kind !== NodeKinds.DEVICE || !stat.version.content.startsWith("dev:c:")) return undefined
  const tag = stat.version.entry
  if (tag === "dev:ptmx") return { kind: TtyDeviceKind.PTMX }
  if (tag === "dev:tty") return { kind: TtyDeviceKind.TTY }
  if (!tag.startsWith("dev:pts:")) return undefined
  const rest = tag.slice("dev:pts:".length)
  const sep = rest.indexOf(":")
  if (sep <= 0 || sep === rest.length - 1) return undefined
  const slot = Number(rest.slice(0, sep))
  const generation = Number(rest.slice(sep + 1))
  if (
    !Number.isInteger(slot) ||
    slot < 0 ||
    slot >= 64 ||
    !Number.isInteger(generation) ||
    generation <= 0 ||
    generation > 0xffff_ffff
  ) {
    return undefined
  }
  return { kind: TtyDeviceKind.PTS, slot, generation }
}

/** `dev` rides beside the mount-local `ino` so identity checks compare both. */
export function pathStatToFileStat(stat: PathStat): FileStat & { readonly dev: number } {
  const procSelf =
    stat.kind === NodeKinds.SYMLINK && stat.ino === 2n && stat.version.content.startsWith("proc:c:")
  const ttyDevice = parseTtyDeviceIdentity(stat)
  const blocks =
    stat.kind === NodeKinds.FILE && stat.size > 0n ? ((stat.size + 4095n) / 4096n) * 8n : 0n
  return {
    kind: vfsKindToWasiKind(stat.kind),
    dev: Number(stat.dev),
    ino: Number(stat.ino),
    ino64: stat.ino,
    nlink: Number(stat.nlink),
    size: Number(stat.size),
    blocks,
    atime: stat.atimeNs >= 0n ? stat.atimeNs : 0n,
    mtime: stat.mtimeNs >= 0n ? stat.mtimeNs : 0n,
    ctime: stat.ctimeNs >= 0n ? stat.ctimeNs : 0n,
    mode: stat.mode & 0o7777,
    uid: stat.uid,
    gid: stat.gid,
    ...(procSelf ? { procSelf: true as const } : {}),
    ...(ttyDevice ? { ttyDevice } : {}),
    ...(stat.rdev === undefined ? {} : { rdev: stat.rdev }),
  }
}

/** A dirent's filetype byte. Preview 1 has no FIFO filetype, so a FIFO's dirent is `UNKNOWN`, as
 * its filestat is: wasi-libc's readdir then stats the entry and reports `DT_FIFO` from the
 * extended filestat. A socket's is `SOCKET_STREAM`, which libc reports as `DT_SOCK`. Every devfs
 * device is a character device, as on Linux. */
function wasiFileTypeByte(kind: NodeKind): number {
  if (kind === NodeKinds.DEVICE) return FT_CHAR
  if (kind === NodeKinds.DIRECTORY) return FT_DIR
  if (kind === NodeKinds.SYMLINK) return FT_SYMLINK
  if (kind === NodeKinds.SOCKET) return FT_SOCKET
  if (kind === NodeKinds.FIFO) return FT_UNKNOWN
  return FT_FILE
}

/** One `fd_readdir` record: a 24-byte header, then the name bytes. */
export interface WasiDirent {
  readonly cookie: bigint
  readonly ino: bigint
  readonly kind: NodeKind
  readonly nameBytes: Uint8Array
}

export function toWasiDirent(cookie: bigint, entry: VfsDirectoryEntry): WasiDirent {
  return { cookie, ino: entry.ino, kind: entry.kind, nameBytes: entry.name }
}

/** Encode records into at most `byteLength` bytes of WASI Preview1 `fd_readdir` output; the last
 * record may be cut short, which tells the guest to ask again from the previous cookie. */
export function encodeWasiDirents(records: readonly WasiDirent[], byteLength: number): Uint8Array {
  let total = 0
  for (const rec of records) total += 24 + rec.nameBytes.byteLength
  const out = new Uint8Array(Math.max(0, Math.min(byteLength, total)))
  const view = new DataView(out.buffer)
  let off = 0
  for (const rec of records) {
    if (off >= out.byteLength) break
    off = writeDirentRecord(out, view, off, rec)
  }
  return out
}

function writeDirentRecord(
  out: Uint8Array,
  view: DataView,
  offset: number,
  rec: WasiDirent,
): number {
  const remaining = out.byteLength - offset
  const headerBuf = remaining < 24 ? new Uint8Array(24) : out
  const headerView = remaining < 24 ? new DataView(headerBuf.buffer) : view
  const start = remaining < 24 ? 0 : offset
  headerView.setBigUint64(start, rec.cookie, true)
  headerView.setBigUint64(start + 8, rec.ino, true)
  headerView.setUint32(start + 16, rec.nameBytes.byteLength, true)
  headerView.setUint8(start + 20, wasiFileTypeByte(rec.kind))
  if (remaining < 24) {
    out.set(headerBuf.subarray(0, remaining), offset)
    return out.byteLength
  }
  const bodyStart = offset + 24
  const take = Math.min(rec.nameBytes.byteLength, out.byteLength - bodyStart)
  out.set(
    take === rec.nameBytes.byteLength ? rec.nameBytes : rec.nameBytes.subarray(0, take),
    bodyStart,
  )
  return bodyStart + take
}

export function vfsEntriesToWasi(
  entries: readonly VfsDirectoryEntry[],
  decodeName: (bytes: Uint8Array) => string,
): WasiDirectoryEntry[] {
  return entries.map((entry) => ({
    name: decodeName(entry.name),
    ino: Number(entry.ino),
    kind: vfsKindToWasiKind(entry.kind),
  }))
}

export function encodeProbePayload(paths: readonly string[]): Uint8Array {
  const encoded = paths.map((p) => encodePathBytes(p))
  let total = 2
  for (const b of encoded) total += 2 + b.byteLength
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  view.setUint16(0, encoded.length, true)
  let off = 2
  for (const b of encoded) {
    view.setUint16(off, b.byteLength, true)
    off += 2
    out.set(b, off)
    off += b.byteLength
  }
  return out
}

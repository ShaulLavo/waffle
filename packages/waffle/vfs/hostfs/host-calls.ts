import { constants, promises as fsp, type BigIntStats } from "node:fs"
import type { FileHandle } from "node:fs/promises"
import { Buffer } from "node:buffer"
import type { HostName } from "./names.js"

// The only module in vfs/hostfs/ that imports `node:fs`. Every call names its host object as a
// directory handle plus one validated component, or as a handle alone, so no function here takes
// a free path string: a path is always `/proc/self/fd/<fd>/<name>` built from a handle the caller
// holds. The mount-time calls (`realpath`, the `/proc` checks and the root open) are the only
// exceptions, and they take the embedder's own path.

/** Linux's `O_PATH`: a handle that names an object without opening it for I/O. */
const O_PATH = 0o10000000
/** Opens never follow a final symlink or acquire a controlling terminal. */
const NO_FOLLOW_NO_TTY = constants.O_NOFOLLOW | constants.O_NOCTTY
/** The one string encoding that maps every byte to a character and back. */
const NAME_BYTES = "latin1"
/** A data open never blocks the kernel thread on a FIFO or device. */
const DATA_OPEN = constants.O_NONBLOCK | constants.O_NOCTTY
/** A create makes a new regular file or fails; it never follows a symlink at the name. */
const CREATE_OPEN = constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW
const NS_PER_SECOND = 1_000_000_000
const MAGIC_DIRECTORY = "/proc/self/fd/"
const FDINFO_DIRECTORY = "/proc/self/fdinfo/"
const MOUNT_ID_FIELD = /^mnt_id:\s*(\d+)$/m
const NS_PER_MS = 1_000_000n

/** What a host handle was opened for. */
export const HandleKind = {
  PATH: "path",
  DATA: "data",
} as const
type HandleKind = (typeof HandleKind)[keyof typeof HandleKind]

/** A host descriptor the driver holds; `/proc/self/fd/<fd>` names it as a magic link. */
export interface HostHandle {
  readonly fd: number
  readonly kind: HandleKind
}

/** An `O_PATH` handle on a directory, symlink or other object. */
export interface PathHandle extends HostHandle {
  readonly kind: typeof HandleKind.PATH
}

/** A handle open for data I/O. */
export interface DataHandle extends HostHandle {
  readonly kind: typeof HandleKind.DATA
}

/** How a data handle may use its file, exactly as a guest description asked. */
export const DataMode = {
  READ: "read",
  WRITE: "write",
  APPEND: "append",
} as const
export type DataMode = (typeof DataMode)[keyof typeof DataMode]

const ACCESS_FLAGS: Readonly<Record<DataMode, number>> = {
  [DataMode.READ]: constants.O_RDONLY,
  [DataMode.WRITE]: constants.O_WRONLY,
  [DataMode.APPEND]: constants.O_WRONLY | constants.O_APPEND,
}

/** The host `stat` fields the driver uses, as exact integers. */
export interface HostStat {
  readonly dev: bigint
  readonly ino: bigint
  readonly mode: number
  readonly nlink: bigint
  readonly uid: number
  readonly gid: number
  readonly rdev: bigint
  readonly size: bigint
  readonly blocks: bigint
  readonly atimeNs: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  /** When the inode was made, or 0 on a filesystem that does not record it. */
  readonly birthtimeNs: bigint
}

/** A `/proc` path checked at mount. */
export type ProcPath = "/proc" | "/proc/self/fd"

/**
 * Every host call the driver makes. Production resolves `nodeHostCalls` once; tests wrap it to
 * pause, fail or rewrite any call.
 */
export interface HostCalls {
  readonly platform: string
  /** The Node process's own ids, for the owner map. */
  readonly processIds: { readonly uid: number; readonly gid: number }
  /** The wall clock, in nanoseconds since the epoch. */
  now(): bigint
  realpath(path: string): Promise<string>
  statfsProc(path: ProcPath): Promise<bigint>
  openRoot(realPath: string): Promise<PathHandle>
  /** `stat` through the root's magic link, which follows it to the object. */
  statMagic(handle: PathHandle): Promise<HostStat>
  openPath(dir: PathHandle, name: HostName): Promise<PathHandle>
  lstat(dir: PathHandle, name: HostName): Promise<HostStat>
  readlink(dir: PathHandle, name: HostName): Promise<Uint8Array>
  /**
   * Call `onName` with each name in `dir` as it is read, `.` and `..` excluded, through a
   * separate readable descriptor. A throw from `onName` stops the read and closes it.
   */
  readdir(dir: PathHandle, onName: (name: Uint8Array) => void): Promise<void>
  fstat(handle: HostHandle): Promise<HostStat>
  mountId(handle: HostHandle): Promise<bigint>
  statfsType(handle: HostHandle): Promise<bigint>
  /**
   * Open the object a handle names, through its magic link. Data opens never go by name: the
   * driver checks the object's identity and mount on an `O_PATH` handle first, so a FIFO or device
   * a host process swaps in is never opened for data. It is also the only way to reach a file
   * with no name left, through a data handle it already has.
   */
  reopenData(handle: HostHandle, mode: DataMode): Promise<DataHandle>
  /** Create a regular file `name`, open for reading and writing, failing if anything is there. */
  create(dir: PathHandle, name: HostName, mode: number): Promise<DataHandle>
  read(handle: DataHandle, into: Uint8Array, position: bigint): Promise<number>
  /** Write at `position`, or at the end of an append handle when it is `undefined`. */
  write(handle: DataHandle, bytes: Uint8Array, position: bigint | undefined): Promise<number>
  truncate(handle: DataHandle, size: bigint): Promise<void>
  /** `chmod` of the object a handle names; never called on a symlink. */
  chmod(handle: HostHandle, mode: number): Promise<void>
  /** Set the times of the object a handle names; on a symlink's handle, the link's own. */
  utimes(handle: HostHandle, atimeNs: bigint, mtimeNs: bigint): Promise<void>
  mkdir(dir: PathHandle, name: HostName, mode: number): Promise<void>
  symlink(dir: PathHandle, name: HostName, target: Uint8Array): Promise<void>
  link(fromDir: PathHandle, fromName: HostName, toDir: PathHandle, toName: HostName): Promise<void>
  unlink(dir: PathHandle, name: HostName): Promise<void>
  rmdir(dir: PathHandle, name: HostName): Promise<void>
  rename(
    fromDir: PathHandle,
    fromName: HostName,
    toDir: PathHandle,
    toName: HostName,
  ): Promise<void>
  close(handle: HostHandle): Promise<void>
}

const files = new WeakMap<HostHandle, FileHandle>()

function wrap<Kind extends HandleKind>(file: FileHandle, kind: Kind) {
  const handle = Object.freeze({ fd: file.fd, kind })
  files.set(handle, file)
  return handle
}

function fileOf(handle: HostHandle): FileHandle {
  const file = files.get(handle)
  if (!file) throw new Error("Not a host handle opened by this module")
  return file
}

function magicPath(handle: HostHandle): string {
  return `${MAGIC_DIRECTORY}${handle.fd}`
}

function childPath(dir: PathHandle, name: HostName): Buffer {
  return Buffer.concat([Buffer.from(`${magicPath(dir)}/`), name])
}

function toHostStat(stats: BigIntStats): HostStat {
  return {
    dev: stats.dev,
    ino: stats.ino,
    mode: Number(stats.mode),
    nlink: stats.nlink,
    uid: Number(stats.uid),
    gid: Number(stats.gid),
    rdev: stats.rdev,
    size: stats.size,
    blocks: stats.blocks,
    atimeNs: stats.atimeNs,
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
    birthtimeNs: stats.birthtimeNs,
  }
}

async function openPath(dir: PathHandle, name: HostName): Promise<PathHandle> {
  return wrap(await fsp.open(childPath(dir, name), O_PATH | NO_FOLLOW_NO_TTY), HandleKind.PATH)
}

async function readdir(dir: PathHandle, onName: (name: Uint8Array) => void): Promise<void> {
  // Latin-1 maps each byte to one character and back, so raw names survive. Bun's buffer form
  // of `opendir`, like its `withFileTypes` buffer form of `readdir`, returns no names.
  const entries = await fsp.opendir(`${magicPath(dir)}/`, { encoding: NAME_BYTES })
  for await (const entry of entries) onName(Buffer.from(entry.name, NAME_BYTES))
}

/**
 * The host mount `handle` is on. The `fdinfo` read opens a descriptor of its own for the length
 * of the call; the budget does not count it, since each one belongs to a counted handle's call.
 */
async function mountId(handle: HostHandle): Promise<bigint> {
  const info = await fsp.readFile(`${FDINFO_DIRECTORY}${handle.fd}`, "utf8")
  const match = MOUNT_ID_FIELD.exec(info)
  if (!match) throw new Error(`fdinfo for descriptor ${handle.fd} has no mnt_id`)
  return BigInt(match[1]!)
}

/** Node takes times as seconds in a `double`, so a set time today keeps about 0.24 µs. */
function toSeconds(ns: bigint): number {
  return Number(ns) / NS_PER_SECOND
}

async function write(
  handle: DataHandle,
  bytes: Uint8Array,
  position: bigint | undefined,
): Promise<number> {
  const { bytesWritten } = await fileOf(handle).write(bytes, 0, bytes.byteLength, at(position))
  return bytesWritten
}

/**
 * A write position as Node takes it: a `number`, or `null` for the end of an append handle. The
 * engine refuses a write that would end past the largest file size, so every position is exact.
 */
function at(position: bigint | undefined): number | null {
  return position === undefined ? null : Number(position)
}

async function chmod(handle: HostHandle, mode: number): Promise<void> {
  if (handle.kind === HandleKind.DATA) return fileOf(handle).chmod(mode)
  return fsp.chmod(magicPath(handle), mode)
}

async function utimes(handle: HostHandle, atimeNs: bigint, mtimeNs: bigint): Promise<void> {
  if (handle.kind === HandleKind.DATA) {
    return fileOf(handle).utimes(toSeconds(atimeNs), toSeconds(mtimeNs))
  }
  return fsp.utimes(magicPath(handle), toSeconds(atimeNs), toSeconds(mtimeNs))
}

async function read(handle: DataHandle, into: Uint8Array, position: bigint): Promise<number> {
  const { bytesRead } = await fileOf(handle).read(into, 0, into.byteLength, position)
  return bytesRead
}

/** The production host calls, on `node:fs`. */
export const nodeHostCalls: HostCalls = {
  platform: process.platform,
  processIds: { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
  now: () => BigInt(Date.now()) * NS_PER_MS,
  realpath: (path) => fsp.realpath(path),
  statfsProc: async (path) => (await fsp.statfs(path, { bigint: true })).type,
  openRoot: async (realPath) =>
    wrap(
      await fsp.open(realPath, O_PATH | constants.O_DIRECTORY | NO_FOLLOW_NO_TTY),
      HandleKind.PATH,
    ),
  statMagic: async (handle) => toHostStat(await fsp.stat(magicPath(handle), { bigint: true })),
  openPath,
  lstat: async (dir, name) => toHostStat(await fsp.lstat(childPath(dir, name), { bigint: true })),
  readlink: (dir, name) => fsp.readlink(childPath(dir, name), { encoding: "buffer" }),
  readdir,
  fstat: async (handle) => toHostStat(await fileOf(handle).stat({ bigint: true })),
  mountId,
  statfsType: async (handle) => (await fsp.statfs(magicPath(handle), { bigint: true })).type,
  // A magic link fails `O_NOFOLLOW` with ELOOP, so this one open follows it, as gVisor's does.
  reopenData: async (handle, mode) =>
    wrap(await fsp.open(magicPath(handle), ACCESS_FLAGS[mode] | DATA_OPEN), HandleKind.DATA),
  create: async (dir, name, mode) =>
    wrap(await fsp.open(childPath(dir, name), CREATE_OPEN | DATA_OPEN, mode), HandleKind.DATA),
  read,
  write,
  truncate: (handle, size) => fileOf(handle).truncate(Number(size)),
  chmod,
  utimes,
  mkdir: (dir, name, mode) => fsp.mkdir(childPath(dir, name), { mode }),
  symlink: (dir, name, target) => fsp.symlink(Buffer.from(target), childPath(dir, name)),
  link: (fromDir, fromName, toDir, toName) =>
    fsp.link(childPath(fromDir, fromName), childPath(toDir, toName)),
  unlink: (dir, name) => fsp.unlink(childPath(dir, name)),
  rmdir: (dir, name) => fsp.rmdir(childPath(dir, name)),
  rename: (fromDir, fromName, toDir, toName) =>
    fsp.rename(childPath(fromDir, fromName), childPath(toDir, toName)),
  close: async (handle) => {
    await fileOf(handle).close()
    files.delete(handle)
  },
}

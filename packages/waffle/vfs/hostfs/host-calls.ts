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
const DATA_READ = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY
const MAGIC_DIRECTORY = "/proc/self/fd/"
const FDINFO_DIRECTORY = "/proc/self/fdinfo/"
const MOUNT_ID_FIELD = /^mnt_id:\s*(\d+)$/m
const NS_PER_MS = 1_000_000n

/** A host descriptor the driver holds. `path` names it as a magic link. */
export interface HostHandle {
  readonly fd: number
}

/** An `O_PATH` handle on a directory, symlink or other object. */
export interface PathHandle extends HostHandle {
  readonly kind: "path"
}

/** A handle open for reading data. */
export interface DataHandle extends HostHandle {
  readonly kind: "data"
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
   * Open the object an `O_PATH` handle names for reading, through its magic link. Data opens
   * never go by name: the driver checks the object's identity and mount on the `O_PATH` handle
   * first, so a FIFO or device a host process swaps in is never opened for data.
   */
  reopenRead(handle: PathHandle): Promise<DataHandle>
  read(handle: DataHandle, into: Uint8Array, position: bigint): Promise<number>
  close(handle: HostHandle): Promise<void>
}

const files = new WeakMap<HostHandle, FileHandle>()

function wrap<Kind extends "path" | "data">(file: FileHandle, kind: Kind) {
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
  }
}

async function openPath(dir: PathHandle, name: HostName): Promise<PathHandle> {
  return wrap(await fsp.open(childPath(dir, name), O_PATH | NO_FOLLOW_NO_TTY), "path")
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
    wrap(await fsp.open(realPath, O_PATH | constants.O_DIRECTORY | NO_FOLLOW_NO_TTY), "path"),
  statMagic: async (handle) => toHostStat(await fsp.stat(magicPath(handle), { bigint: true })),
  openPath,
  lstat: async (dir, name) => toHostStat(await fsp.lstat(childPath(dir, name), { bigint: true })),
  readlink: (dir, name) => fsp.readlink(childPath(dir, name), { encoding: "buffer" }),
  readdir,
  fstat: async (handle) => toHostStat(await fileOf(handle).stat({ bigint: true })),
  mountId,
  statfsType: async (handle) => (await fsp.statfs(magicPath(handle), { bigint: true })).type,
  // A magic link fails `O_NOFOLLOW` with ELOOP, so this one open follows it, as gVisor's does.
  reopenRead: async (handle) => wrap(await fsp.open(magicPath(handle), DATA_READ), "data"),
  read,
  close: async (handle) => {
    await fileOf(handle).close()
    files.delete(handle)
  },
}

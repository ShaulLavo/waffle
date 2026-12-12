import { objectFreeze } from "../proc/intrinsics/core.js"
import { NodeKinds } from "./node-kinds.js"
import type { SeekWhence } from "./seek-whence.js"
import type { SyntheticFileName } from "./synthetic-files.js"
import { SLOT_CLOSED, type SlotClosed } from "./slot-closed.js"
export class FilesystemError extends Error {
  constructor(
    public errno: number,
    message = `filesystem errno ${errno}`,
  ) {
    super(message)
  }
}

/** Opaque filesystem-owned identity. Open handles remain valid across rename and unlink. */
export type FileHandle = number
/** What `FileSystem.probe` looks for: a regular file or a directory. */
export type ProbeKind = "file" | "directory"
/** Most pathnames one `probe` call looks up. */
export const PROBE_PATH_LIMIT = 64
export interface FilePermissions {
  mode: number
  modeSupported: number
  access: number
  accessSupported: number
}

/** One virtual principal; regular-file execution belongs to the program registry. */
export function permissionsFor(kind: FileStat["kind"], mode: number): FilePermissions {
  const accessSupported = kind === NodeKinds.DIRECTORY ? 7 : 6
  let modeSupported = 0o600
  if (kind === NodeKinds.FILE) modeSupported = 0o777
  if (kind === NodeKinds.DIRECTORY) modeSupported = 0o1777
  return {
    mode,
    modeSupported,
    access: (mode >>> 6) & accessSupported,
    accessSupported,
  }
}

/** File times are unsigned nanoseconds since 1970, as WASI Preview 1 carries them. A number
 * cannot hold them exactly, so the guest-facing filesystem keeps them as bigint. */
export type FileTime = bigint
const NS_PER_MS = 1_000_000n
// Captured at load: guest code shares this realm and may replace the global later.
const bigint = BigInt
// Writes in the same millisecond reuse one bigint instead of allocating two per write.
let lastMs = Number.NaN
let lastTime: FileTime = 0n
/** A whole-millisecond clock reading as a file time. */
function msFileTime(ms: number): FileTime {
  if (ms !== lastMs) {
    lastTime = bigint(ms) * NS_PER_MS
    lastMs = ms
  }
  return lastTime
}
/** The filesystem clock. Like Linux's coarse file-time clock, it has millisecond granularity. */
export function fileTimeNow(): FileTime {
  return msFileTime(Date.now())
}
/** The `kind` of each devfs character device the unified TTY open boundary routes. */
export const TtyDeviceKind = objectFreeze({ PTMX: "ptmx", TTY: "tty", PTS: "pts" })

/** Linux's character device majors (Documentation/admin-guide/devices.txt). */
const DeviceMajor = {
  /** Memory devices: null, zero, full, random, urandom. */
  MEM: 1,
  /** Alternate TTY devices: tty, console, ptmx. */
  TTY_ALT: 5,
  /** Unix98 PTY slaves, `/dev/pts/N`. */
  PTS: 136,
} as const

/** A device number in musl's `dev_t` layout, which libc's `major()` and `minor()` decode. */
function makedev(major: number, minor: number): bigint {
  const high = BigInt(major)
  const low = BigInt(minor)
  return (
    ((high & 0xfffff000n) << 32n) |
    ((high & 0xfffn) << 8n) |
    ((low & 0xffffff00n) << 12n) |
    (low & 0xffn)
  )
}

/**
 * The `st_dev` numbers set aside before vfs/device-ids.ts numbers the filesystem instances. Both
 * are major 0, as Linux numbers the filesystems it makes up itself, so `major()` reads 0 and
 * `minor()` the value.
 */
export const ReservedDevice = objectFreeze({
  /** The files the runtime answers itself: the synthetic `/etc` files and a bare `/dev/null`. */
  RUNTIME: 1,
  /**
   * devfs. Like Linux's devtmpfs it is one filesystem however often it is mounted, so a terminal's
   * descriptor reports it without asking the kernel.
   */
  DEVFS: 2,
})
/** The first device number vfs/device-ids.ts gives a filesystem instance. */
export const FIRST_FILESYSTEM_DEVICE = 3

/** The number each Waffle character device reports in `st_rdev`, as Linux numbers it. */
export const DeviceNumber = objectFreeze({
  NULL: makedev(DeviceMajor.MEM, 3),
  ZERO: makedev(DeviceMajor.MEM, 5),
  FULL: makedev(DeviceMajor.MEM, 7),
  RANDOM: makedev(DeviceMajor.MEM, 8),
  URANDOM: makedev(DeviceMajor.MEM, 9),
  TTY: makedev(DeviceMajor.TTY_ALT, 0),
  /** A terminal with no pseudo-terminal behind it, such as the page's own stdio. */
  CONSOLE: makedev(DeviceMajor.TTY_ALT, 1),
  PTMX: makedev(DeviceMajor.TTY_ALT, 2),
})

/** `/dev/pts/N`'s device number. */
export function ptsDeviceNumber(index: number): bigint {
  return makedev(DeviceMajor.PTS, index)
}

/** Checked devfs character-device identity routed through the unified TTY open boundary. */
export type TtyDeviceIdentity =
  | { readonly kind: typeof TtyDeviceKind.PTMX }
  | { readonly kind: typeof TtyDeviceKind.TTY }
  | { readonly kind: typeof TtyDeviceKind.PTS; readonly slot: number; readonly generation: number }

export interface FileStat {
  kind: "file" | "directory" | "socket" | "symlink" | "fifo"
  /** The filesystem holding the inode (`st_dev`); see docs/host-abi.md, "File identity". */
  dev: number
  ino: number
  /** Exact 64-bit unsigned inode number when `ino` may exceed `Number.MAX_SAFE_INTEGER`. */
  readonly ino64?: bigint
  nlink: number
  size: number
  atime: FileTime
  mtime: FileTime
  ctime: FileTime
  /** Absent means unsupported, not mode zero. */
  mode?: number
  /** The inode's owner. Absent when the filesystem records no ownership. */
  uid?: number
  gid?: number
  /** Allocated 512-byte blocks. Absent when the filesystem does not report block counts. */
  readonly blocks?: bigint
  /** True only for procfs's own `/proc/self` symlink, never a user symlink. */
  readonly procSelf?: true
  /** Checked devfs TTY device identity (`ptmx`, `tty`, or generation-bound `pts`). */
  readonly ttyDevice?: TtyDeviceIdentity
  /**
   * A character device's number in musl's `dev_t` layout (`st_rdev`); absent for anything else.
   * Its presence is what makes the stat a character device, such as devfs's `null`, `zero` and
   * `urandom` or a TTY: the `kind` stays `"file"`, since a device is read and written as one.
   */
  readonly rdev?: bigint
}
export interface RetainIntent {
  /**
   * The access the new open description asks for. `Wasi` does not check it: the filesystem's open
   * must refuse an access the caller lacks itself, with `EROFS` on a read-only mount and `EACCES`
   * when the inode's mode refuses it, as Linux's `may_open` does.
   */
  readonly access?: "read" | "write" | "readwrite"
  readonly append?: boolean
  readonly sync?: boolean
  readonly nonblock?: boolean
  /**
   * `O_TRUNC`: the open empties the inode if it is a regular file, after checking write permission
   * as Linux does, and leaves any other kind, such as a device or FIFO, untouched.
   */
  readonly truncate?: boolean
  /** WASI `path_open` rights; a kernel-backed filesystem authorizes them against the authority
   * directory's grant and sets them as the new descriptor's grant. */
  readonly grant?: WasiOpenRequest
}
/** The rights a WASI `path_open` asks for. */
export interface WasiGrantRequest {
  readonly base: bigint
  readonly inheriting: bigint
  /** The WASI directory descriptor's handle whose grant authorizes the open (the root preopen's
   * for `AT_FDCWD`); a kernel-backed filesystem refuses an open without one. */
  readonly authority?: FileHandle
}
/** Per-descriptor attributes committed with a WASI open, separate from shared status flags. */
export interface WasiOpenRequest extends WasiGrantRequest {
  readonly cloexec?: boolean
}
/**
 * How `create` opens a file. `truncate` empties a file that already existed; a new one is empty.
 * `follow: false` refuses a symbolic link at the final component, as `O_NOFOLLOW` does.
 */
export interface CreateIntent extends RetainIntent {
  readonly follow?: boolean
}
export interface DirectoryEntry {
  name: string
  ino: number
  kind: FileStat["kind"]
}
export interface SocketBinding {
  readonly node: FileHandle
  readonly parent: FileHandle
  readonly ino: number
  readonly parentIno: number
  readonly mountKey?: number
}
export interface ResolvedPath {
  parent: FileHandle | undefined
  name: string
  node: FileHandle | undefined
  trailingSlash: boolean
}
/**
 * What an embedder's `FileSystem.resolve()` returns. `trailingSlash` must be the literal `true`
 * (the path ended in `/`) or `false`; core reads it as `unknown` until `resolvePath`
 * (core/embedder-paths.ts) captures it.
 */
interface EmbedderResolvedPath extends Omit<ResolvedPath, "trailingSlash"> {
  readonly trailingSlash: unknown
}
export interface CooperativeResolveOptions {
  readonly expectedAlias: number | null
  /** The root has a machine ID, so it serves `/etc/machine-id` (core/synthetic-files.ts). */
  readonly machineId: boolean
}
export type CooperativePath =
  | (ResolvedPath & { readonly kind: "inode" })
  | { readonly kind: "alias"; readonly logical: number }
  | { readonly kind: "null" }
  | { readonly kind: "synthetic-file"; readonly file: SyntheticFileName }
  | {
      readonly kind: "tty-device"
      readonly device: TtyDeviceIdentity
      readonly mode?: number
    }
export interface CooperativePathLease {
  readonly result: CooperativePath
  release(): void
}

/** Adopt final handles before discarding the previous owner's lookup result. */
export function retainCooperativePath(
  fs: Pick<FileSystem, "retain" | "release">,
  result: CooperativePath,
): CooperativePathLease {
  if (result.kind !== "inode") return { result, release() {} }
  const held: FileHandle[] = []
  const release = () => {
    for (const handle of held.splice(0)) fs.release(handle)
  }
  try {
    for (const handle of [result.parent, result.node]) {
      if (handle === undefined || held.includes(handle)) continue
      fs.retain(handle)
      held.push(handle)
    }
    return { result, release }
  } catch (error) {
    release()
    throw error
  }
}

/** Machine-wide values fixed at filesystem kernel startup. */
export interface KernelSystemInfo {
  readonly cpus: number
  readonly release: string
}

/** Synchronous preview1 boundary; a worker-backed client can implement the same operations.
 * Path/status operations use positive WASI errno; I/O uses byte counts or negative errno.
 * No tree nodes or owned file buffers cross this interface.
 */
export interface FileSystem {
  /**
   * A directory handle for preopen `path`. Without `fd` it is the filesystem's own cached handle.
   * With `fd`, the guest's preopen number, a filesystem that numbers with the kernel opens a new
   * slot at the lowest free fd from `fd` and keeps no reference of its own: the caller's retain is
   * the first, and the guest's close of that number closes the slot.
   */
  preopen(path: string, fd?: number): FileHandle
  /** True iff `handle` opens the active filesystem root (`/`), without opening a new kernel fd. */
  isRootDirectory?(handle: FileHandle): boolean
  /**
   * One retain/release pair per open description; duplicates share that lifetime. Returns the
   * handle the new reference owns: `handle`, or a new one when the open needs its own description.
   * With an `intent`, this is an open: throw a `FilesystemError` for an access the caller lacks
   * (`EROFS` on a read-only mount, `EACCES` from the inode's mode), because `Wasi` does not check
   * it and `permissions` does not gate opens.
   */
  retain(handle: FileHandle, intent?: RetainIntent): FileHandle
  /**
   * Reopen an open file handle as a fresh independent OFD on the same inode (cursor at 0). It is a
   * fresh open of the inode: refuse an access the caller lacks as `retain` does, whatever access
   * the source description has.
   */
  reopen?(handle: FileHandle, intent?: RetainIntent): FileHandle
  /**
   * Open an end of the FIFO `handle` names, a lookup this call consumes, with exactly `intent`'s
   * access: the kernel parks the open until a partner arrives when POSIX says so, and returns the
   * kernel slot it installed, which the descriptor table adopts as a relayed pipe end. Only a
   * filesystem whose kernel holds FIFO ends has it. `control` is the lane's blocking-wait hooks, as
   * a lock wait takes them: a pending signal cancels a parked open (`EINTR`), and a job stop
   * cancels it and runs it again once the process continues.
   */
  openFifo?(handle: FileHandle, intent: RetainIntent, control?: LockWaitControl): number
  release(handle: FileHandle): void
  /** `rooted` resolves in the guest's root namespace, as Linux does: an absolute link target
   * restarts at the filesystem root and `..` climbs above `directory`, stopping at the root.
   * Without it a lookup stays beneath `directory` and an escape is EPERM. */
  resolve(
    directory: FileHandle,
    path: string,
    followFinal?: boolean,
    rooted?: boolean,
  ): EmbedderResolvedPath | number
  /** Single guarded lookup. Returned inode handles are held until release. */
  resolveCooperative?(
    directory: FileHandle,
    path: string,
    followFinal: boolean,
    options: CooperativeResolveOptions,
  ): CooperativePathLease | number
  /** realpath(3) in one lookup: `path` from `directory` with every link followed. Rooted, an
   * absolute path from the root; otherwise relative to `directory` ("." for itself). Positive
   * WASI errno on failure. */
  realpath(directory: FileHandle, path: string, rooted?: boolean): string | number
  /** The index of the first of `paths` that names a `kind` node, each looked up from `directory`
   * with every link followed (a stat with the follow flag), or -1 when none does. A path that
   * fails to resolve does not match. A bad `directory` throws a FilesystemError. */
  probe(directory: FileHandle, paths: readonly string[], kind: ProbeKind, rooted?: boolean): number
  symlink(path: ResolvedPath, target: string): number
  readlink(handle: FileHandle): string
  stat(handle: FileHandle): FileStat
  /** Supported clear bits deny access; unsupported bits carry no answer. */
  permissions?(handle: FileHandle): FilePermissions | undefined
  /** Effective permission check relative to `directory` (`F_OK`/`R_OK`/`W_OK`/`X_OK`). */
  access?(
    directory: FileHandle,
    path: string,
    amode: number,
    follow?: boolean,
    rooted?: boolean,
  ): { readonly errno: number; readonly isDirectory?: boolean }
  /** Change an inode's permission bits. Zero on success, positive WASI errno on failure. */
  setMode?(handle: FileHandle, mode: number): number
  /** Host CPU count and kernel release, or a positive WASI errno. */
  systemInfo?(): KernelSystemInfo | number
  /** POSIX `umask`: set the calling process's file-creation mask and return the previous one.
   * Absent means the filesystem keeps no mask. */
  umask?(mask: number): number
  /** Reserved directory handle naming the process's kernel working directory (`AT_FDCWD`). */
  readonly cwdHandle?: FileHandle
  /** Change the calling process's kernel working directory. Zero on success, positive WASI errno on failure. */
  chdir?(path: string): number
  /** Change the calling process's kernel working directory to an open directory handle. Zero on success, positive WASI errno on failure. */
  fchdir?(handle: FileHandle): number
  /** Read the calling process's canonical kernel working directory, or a positive WASI errno (e.g. ENOENT). */
  getcwd?(): string | number
  /** Bytes transferred, or negative WASI errno; omitting `offset` uses the open file cursor. */
  read(handle: FileHandle, chunks: readonly Uint8Array[], offset?: number): number
  /** Bytes transferred, or negative WASI errno; omitting `offset` uses the open file cursor. */
  write(handle: FileHandle, chunks: readonly Uint8Array[], offset?: number): number
  /** Move or query the open file cursor. Throws FilesystemError on failure. */
  seek(handle: FileHandle, offset: bigint, whence: SeekWhence): bigint
  /** Read live open-file-description flags (`FDFLAG_APPEND | FDFLAG_NONBLOCK`), or `undefined` if unmanaged. */
  getFileFlags?(handle: FileHandle): number | undefined
  /** Update live open-file-description flags (`FDFLAG_APPEND | FDFLAG_NONBLOCK`). Zero on success, positive WASI errno on failure. */
  setFileFlags?(handle: FileHandle, flags: number): number
  /** Select EOF and write all chunks atomically. Success includes the resulting description offset;
   * failure is negative WASI errno. A partial write reports only its committed bytes and offset. */
  append(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
  ): { written: number; offset: number } | number
  /** Zero on success, positive WASI errno on failure. */
  resize(handle: FileHandle, size: bigint, truncate: boolean): number
  /**
   * Set the size of the regular file behind open handle `handle` as `truncate(2)` of a name for it
   * (`/proc/self/fd/N`) does: a directory is EISDIR and any other non-regular file EINVAL, then the
   * inode's write permission decides, not the handle's access. No descriptor is opened or closed,
   * so the caller's record locks stay. Zero on success, positive WASI errno on failure.
   */
  truncateInode(handle: FileHandle, size: bigint): number
  /** Set each given time; null leaves it alone. Any change also sets ctime to now.
   * Zero on success, positive WASI errno on failure. */
  setTimes(handle: FileHandle, atime: FileTime | null, mtime: FileTime | null): number
  /** Explicit durability barrier; pure-memory filesystems need no storage work. */
  sync?(handle: FileHandle): number
  /** Throws FilesystemError for mode denial and other filesystem failures. */
  readdir(handle: FileHandle): DirectoryEntry[]
  /** Preview1 bytes after cookie, bounded by unsigned 32-bit byteLength, including a partial dirent. */
  readdirPage(handle: FileHandle, cookie: bigint, byteLength: number): Uint8Array
  /** Atomically create at parent/name; exclusive rejects existing entries. Nonexclusive file
   * creation opens the current entry, even if it appeared after resolve. A file is opened in the
   * same step with `intent`'s access and flags (read-write without one), and its later retain only
   * counts a reference. That one open is the access decision: it checks an existing file's mode,
   * gives a file it created the access it asked for, and truncates only an existing file.
   * `mode` is the permission bits the caller asked for; the filesystem applies the process umask
   * when it creates the entry. Without one, a file asks 0600 and a directory 0700, as Preview 1
   * creation carries no mode. */
  create(
    path: ResolvedPath,
    kind: "file" | "directory" | "socket",
    exclusive?: boolean,
    intent?: CreateIntent,
    mode?: number,
  ): FileHandle | { error: number }
  /** POSIX `mkfifo` at `path`, whose entry is missing: `mode` is the permission bits the caller
   * asked for, under the process umask. Returns a WASI errno. */
  createFifo(path: ResolvedPath, mode: number): number
  bindSocket(parent: FileHandle, name: string, lease: number): SocketBinding | { error: number }
  unbindSocket(binding: SocketBinding, name: string, lease: number, unlink: boolean): number
  connectSocket(directory: FileHandle, path: string): { ino: number } | { error: number }
  link(from: ResolvedPath, to: ResolvedPath): number
  removePath(path: ResolvedPath, directory: boolean): number
  rename(from: ResolvedPath, to: ResolvedPath): number
  /** Synchronous committed-watch subscriptions for guest imports; absent means ENOTSUP. */
  readonly watches?: WatchFileSystem
  /** Advisory whole-file (flock) and byte-range (fcntl) locks; absent means ENOTSUP. */
  readonly locks?: FileLockSystem
  /** Kernel descriptor slot-cache validation and fd control (`dup`/`dup2`/`cloexec`/rights). */
  readonly descriptorControl?: DescriptorControl
  /** Stable 32-char lowercase hex machine identifier served as synthetic `/etc/machine-id`. */
  readonly machineId?: string
}

/** Lock-free kernel slot snapshot used by `DescriptorTable` to validate cached bindings. */
export interface SlotCacheSnapshot {
  readonly generation: number
  readonly descId: number
  readonly slotIncarnation: number
  readonly slotKind?: number
  readonly endpointId?: number
  readonly cloexec: boolean
  readonly nonBlock?: boolean
  /** The kernel published the slot's socket endpoint as a datagram socket. */
  readonly datagram?: boolean
  readonly access: number
}

/** A WASI right kernel requests run under: `handle`'s slot must hold every bit of `right`, or
 * with `anyOf` at least one. */
export interface GrantRightCheck {
  readonly handle: FileHandle
  readonly right: bigint
  readonly anyOf?: boolean
}

/** Slot generations around one flag change; the change touched no grant. */
interface SlotGenerationStep {
  readonly before: number
  readonly after: number
}

/** The kernel's exact WASI grant for one slot, valid only for slot generation `generation`. */
export interface SlotGrantView {
  readonly generation: number
  /** The open description the slot names. */
  readonly descId: number
  readonly slotIncarnation: number
  readonly cloexec: boolean
  /** The slot's socket endpoint is a datagram socket; false for every other kind. */
  readonly datagram: boolean
  /** The slot's direct-plane access bits at `generation`. */
  readonly access: number
  readonly rightsBase: bigint
  readonly rightsInheriting: bigint
  readonly preopen?: string
}

/**
 * The ring reference a pipe end holds: the pipe, by its stable id, and the process's ring of it
 * (slot and incarnation) that the end reads or writes. A lane that installs a pipe end names it,
 * so the kernel can serve the end to a lane that cannot map the ring and release the reference
 * when the process's last slot of the end closes.
 */
export interface PipeRing {
  readonly pipeId: string
  readonly pid: number
  readonly slot: number
  readonly incarnation: number
  /** The pipe's ring changes notify the installing process's directory wake word. */
  readonly directoryWake: boolean
}

/**
 * The kernel slot a stream without its own kernel handle is installed as: a pipe end, a terminal
 * endpoint or a device (`slotKind` is the fs kernel's `SlotKind`).
 */
export interface KernelEndpoint {
  readonly slotKind: number
  /** The terminal endpoint or device kind; `0` for a pipe end, whose id the kernel allocates. */
  readonly endpointId: number
  /** A pipe's write end or a terminal pair's slave. */
  readonly secondary: boolean
  /** A terminal opened through `/dev/tty`, whose `fstat` names that device in every lane. */
  readonly viaCtty?: boolean
  /** A pipe end's ring. */
  readonly ring?: PipeRing
  /**
   * The kernel holds this endpoint's reference for the process now (a pipe end's ring, or a
   * terminal endpoint's hold): the endpoint's own close no longer releases it, and the returned
   * function does, once, when the kernel says the closing lane releases it.
   */
  hold?(): () => void
  /**
   * A synthetic file's cursor, moved to a shared cell `allocate` makes so the kernel can reach it
   * for another lane of the process. A lane that publishes cursors (`CursorPublisher`) shares it
   * on install.
   */
  shareCursor?(allocate: (bytes: number) => SharedArrayBuffer): SharedArrayBuffer
}

/**
 * Where a lane publishes synthetic files' shared cursors for the kernel to map. The page serves
 * published cursors to the kernel as it serves pipe rings.
 */
export interface CursorPublisher {
  /** Publish `cursor` before its slot is installed, and return the id it is published under. */
  post(cursor: SharedArrayBuffer): string
  /** The kernel refused the slot cursor `id` was posted for: nothing will relay it. */
  withdraw(id: string): void
}

/** A slot a table adopts: its binding and what the kernel says the slot holds. */
export interface AdoptedSlot {
  readonly binding: KernelBinding
  /** The fs kernel's `SlotKind`. */
  readonly slotKind: number
  readonly endpointId: number
  readonly directory: boolean
  readonly append: boolean
  /** The kernel serves the endpoint through a relay, never a direct mapping. */
  readonly relay: boolean
  /**
   * A relayed pipe's ring notifies the process directory's wake word, which every lane of the
   * process can wait on. Otherwise it notifies a word only the pipe's own mapping reaches.
   */
  readonly directoryWake: boolean
  /** A terminal description opened through `/dev/tty` (`KernelEndpoint.viaCtty`). */
  readonly viaCtty: boolean
  /**
   * Only the kernel serves the endpoint, to every lane (a FIFO end): its status flags
   * (`O_NONBLOCK`) are the kernel description's.
   */
  readonly kernelStatus: boolean
}

/** Handle + kernel fd identity bound to one `DescriptorTable` entry. */
export interface KernelBinding {
  readonly handle: FileHandle
  readonly kernelFd: number
  readonly snapshot: SlotCacheSnapshot | undefined
  /** The slot's exact grant as the operation that created it reported, when it did. */
  readonly grant?: SlotGrantView
}

/**
 * Kernel descriptor-control bridge exposed by a kernel-backed `FileSystem`.
 * Each filesystem binding in `DescriptorTable` owns a dedicated `FileHandle` backed by its own
 * kernel fd, so validation, I/O, path operations, locks, transfer, and close all act on one slot.
 */
export interface DescriptorControl {
  /** Inspect an open `FileHandle`, or `undefined` if unmanaged. */
  inspectHandle(handle: FileHandle): KernelBinding | undefined
  /**
   * Run `run` with the kernel requests it makes authorized under `checks` (at most two): the kernel
   * checks each against the exact grant of its handle's slot when each request starts.
   */
  withGrantRights<T>(checks: readonly GrantRightCheck[], run: () => T): T
  /**
   * Run guest call `call` with `args`, again from the start while another image of the process
   * replaced a descriptor it named before any of its kernel requests changed state.
   */
  rerunReplaced<Args extends unknown[], Result>(call: (args: Args) => Result, args: Args): Result
  /** Increment `handle`'s refcount to preserve its kernel slot across transactional rollback. */
  retainHandle(handle: FileHandle): void
  /** Decrement `handle`'s refcount and close its kernel fd (guarded by its slot incarnation) at 0. */
  releaseHandle(handle: FileHandle): void
  /** `releaseHandle` each of `handles`, closing the kernel slots they free in one kernel call. */
  releaseHandles(handles: readonly FileHandle[]): void
  /**
   * Duplicate `srcHandle`'s kernel fd to the lowest free fd at or above `minFd` (default `0`), into
   * a new owned `FileHandle`. Negative = -WASI errno.
   */
  dupHandle(
    srcHandle: FileHandle,
    cloexec: boolean,
    options?: {
      readonly expectedSrcIncarnation?: number
      readonly attenuateWasiRights?: bigint
      readonly minFd?: number
    },
  ): KernelBinding | number
  /**
   * Place `srcHandle`'s slot at fd `target`, replacing any slot there (`DUP2`). A copy binds a new
   * owned `FileHandle`; `move` closes the source slot in the same kernel turn and re-points
   * `srcHandle` at `target`. `replaced`, the handle bound to the slot `target` held, is forgotten
   * without a close. Negative = -WASI errno.
   */
  placeHandle(
    srcHandle: FileHandle,
    target: number,
    options: {
      readonly cloexec: boolean
      readonly move: boolean
      readonly replaced?: FileHandle
    },
  ): KernelBinding | number
  /**
   * Install `endpoint` as a new slot with exact grant `grant`, at the lowest free fd or at
   * `targetFd`, and bind it to a fresh owned `FileHandle`. With `vacantOnly` an occupied
   * target returns -EEXIST instead of replacing the slot.
   * Negative = -WASI errno.
   */
  installEndpoint(
    endpoint: KernelEndpoint,
    grant: WasiGrantRequest,
    cloexec: boolean,
    targetFd?: number,
    vacantOnly?: boolean,
  ): KernelBinding | number
  /**
   * Whether kernel slot `fd` is open, read without a kernel call once the kernel has acknowledged
   * the lane's attach; before that, the read first waits for the acknowledgement. That wait is
   * kernel-internal and killable only: `wait`'s fatal signal unwinds it and its job stop parks it
   * until continue. Any other signal stays pending, so no lookup fails with `EINTR`.
   */
  slotOccupied(fd: number, wait?: LockWaitControl): boolean
  /**
   * The guest-numbered fds the kernel may hold a slot at, ascending, read without a kernel call
   * once the kernel has acknowledged the lane's attach, waiting for it as `slotOccupied` does. A
   * superset: confirm each with `slotOccupied` or `adoptSlot`.
   */
  listSlots(wait?: LockWaitControl): readonly number[]
  /**
   * Describe kernel slot `fd` and bind it to a fresh owned `FileHandle`, for a descriptor this
   * table never bound. Negative = -WASI errno.
   */
  adoptSlot(fd: number): AdoptedSlot | number
  /** Close kernel slot `fd`, which no handle here names. False when no slot is open there. */
  closeSlot(fd: number): boolean
  /**
   * Move `handle`'s slot into the runtime band, freeing its descriptor number at once while the
   * handle's other holders (an operation in flight, another table) keep the open file. 0 on
   * success, else -WASI errno.
   */
  parkHandle(handle: FileHandle): number
  /** Keep fd `fd` out of the kernel's allocator for the process's lifetime. WASI errno, 0 on success. */
  reserveFd(fd: number): number
  /**
   * Install both ends of a new pipe, read end first, or neither, with WASI grant bases `readBase`
   * and `writeBase`, each bound to a fresh owned `FileHandle`. Negative = -WASI errno.
   */
  installPipe(
    readBase: bigint,
    writeBase: bigint,
    cloexec: boolean,
    ends?: readonly [KernelEndpoint, KernelEndpoint],
  ): readonly [KernelBinding, KernelBinding] | number
  /** Adopt an already-installed kernel fd into a fresh owned `FileHandle` (e.g. fork child mode). */
  adoptKernelFd?(kernelFd: number, nodeKind: FileStat["kind"]): KernelBinding
  /** Forget a `FileHandle` locally without closing its kernel fd (used after fork child exit). */
  discardHandle?(handle: FileHandle): void
  /** A Phase 1 fork child starts in this realm: what the runtime opens from here on is the child's. */
  enterForkChild?(): void
  /** The fork child exited: forget what the runtime opened in it, whose slots died with the child. */
  exitForkChild?(): void
  /** Kernel slot `kernelFd`'s seqlock generation, or `undefined` without a slot table. */
  slotGeneration(kernelFd: number): number | undefined
  /** Whether this realm can block on the control's lane, as every kernel slot call does. */
  canBlock(): boolean
  /** Lock-free slot read: snapshot when open, `"closed"` when cleared on an active lane, `undefined` when unattached/revoked. */
  readSlot(handle: FileHandle): SlotCacheSnapshot | SlotClosed | undefined
  /** Publish a direct-plane hazard-pointer pin for `handle`'s kernel fd on the active lane. */
  pinSlot?(handle: FileHandle, requiredAccess?: number): SlotCacheSnapshot | undefined
  /** Release this lane's active hazard-pointer pin. */
  unpinSlot?(): void
  /** Read a handle's `FD_CLOEXEC` flag (`F_GETFD`) when no slot table is attached. */
  getCloexec(handle: FileHandle): boolean | undefined
  /** Update a handle's `FD_CLOEXEC` flag (`F_SETFD`). Zero on success, positive WASI errno on failure. */
  setCloexec(handle: FileHandle, cloexec: boolean): number
  /**
   * The slot generations just before and after `handle`'s latest own `F_SETFD`/`F_SETFL`, read in
   * one kernel turn, or `undefined` before any such change.
   */
  flagStep(handle: FileHandle): SlotGenerationStep | undefined
  /** The kernel's exact grant for `handle`'s slot, or a negative WASI errno. */
  describeGrant(handle: FileHandle): SlotGrantView | number
  /**
   * Ask the kernel to narrow `handle`'s slot grant (it never widens) and name its preopen once;
   * `kernelRights` narrows the slot's kernel rights to the new base as well. Returns the slot's
   * resulting exact grant, or a negative WASI errno.
   */
  narrowGrant(
    handle: FileHandle,
    base: bigint,
    inheriting: bigint,
    options?: { readonly preopen?: string; readonly kernelRights?: boolean },
  ): SlotGrantView | number
}

/**
 * Whether `handle`'s kernel socket is a datagram socket, as the kernel published it. A stable slot
 * read answers without a request. When a concurrent publish keeps the slot from reading stably, it
 * asks the kernel for the slot's description, which blocks on the lane. The type never changes for
 * the life of the description, so callers resolve it once, where blocking is allowed, and keep it.
 * `undefined` only when the slot is closed, replaced or unreachable.
 */
export function resolveSocketDatagram(
  control: DescriptorControl,
  handle: FileHandle,
): boolean | undefined {
  const slot = control.readSlot(handle)
  if (slot === SLOT_CLOSED) return undefined
  if (slot?.datagram !== undefined) return slot.datagram
  const described = control.describeGrant(handle)
  return typeof described === "number" ? undefined : described.datagram
}

interface FileLockRange {
  readonly type: 0 | 1 | 2
  readonly whence?: SeekWhence
  readonly start: number | bigint
  /** Length in bytes; 0 means to EOF (infinity). */
  readonly len: number | bigint
}

export interface FileLockConflict {
  readonly type: 0 | 1 | 2
  readonly pid: number
  readonly start: number
  readonly len: number
}

export interface LockWaitControl {
  /** Checks for fatal signals / process termination before sleeping; throws ExecutionUnwind if fatal. */
  checkActive?(): void
  /** Fatal-only check (never parks on job stop); used while a lock RPC is live on the lane. */
  checkFatal?(): void
  /** Returns true when this process image is job-stopped; used to cancel-before-park while live. */
  isJobStopped?(): boolean
  /** Parks while job-stopped once no lock RPC is live on the lane. */
  parkIfJobStopped?(): void
  /** Returns true when a signal is pending so a blocking lock wait returns EINTR. */
  interruptPending?(): boolean
  /** Optional custom wait hook for deterministic tests or embedders. */
  wait?(word: Int32Array, expected: number, milliseconds: number): void
}

/** Advisory file-lock service attached to a FileSystem. */
export interface FileLockSystem {
  /** Session owner token used to namespace local OFD lock IDs across workers (0 for MemFS). */
  readonly owner?: number
  flock(handle: FileHandle, ofdId: string, operation: number, control?: LockWaitControl): number
  setRangeLock(
    handle: FileHandle,
    ofdId: string | undefined,
    pid: number,
    range: FileLockRange,
    blocking: boolean,
    control?: LockWaitControl,
  ): number
  getRangeLock(
    handle: FileHandle,
    ofdId: string | undefined,
    range: FileLockRange,
    pid?: number,
  ): FileLockConflict | number
  releaseOfd(handle: FileHandle, ofdId: string, inFlight?: boolean): void
  releasePosix(handle: FileHandle, pid?: number): void
}

export interface WatchEvent {
  readonly type: "change" | "rename"
  readonly id: bigint
  readonly name: string | null
}
export type WatchBatch =
  | { readonly kind: "events"; readonly events: readonly WatchEvent[] }
  | { readonly kind: "overflow"; readonly interrupted?: true; readonly events: readonly [] }
  | { readonly kind: "closed"; readonly events: readonly [] }

/** One ready subscription returned by a batched owner drain. */
type WatchDrainEntry =
  | { readonly id: number; readonly batch: WatchBatch }
  | { readonly id: number; readonly errno: number }

export interface WatchDrainResult {
  readonly entries: readonly WatchDrainEntry[]
  readonly more: boolean
}

/** The opener's filesystem session owns each subscription; session close releases them all. */
export interface WatchFileSystem {
  /** The root's watch cells. Index 3 counts committed watch records. */
  readonly cells: Int32Array
  readonly revoked: boolean
  /** True when watches are served remotely (attach mode); disables local-generation short-circuit. */
  readonly remote?: boolean
  /** True when `drain()` is currently supported by the active backend role. Defaults to `typeof drain === "function"`. */
  readonly canDrain?: boolean
  /**
   * Throws FilesystemError. `group` 0 starts a drain group named by the returned id; each consumer
   * of this session (one watch table) passes that id to open its later watches in the same group.
   * The group ends with its last watch; a later open passes 0 again. An unknown group fails with
   * EINVAL.
   */
  open(handle: FileHandle, recursive: boolean, group: number): number
  read(id: number): WatchBatch
  /** Optional batched drain, in one round trip, of the ready watches opened under `group`. */
  drain?(group: number): WatchDrainResult
  /** Arm coalesced watch-wake kick when polling on a shared directory wake; returns disarm cleanup. */
  armWatchKick?(): () => void
  close(id: number): void
}

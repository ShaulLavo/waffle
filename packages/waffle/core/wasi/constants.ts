import { type ControlCells } from "../control/cells.js"
import { type DescriptorTable, type Readiness, type Resource, type Stream } from "../descriptors.js"
import {
  FilesystemError,
  fileTimeNow,
  PROBE_PATH_LIMIT,
  type FileHandle,
  type FileSystem,
  type FileTime,
  type ProbeKind,
  type TtyDeviceIdentity,
} from "../filesystem.js"
import { type GuestWatchTable } from "../guest-watch.js"
import { type MemoryViews } from "../memory-views.js"
import type { SignalDispatcherHandle } from "../control/signal-restart.js"
import { decodePathBytes, snapshotPathBytes } from "../path-bytes.js"
import { RIGHT_FD_SEEK, RIGHT_FD_TELL, RIGHTS_ALL } from "../rights.js"

import { EFAULT, EINVAL, SUCCESS } from "../control/errno.js"
import { NodeKinds } from "../node-kinds.js"
import { LOOKUP_SYMLINK_FOLLOW } from "./preview1-flags.js"
import { EventRecord, WasiSize, SubscriptionRecord } from "./layout.js"
export {
  EACCES,
  EBADF,
  EEXIST,
  EFAULT,
  EFBIG,
  EINTR,
  EINVAL,
  EIO,
  EISDIR,
  ENOBUFS,
  ENOENT,
  ENOLCK,
  ENOSYS,
  ENOTCAPABLE,
  ENOTDIR,
  ENOTSOCK,
  ENOTSUP,
  EPIPE,
  ERANGE,
  EROFS,
  ESPIPE,
  SUCCESS,
} from "../control/errno.js"

/** Unsigned 32-bit encoding of wasi-libc's `AT_FDCWD` (`-2`), reserved above `MAX_DESCRIPTOR`. */
export const WASI_AT_FDCWD = 0xffff_fffe

const MAX_FILE_SIZE = BigInt(Number.MAX_SAFE_INTEGER)
export function isSupportedFileSize(size: bigint): boolean {
  return size >= 0n && size <= MAX_FILE_SIZE
}

// filetype, oflags / fdflags
export {
  FT_UNKNOWN,
  FT_CHAR,
  FT_DIR,
  FT_FILE,
  FT_SOCKET,
  FT_SOCKET_DGRAM,
  LOOKUP_SYMLINK_FOLLOW,
  O_CREAT,
  O_DIRECTORY,
  O_EXCL,
  O_TRUNC,
  PREVIEW1_OFLAGS,
} from "./preview1-flags.js"
/** Waffle libc-profile open flag bit (carried by `path_open_mode` and `path_open_cooperative`). */
export const O_NOCTTY = 16
/**
 * Waffle libc-profile open flag bit carried by `path_open_mode`: the open is for writing
 * (`O_WRONLY` or `O_RDWR`), so a directory fails EISDIR in the same lookup, as Linux's `may_open`
 * refuses it. Preview 1 rights carry no access mode.
 */
export const O_WRITE = 32
/** Private path_open_mode flag: install the binding with FD_CLOEXEC. */
export const O_CLOEXEC = 64

/** Callback opening a checked devfs TTY device identity (`ptmx`, `tty`, or `pts`), returning a
 * `Stream` on success or a positive WASI errno on failure. */
export type TtyDeviceOpener = (device: TtyDeviceIdentity, flags: number) => Stream | number

// wasi-libc's isatty(): character device without seek/tell rights.
export const RIGHTS_TTY = RIGHTS_ALL & ~(RIGHT_FD_SEEK | RIGHT_FD_TELL)

export const CLOCK_REALTIME = 0
export const CLOCK_MONOTONIC = 1
export type SupportedClock = typeof CLOCK_REALTIME | typeof CLOCK_MONOTONIC
export function isSupportedClock(id: number): id is SupportedClock {
  return id === CLOCK_REALTIME || id === CLOCK_MONOTONIC
}
export const SUBCLOCK_ABSTIME = 1
export const EVENTTYPE_CLOCK = 0
export const EVENTTYPE_FD_READ = 1
export const EVENTTYPE_FD_WRITE = 2
/**
 * Waffle's subscription to a descriptor's state alone, as Linux's `poll` watches a `pollfd` whose
 * events are 0: it fires only on `ERR`, `HUP` or `NVAL`. Preview 1 defines tags 0 to 2, so a stock
 * host refuses this one. See docs/host-abi.md#poll-state.
 */
export const EVENTTYPE_FD_STATE = 3
export const EVENTRWFLAGS_HANGUP = 1

export function pollHangup(kind: Resource["kind"], type: number, state: Readiness): boolean {
  return state.hangup && (kind !== NodeKinds.SOCKET || type === EVENTTYPE_FD_READ)
}

export interface WasiOptions {
  /** Logical process PID reported in advisory lock queries (F_GETLK). Defaults to 1. */
  pid?: number
  args: readonly string[]
  env: Record<string, string>
  fs: FileSystem
  /** Optional explicit 32-char lowercase hex machine-id(5) override for synthetic `/etc/machine-id`. */
  machineId?: string
  /** Explicit guest adapter namespaces; unknown imports fail before instantiation. */
  namespaces?: WebAssembly.Imports
  /**
   * Reserved socket number used by a guest adapter, not an ordinary descriptor. The kernel keeps
   * it out of its allocator for the process's lifetime.
   */
  hostCallFd?: number
  /** Preopened directories: guest name -> absolute path in `fs`. */
  preopens: Record<string, string>
  /** Child descriptor targets reserved before preopens are placed. */
  reservedFds?: readonly number[]
  /** Optional blocking stdin for subprocess pipes; absent means EOF. */
  stdin?(cap: number): Uint8Array | number
  /** Bound endpoints replace the default terminal descriptions (for example child pipes). */
  stdio?: Partial<Record<0 | 1 | 2, Stream | null>>
  stdout(data: Uint8Array): void
  stderr(data: Uint8Array): void
  /** Host diagnostics may follow live stderr independently of a terminal destination callback. */
  diagnostic?(data: Uint8Array): void
  /** Blocks the calling thread for `ms` milliseconds when no shared notification exists. */
  sleep(ms: number): void
  /**
   * Selects the process's exit `status` before `proc_exit` drops watches, releases locks and
   * closes descriptors. A terminal result selected earlier keeps winning.
   */
  exiting?(status: number): void
  /**
   * The image is one of several threads of its process. Its `proc_exit` ends the process without
   * releasing locks or closing descriptors here: sibling threads still share them until they
   * stop, and the kernel releases them when the process exits.
   */
  threaded?: boolean
  /** Checked before blocking waits so fatal signals unwind instead of returning EINTR. */
  checkActive?(): void
  /** Fatal-only check (never parks on job stop); used while a service request is live. */
  checkFatal?(): void
  /** Returns true when this process image is job-stopped; used to cancel-before-park while live. */
  isJobStopped?(): boolean
  /** Parks while job-stopped once no service request is live. */
  parkIfJobStopped?(): void
  /** Per-thread park word woken by signals, sockets, VFS, TTY, and owner loss. */
  park?: Int32Array
  /** Process-directory wake word shared by same-root pipes, child/job events, and signals. */
  directoryWake?: Int32Array
  /** Checked before every WASI / runtime_fs import (e.g. post-landing restore-only trap). */
  guardImport?(name: string): void
  /** Wake word; without interruptPending, a nonzero value is ready. Poll never consumes it. */
  interrupt?: ControlCells
  /** Nonconsuming readiness when interrupt is advisory (for example handled process signals). */
  interruptPending?(): boolean
  /** Shared readiness wait. Preserve expected, observed before the readiness scan, to avoid
   * losing a publication. Embedders may check process liveness before and after this wait. */
  wait?(word: ControlCells, expected: number, milliseconds: number): void
  /** Per-image signal dispatcher for interruptible blocking WASI / `runtime_fs` imports. */
  signalDispatcher?: SignalDispatcherHandle
  /** Canonical `SIGPIPE` publisher for a socket write, or a non-empty pipe write, returning `EPIPE`. */
  raiseSigpipe?(): void
  /** Optional devfs TTY device opener backing `/dev/ptmx`, `/dev/tty`, and `/dev/pts/N`. */
  openTtyDevice?: TtyDeviceOpener
  trace?: (line: string) => void
}

// The host's own clock and RNG, taken before anything runs: the browser engine (engine-host.js)
// replaces globalThis.performance and crypto with the runtime's polyfills, which call back into
// bun.wasm, which calls clock_time_get / random_get here.
export const encoder = new TextEncoder()
const perfNow = performance.now.bind(performance)
const timeOrigin = performance.timeOrigin
export const getRandomValues = crypto.getRandomValues.bind(crypto)

/**
 * How a path call treats its final component.
 * - `STRICT` never follows a final symlink (unlink, rename, rmdir: `link/` there is ENOTDIR).
 * - `CREATE` is `STRICT` for a call that creates the final component (mkdir, mkfifo, symlink, the
 *   new name of link). An existing entry is EEXIST even behind a trailing slash, as Linux's
 *   `filename_create` reports it, where a lookup alone would say ENOTDIR.
 * - `NOFOLLOW` follows only when a trailing slash demands a directory, as Linux lookups with the
 *   follow flag clear do.
 * - `FOLLOW` always follows.
 */
export const FinalLookup = {
  STRICT: "strict",
  CREATE: "create",
  NOFOLLOW: "nofollow",
  FOLLOW: "follow",
} as const
export type FinalLookup = (typeof FinalLookup)[keyof typeof FinalLookup]
export function followsFinal(final: FinalLookup, path: string): boolean {
  return final === FinalLookup.FOLLOW || (final === FinalLookup.NOFOLLOW && path.endsWith("/"))
}
/** The lookup a Preview1 lookupflags word asks for. */
export function lookupFlags(flags: number): FinalLookup {
  return flags & LOOKUP_SYMLINK_FOLLOW ? FinalLookup.FOLLOW : FinalLookup.NOFOLLOW
}

export function guestPathname(bytes: Uint8Array, ptr: number, len: number): string {
  const path = decodePathBytes(bytes.subarray(ptr, ptr + len))
  if (path.includes("\0")) throw new FilesystemError(EINVAL)
  return path
}

/** `runtime_fs.path_probe` kinds: 1 a regular file, 2 a directory. */
export const PROBE_KINDS: readonly (ProbeKind | undefined)[] = [undefined, "file", "directory"]

function probePathEnds(input: Uint8Array): number[] | undefined {
  if (input[input.length - 1] !== 0) return undefined
  const ends: number[] = []
  for (let at = 0; at < input.length; at++) {
    if (input[at] !== 0) continue
    if (ends.length === PROBE_PATH_LIMIT) return undefined
    ends.push(at)
  }
  return ends.at(-1) === input.length - 1 ? ends : undefined
}

/** Frame the list before copying guest memory. Recheck framing in each private snapshot. */
export function probePathnames(input: Uint8Array): string[] | undefined {
  const ends = probePathEnds(input)
  if (!ends) return undefined
  const paths: string[] = []
  let start = 0
  for (const end of ends) {
    const frame = snapshotPathBytes(input.subarray(start, end + 1))
    if (frame[frame.length - 1] !== 0) return undefined
    const path = decodePathBytes(frame.subarray(0, frame.length - 1))
    if (path.includes("\0")) return undefined
    paths.push(path)
    start = end + 1
  }
  return paths
}

export function nowNs(clock: SupportedClock): bigint {
  if (clock === CLOCK_REALTIME) {
    const ms = timeOrigin + perfNow()
    return BigInt(Math.floor(ms)) * 1_000_000n + BigInt(Math.round((ms % 1) * 1e6))
  }
  return BigInt(Math.round(perfNow() * 1e6))
}

/** Nanosecond epoch of this realm's `CLOCK_MONOTONIC` zero point (`performance.timeOrigin`). */
export function monotonicOriginNs(): bigint {
  return BigInt(Math.floor(timeOrigin)) * 1_000_000n + BigInt(Math.round((timeOrigin % 1) * 1e6))
}

function resolveRequestedTime(
  value: bigint,
  flags: number,
  setMask: number,
  nowMask: number,
  now: FileTime,
): FileTime | null {
  if (flags & setMask) return BigInt.asUintN(64, value)
  if (flags & nowMask) return now
  return null
}

/** WASI fst_flags: ATIM 1, ATIM_NOW 2, MTIM 4, MTIM_NOW 8. A time and its NOW flag together are
 * EINVAL, as in wasmtime. Null leaves that time alone; an i64 argument carries an unsigned time. */
export function requestedTimes(
  atim: bigint,
  mtim: bigint,
  flags: number,
): readonly [FileTime | null, FileTime | null] | number {
  if (flags & ~15 || (flags & 3) === 3 || (flags & 12) === 12) return EINVAL
  const now = flags & 10 ? fileTimeNow() : 0n
  return [
    resolveRequestedTime(atim, flags, 1, 2, now),
    resolveRequestedTime(mtim, flags, 4, 8, now),
  ]
}

export interface WasiState {
  readonly opts: WasiOptions
  readonly descriptors: DescriptorTable
  memory: MemoryViews
  watches?: GuestWatchTable
  readonly posixLockedHandles: Set<FileHandle>
  rootedSnapshot?: boolean
  literalRoot?: number
  openTtyDevice?: TtyDeviceOpener
  readonly explicitMachineId?: string
}

export function wasiMachineId(state: WasiState): string | undefined {
  return state.explicitMachineId ?? state.opts.fs.machineId
}

export function wasiRootNamespace(state: WasiState): boolean {
  const root = state.descriptors.rootPreopen()
  if (root?.resource.kind !== NodeKinds.DIRECTORY) return false
  const handle = root.resource.handle
  if (handle === state.literalRoot) return true
  // Query kernel identity without opening a second root descriptor when supported.
  const fs = state.opts.fs
  if (fs.isRootDirectory) return fs.isRootDirectory(handle)
  // Any other spelling may pass through links, so compare what it actually opened.
  return fs.stat(handle).ino === fs.stat(fs.preopen("/")).ino
}

export function wasiRooted(state: WasiState): boolean {
  return (state.rootedSnapshot ??= wasiRootNamespace(state))
}

export function wasiReadPathname(state: WasiState, ptr: number, len: number): string {
  ptr >>>= 0
  len >>>= 0
  const bytes = state.memory.bytes()
  if (ptr > bytes.length || len > bytes.length - ptr) throw new FilesystemError(EFAULT)
  return guestPathname(bytes, ptr, len)
}

export function wasiWriteResult(state: WasiState, result: number, out: number): number {
  if (result < 0) return -result
  state.memory.view().setUint32(out, result, true)
  return SUCCESS
}

export function pollMemoryError(
  byteLength: number,
  input: number,
  output: number,
  count: number,
  events: number,
): number {
  if (count === 0 || count * SubscriptionRecord.Bytes > byteLength - input) return EINVAL
  if (output + count * EventRecord.Bytes > byteLength || events + WasiSize.Bytes > byteLength)
    return EFAULT
  return SUCCESS
}

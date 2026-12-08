import { type ControlCells } from "../control/cells.js";
import {
  type DescriptorTable,
  type Readiness,
  type Resource,
  type Stream,
} from "../descriptors.js";
import {
  FilesystemError,
  fileTimeNow,
  PROBE_PATH_LIMIT,
  type FileHandle,
  type FileSystem,
  type FileTime,
  type ProbeKind,
  type TtyDeviceIdentity,
} from "../filesystem.js";
import { type GuestWatchTable } from "../guest-watch.js";
import { type MemoryViews } from "../memory-views.js";
import type { SignalDispatcherHandle } from "../control/signal-restart.js";
import { decodePathBytes, snapshotPathBytes } from "../path-bytes.js";
import { RIGHT_FD_SEEK, RIGHT_FD_TELL, RIGHTS_ALL } from "../rights.js";

import { EFAULT, EINVAL, SUCCESS } from "../control/errno.js";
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
  ELOOP,
  ENOBUFS,
  ENOENT,
  ENOLCK,
  ENOSYS,
  ENOTCAPABLE,
  ENOTDIR,
  ENOTSOCK,
  ENOTSUP,
  ERANGE,
  EROFS,
  ESPIPE,
  SUCCESS,
} from "../control/errno.js";

/** Unsigned 32-bit encoding of wasi-libc's `AT_FDCWD` (`-2`), reserved above `MAX_DESCRIPTOR`. */
export const WASI_AT_FDCWD = 0xffff_fffe;

const MAX_FILE_SIZE = BigInt(Number.MAX_SAFE_INTEGER);
export function isSupportedFileSize(size: bigint): boolean {
  return size >= 0n && size <= MAX_FILE_SIZE;
}

// filetype
export const FT_CHAR = 2;
export const FT_DIR = 3;
export const FT_FILE = 4;
export const FT_SOCKET = 6;

// oflags / fdflags
export const O_CREAT = 1;
export const O_DIRECTORY = 2;
export const O_EXCL = 4;
export const O_TRUNC = 8;
/** Waffle libc-profile open flag bit (carried by `path_open_mode` and `path_open_cooperative`). */
export const O_NOCTTY = 16;

/** Callback opening a checked devfs TTY device identity (`ptmx`, `tty`, or `pts`), returning a
 * `Stream` on success or a positive WASI errno on failure. */
export type TtyDeviceOpener = (device: TtyDeviceIdentity, flags: number) => Stream | number;

// wasi-libc's isatty(): character device without seek/tell rights.
export const RIGHTS_TTY = RIGHTS_ALL & ~(RIGHT_FD_SEEK | RIGHT_FD_TELL);

const CLOCK_REALTIME = 0;
const CLOCK_MONOTONIC = 1;
export type SupportedClock = typeof CLOCK_REALTIME | typeof CLOCK_MONOTONIC;
export function isSupportedClock(id: number): id is SupportedClock {
  return id === CLOCK_REALTIME || id === CLOCK_MONOTONIC;
}
export const SUBCLOCK_ABSTIME = 1;
export const EVENTTYPE_CLOCK = 0;
export const EVENTTYPE_FD_READ = 1;
export const EVENTRWFLAGS_HANGUP = 1;

export function pollHangup(kind: Resource["kind"], type: number, state: Readiness): boolean {
  return state.hangup && (kind !== "socket" || type === EVENTTYPE_FD_READ);
}

export interface WasiOptions {
  /** Logical process PID reported in advisory lock queries (F_GETLK). Defaults to 1. */
  pid?: number;
  args: readonly string[];
  env: Record<string, string>;
  fs: FileSystem;
  /** Optional explicit 32-char lowercase hex machine-id(5) override for virtual `/etc/machine-id`. */
  machineId?: string;
  /** Explicit guest adapter namespaces; unknown imports fail before instantiation. */
  namespaces?: WebAssembly.Imports;
  /** Reserved socket number used by a guest adapter, not an ordinary descriptor. */
  hostCallFd?: number;
  /** Preopened directories: guest name -> absolute path in `fs`. */
  preopens: Record<string, string>;
  /** Child descriptor targets reserved before preopens are placed. */
  reservedFds?: readonly number[];
  /** Optional blocking stdin for subprocess pipes; absent means EOF. */
  stdin?(cap: number): Uint8Array | number;
  /** Bound endpoints replace the default terminal descriptions (for example child pipes). */
  stdio?: Partial<Record<0 | 1 | 2, Stream | null>>;
  stdout(data: Uint8Array): void;
  stderr(data: Uint8Array): void;
  /** Host diagnostics may follow live stderr independently of a terminal destination callback. */
  diagnostic?(data: Uint8Array): void;
  /** Blocks the calling thread for `ms` milliseconds when no shared notification exists. */
  sleep(ms: number): void;
  /** Checked before blocking waits so fatal signals unwind instead of returning EINTR. */
  checkActive?(): void;
  /** Fatal-only check (never parks on job stop); used while a service request is live. */
  checkFatal?(): void;
  /** Returns true when this process image is job-stopped; used to cancel-before-park while live. */
  isJobStopped?(): boolean;
  /** Parks while job-stopped once no service request is live. */
  parkIfJobStopped?(): void;
  /** Per-thread park word woken by signals, sockets, VFS, TTY, and owner loss. */
  park?: Int32Array;
  /** Process-directory wake word shared by same-root pipes, child/job events, and signals. */
  directoryWake?: Int32Array;
  /** Checked before every WASI / runtime_fs import (e.g. post-landing restore-only trap). */
  guardImport?(name: string): void;
  /** Wake word; without interruptPending, a nonzero value is ready. Poll never consumes it. */
  interrupt?: ControlCells;
  /** Nonconsuming readiness when interrupt is advisory (for example handled process signals). */
  interruptPending?(): boolean;
  /** Shared readiness wait. Preserve expected, observed before the readiness scan, to avoid
   * losing a publication. Embedders may check process liveness before and after this wait. */
  wait?(word: ControlCells, expected: number, milliseconds: number): void;
  /** Per-image signal dispatcher for interruptible blocking WASI / `runtime_fs` imports. */
  signalDispatcher?: SignalDispatcherHandle;
  /** Optional devfs TTY device opener backing `/dev/ptmx`, `/dev/tty`, and `/dev/pts/N`. */
  openTtyDevice?: TtyDeviceOpener;
  trace?: (line: string) => void;
}

// The host's own clock and RNG, taken before anything runs: the browser engine (engine-host.js)
// replaces globalThis.performance and crypto with the runtime's polyfills, which call back into
// bun.wasm, which calls clock_time_get / random_get here.
export const encoder = new TextEncoder();
const perfNow = performance.now.bind(performance);
const timeOrigin = performance.timeOrigin;
export const getRandomValues = crypto.getRandomValues.bind(crypto);

/** How a path call treats a final symlink. "strict" never follows it (unlink, rename, rmdir:
 * `link/` there is ENOTDIR); "nofollow" follows only when a trailing slash demands a directory,
 * as Linux lookups with the follow flag clear do; "follow" always follows. */
export type FinalLookup = "strict" | "nofollow" | "follow";
export function followsFinal(final: FinalLookup, path: string): boolean {
  return final === "follow" || (final === "nofollow" && path.endsWith("/"));
}
/** The lookup a Preview1 lookupflags word asks for. */
export function lookupFlags(flags: number): FinalLookup {
  return flags & 1 ? "follow" : "nofollow";
}

export function guestPathname(bytes: Uint8Array, ptr: number, len: number): string {
  const path = decodePathBytes(bytes.subarray(ptr, ptr + len));
  if (path.includes("\0")) throw new FilesystemError(EINVAL);
  return path;
}

/** `runtime_fs.path_probe` kinds: 1 a regular file, 2 a directory. */
export const PROBE_KINDS: readonly (ProbeKind | undefined)[] = [undefined, "file", "directory"];

function probePathEnds(input: Uint8Array): number[] | undefined {
  if (input[input.length - 1] !== 0) return undefined;
  const ends: number[] = [];
  for (let at = 0; at < input.length; at++) {
    if (input[at] !== 0) continue;
    if (ends.length === PROBE_PATH_LIMIT) return undefined;
    ends.push(at);
  }
  return ends.at(-1) === input.length - 1 ? ends : undefined;
}

/** Frame the list before copying guest memory. Recheck framing in each private snapshot. */
export function probePathnames(input: Uint8Array): string[] | undefined {
  const ends = probePathEnds(input);
  if (!ends) return undefined;
  const paths: string[] = [];
  let start = 0;
  for (const end of ends) {
    const frame = snapshotPathBytes(input.subarray(start, end + 1));
    if (frame[frame.length - 1] !== 0) return undefined;
    const path = decodePathBytes(frame.subarray(0, frame.length - 1));
    if (path.includes("\0")) return undefined;
    paths.push(path);
    start = end + 1;
  }
  return paths;
}

export function nowNs(clock: SupportedClock): bigint {
  if (clock === CLOCK_REALTIME) {
    const ms = timeOrigin + perfNow();
    return BigInt(Math.floor(ms)) * 1_000_000n + BigInt(Math.round((ms % 1) * 1e6));
  }
  return BigInt(Math.round(perfNow() * 1e6));
}

function resolveRequestedTime(
  value: bigint,
  flags: number,
  setMask: number,
  nowMask: number,
  now: FileTime,
): FileTime | null {
  if (flags & setMask) return BigInt.asUintN(64, value);
  if (flags & nowMask) return now;
  return null;
}

/** WASI fst_flags: ATIM 1, ATIM_NOW 2, MTIM 4, MTIM_NOW 8. A time and its NOW flag together are
 * EINVAL, as in wasmtime. Null leaves that time alone; an i64 argument carries an unsigned time. */
export function requestedTimes(
  atim: bigint,
  mtim: bigint,
  flags: number,
): readonly [FileTime | null, FileTime | null] | number {
  if (flags & ~15 || (flags & 3) === 3 || (flags & 12) === 12) return EINVAL;
  const now = flags & 10 ? fileTimeNow() : 0n;
  return [
    resolveRequestedTime(atim, flags, 1, 2, now),
    resolveRequestedTime(mtim, flags, 4, 8, now),
  ];
}

export interface WasiState {
  readonly opts: WasiOptions;
  readonly descriptors: DescriptorTable;
  memory: MemoryViews;
  watches?: GuestWatchTable;
  posixLockedHandles?: Set<FileHandle>;
  rootedSnapshot?: boolean;
  literalRoot?: number;
  openTtyDevice?: TtyDeviceOpener;
  readonly explicitMachineId?: string;
}

export function wasiMachineId(state: WasiState): string | undefined {
  return state.explicitMachineId ?? state.opts.fs.machineId;
}

export function wasiRootNamespace(state: WasiState): boolean {
  const root = state.descriptors.rootPreopen();
  if (root?.resource.kind !== "directory") return false;
  const handle = root.resource.handle;
  if (handle === state.literalRoot) return true;
  // Query kernel identity without opening a second root descriptor when supported.
  const fs = state.opts.fs;
  if (fs.isRootDirectory) return fs.isRootDirectory(handle);
  // Any other spelling may pass through links, so compare what it actually opened.
  return fs.stat(handle).ino === fs.stat(fs.preopen("/")).ino;
}

export function wasiRooted(state: WasiState): boolean {
  return (state.rootedSnapshot ??= wasiRootNamespace(state));
}

export function wasiReadPathname(state: WasiState, ptr: number, len: number): string {
  ptr >>>= 0;
  len >>>= 0;
  const bytes = state.memory.bytes();
  if (ptr > bytes.length || len > bytes.length - ptr) throw new FilesystemError(EFAULT);
  return guestPathname(bytes, ptr, len);
}

export function wasiWriteResult(state: WasiState, result: number, out: number): number {
  if (result < 0) return -result;
  state.memory.view().setUint32(out, result, true);
  return SUCCESS;
}

export function pollMemoryError(
  byteLength: number,
  input: number,
  output: number,
  count: number,
  events: number,
): number {
  if (count === 0 || count * 48 > byteLength - input) return EINVAL;
  if (output + count * 32 > byteLength || events + 4 > byteLength) return EFAULT;
  return SUCCESS;
}

export interface GuestIoSpan {
  readonly ptr: number;
  readonly len: number;
}

export interface SocketIoPlan {
  readonly spans: readonly GuestIoSpan[];
  readonly total: number;
}

/** Validate socket iovecs + output pointers and snapshot `(ptr, len)` spans against memory.grow. */
export function snapshotSocketIoSpans(
  state: WasiState,
  ptr: number,
  count: number,
  out: number,
  flagsOut?: number,
): SocketIoPlan | number {
  ptr >>>= 0;
  count >>>= 0;
  out >>>= 0;
  const size = state.memory.bytes().length;
  if (out + 4 > size || count * 8 > size - ptr || ptr > size) return EFAULT;
  if (flagsOut !== undefined && (flagsOut >>> 0) + 2 > size) return EFAULT;
  const view = state.memory.view();
  const spans: GuestIoSpan[] = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    const at = view.getUint32(ptr + i * 8, true);
    const len = view.getUint32(ptr + i * 8 + 4, true);
    if (at + len > size) return EFAULT;
    spans.push({ ptr: at, len });
    total += len;
  }
  return { spans, total };
}

/** Copy guest send iovecs into an owned buffer so `SA_RESTART` `memory.grow` never detaches it. */
export function gatherSocketIoSpans(state: WasiState, plan: SocketIoPlan): Uint8Array {
  const mem = state.memory.bytes();
  const out = new Uint8Array(plan.total);
  let offset = 0;
  for (let i = 0; i < plan.spans.length; i++) {
    const span = plan.spans[i]!;
    if (span.len === 0) continue;
    out.set(mem.subarray(span.ptr, span.ptr + span.len), offset);
    offset += span.len;
  }
  return out;
}

/** Scatter a host-owned receive buffer into live guest memory after any `SA_RESTART` `memory.grow`. */
export function scatterSocketIoSpans(
  state: WasiState,
  source: Uint8Array,
  count: number,
  spans: readonly GuestIoSpan[],
): boolean {
  const mem = state.memory.bytes();
  let offset = 0;
  for (let i = 0; i < spans.length && offset < count; i++) {
    const span = spans[i]!;
    const take = Math.min(span.len, count - offset);
    if (span.ptr + take > mem.length) return false;
    if (take > 0) {
      mem.set(source.subarray(offset, offset + take), span.ptr);
      offset += take;
    }
  }
  return true;
}

import {
  atomicsLoad,
  atomicsWait,
  Int32ArrayConstructor,
  objectFreeze,
} from "../../proc/intrinsics/core.js";
import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js";
import { SLOT_BYTES, sharedArrayBufferByteLength } from "../kernel/slot-table.js";
import { LockStyle } from "../locks.js";
import type { CallerContext, PathStat } from "../types.js";
import { decodePathStat } from "./codec.js";
import {
  FcntlLockCmd,
  NAMESPACE_EPOCH_DISABLED,
  Dup2Flag,
  OpenFlagBit,
  openOptionFlags,
  ReplyFlagBit,
  WORD_NAMESPACE_EPOCH,
  WORD_WAIT_SEQ,
  type LaneWordWait,
} from "./lane-layout.js";

const NativeRangeError = RangeError;

/** Signal and job-stop hooks polled while a blocking synchronous call parks (structurally `LockWaitControl`). */
export interface SyncWaitControl {
  /** Throws to unwind on a fatal signal without parking for job-stop; kernel call is cancelled first. */
  checkFatal?(): void;
  /** True while job-stop is pending; cancels the live kernel request before parking. */
  isJobStopped?(): boolean;
  /** Parks while job-stopped after the live kernel request has cancelled and settled. */
  parkIfJobStopped?(): void;
  /** Fallback active check for callers without separate fatal/job-stop probes. */
  checkActive?(): void;
  /** True while a signal is pending: the kernel call is cancelled and fails with `EINTR`. */
  interruptPending?(): boolean;
}

/** What ends a lane wait besides the condition it waits for. */
export const LaneWaitEnd = objectFreeze({
  /** As a blocking call: a fatal signal unwinds it, a job stop parks it, and a pending signal
   * fails it with `EINTR`. */
  INTERRUPTIBLE: 0,
  /**
   * A kernel-internal wait, killable only (Linux `TASK_KILLABLE`): a fatal signal unwinds it and a
   * job stop parks it until continue. Any other signal stays pending for the guest's next
   * interruption point.
   */
  KILLABLE: 1,
} as const);
export type LaneWaitEnd = (typeof LaneWaitEnd)[keyof typeof LaneWaitEnd];

export const FLOCK_MODE_CODE: Readonly<Record<"unlock" | "shared" | "exclusive", number>> = {
  unlock: 0,
  shared: 1,
  exclusive: 2,
};

export const SEEK_WHENCE_CODE: Readonly<Record<"set" | "current" | "end", number>> = {
  set: 0,
  current: 1,
  end: 2,
};

function clonePathStat(stat: PathStat): PathStat {
  return { ...stat, version: { ...stat.version } };
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export interface GuestDupOptions {
  readonly cloexec?: boolean;
  readonly expectedSrcIncarnation?: number;
  /** Narrow the new slot's WASI rights base to this mask in the same kernel turn. */
  readonly attenuateWasiBase?: bigint;
  /** The lowest fd the new slot may take (`F_DUPFD`); `0` when absent. */
  readonly minFd?: number;
}

/** A `DUP` request's `arg0`: the source fd, and the lowest fd the new slot may take. */
export function encodeDupSource(fd: number, options?: GuestDupOptions): bigint {
  return BigInt(fd >>> 0) | (BigInt((options?.minFd ?? 0) >>> 0) << 32n);
}

export function encodeDupFlags(options?: GuestDupOptions): number {
  return (options?.cloexec ? 1 : 0) | (options?.attenuateWasiBase !== undefined ? 2 : 0);
}

/** `DUP2` request flags: dup3 semantics and close-on-exec on the new slot. */
export function encodeDup2Flags(options?: {
  readonly cloexec?: boolean;
  readonly isDup3?: boolean;
}): number {
  return (options?.isDup3 ? Dup2Flag.DUP3 : 0) | (options?.cloexec ? OpenFlagBit.CLOEXEC : 0);
}

export interface GuestOpenOptions {
  readonly access: "read" | "write" | "readwrite";
  readonly create?: boolean;
  readonly exclusive?: boolean;
  readonly truncate?: boolean;
  readonly append?: boolean;
  readonly noFollow?: boolean;
  readonly sync?: boolean;
  readonly directory?: boolean;
  readonly cloexec?: boolean;
  readonly nonBlock?: boolean;
  readonly noctty?: boolean;
  /** Allocate in the runtime band (`OpenFlagBit.RUNTIME`): a runtime-held descriptor. */
  readonly runtime?: boolean;
  /** The lowest fd the new slot may take (`OPENAT`'s `arg2`). */
  readonly minFd?: number;
  readonly mode?: number;
}

export interface FcntlLockOptions {
  readonly style: "posix" | "ofd";
  readonly type: "unlock" | "shared" | "exclusive";
  readonly whence?: "set" | "current" | "end";
  readonly start?: bigint;
  readonly length?: bigint;
  readonly wait?: boolean;
}

export interface FcntlGetLockOptions {
  readonly style: "posix" | "ofd";
  readonly type: "shared" | "exclusive";
  readonly whence?: "set" | "current" | "end";
  readonly start?: bigint;
  readonly length?: bigint;
}

export function encodeOpenFlags(options: GuestOpenOptions): number {
  let flags = openOptionFlags(options);
  if (options.cloexec) flags |= OpenFlagBit.CLOEXEC;
  if (options.nonBlock) flags |= OpenFlagBit.NONBLOCK;
  if (options.noctty) flags |= OpenFlagBit.NOCTTY;
  if (options.runtime) flags |= OpenFlagBit.RUNTIME;
  return flags;
}

export function createSlotTableCells(sab: SharedArrayBuffer | undefined): Int32Array | undefined {
  if (sab === undefined) return undefined;
  const byteLength = sharedArrayBufferByteLength(sab);
  if (byteLength === undefined || byteLength < SLOT_BYTES || byteLength % SLOT_BYTES !== 0) {
    throw new NativeRangeError(
      `Shared slot table backing must be a non-empty multiple of ${SLOT_BYTES} bytes`,
    );
  }
  return new Int32ArrayConstructor(sab);
}

/**
 * Whether this realm may block on lane `ctrl`. A browser page's main thread may not; Workers and
 * server runtimes may. A zero-timeout wait on the lane's wait word answers without waiting.
 */
export function laneCanBlock(ctrl: Int32Array): boolean {
  try {
    atomicsWait(ctrl, WORD_WAIT_SEQ, atomicsLoad(ctrl, WORD_WAIT_SEQ), 0);
    return true;
  } catch {
    return false;
  }
}

export function pollActive(control: SyncWaitControl): { readonly error: unknown } | undefined {
  try {
    if (control.checkFatal) {
      control.checkFatal();
    } else if (!control.isJobStopped) {
      control.checkActive?.();
    }
    return undefined;
  } catch (error) {
    return { error };
  }
}

export function encodeFcntlLockFlags(
  style: "posix" | "ofd",
  type: "unlock" | "shared" | "exclusive",
  wait: boolean,
  whence: "set" | "current" | "end" = "set",
): number {
  let cmd: number;
  if (style === LockStyle.OFD) {
    cmd = wait ? FcntlLockCmd.OFD_SETLKW : FcntlLockCmd.OFD_SETLK;
  } else {
    cmd = wait ? FcntlLockCmd.POSIX_SETLKW : FcntlLockCmd.POSIX_SETLK;
  }
  return cmd | (FLOCK_MODE_CODE[type] << 8) | (SEEK_WHENCE_CODE[whence] << 16);
}

export function encodeFcntlGetLockFlags(
  style: "posix" | "ofd",
  type: "shared" | "exclusive",
  whence: "set" | "current" | "end" = "set",
): number {
  const cmd = style === LockStyle.OFD ? FcntlLockCmd.OFD_GETLK : FcntlLockCmd.POSIX_GETLK;
  return cmd | (FLOCK_MODE_CODE[type] << 8) | (SEEK_WHENCE_CODE[whence] << 16);
}

export interface GuestClientOptions {
  readonly laneId: number;
  readonly sab: SharedArrayBuffer;
  readonly doorbellPort: MessagePort;
  readonly ownerEpoch: number;
  readonly caller: CallerContext;
  /** Maximum entries in the bounded guest-local stat/ENOENT cache (0 disables cache). */
  readonly maxStatCacheEntries?: number;
  /** Monotonic attachment generation this client waits for before publishing on the lane. */
  readonly attachGeneration?: number | undefined;
  /** Per-context shared descriptor slot table for lock-free direct-plane validation and pinning. */
  readonly slotTable?: SharedArrayBuffer | undefined;
  /** Per-Worker 4-byte park word for untimed sync waits woken by replies, signals, and job-stop. */
  readonly park?: Int32Array | undefined;
  /** Backstop recheck interval for async reply waits; `null` disables the timer for tests. */
  readonly replyRecheckMs?: number | null | undefined;
  /**
   * Arms an async reply wait on `WORD_WAIT_SEQ`. The default is native `Atomics.waitAsync` with the
   * `replyRecheckMs` backstop; where the engine lacks it, only the backstop timer and port kicks wake.
   */
  readonly replyWait?: LaneWordWait | undefined;
  /** Runs once, when the client first finds its lane attached, before its first request publishes. */
  readonly onAttachReady?: (() => void) | undefined;
  /** Runs before each continuation frame of a multi-frame write is handed to the kernel. */
  readonly beforeWriteFrame?: ((frameSeq: number) => void) | undefined;
  /** Runs after each request publishes, before the client waits for the kernel's reply. */
  readonly onRequest?: ((opcode: number) => void) | undefined;
  /**
   * The image's bootstrap claim word (`core/control/bootstrap-claim`), which marks the lane's
   * release section so a stop of the image waits it out.
   */
  readonly bootstrapClaim?: SharedArrayBuffer | undefined;
  /**
   * Runs once the lane claimed a reply's releases, before they run: a test seam that holds the
   * lane inside its release section.
   */
  readonly onReleasesClaimed?: (() => void) | undefined;
}

export interface AppendResult {
  readonly written: number;
  /** Offset just past the appended bytes. */
  readonly offset: number;
}

export interface FcntlLockConflict {
  readonly type: "shared" | "exclusive";
  readonly pid: number;
  readonly start: bigint;
  readonly length: bigint;
}

export type CachedStatEntry =
  | { readonly kind: "stat"; readonly stat: PathStat }
  | { readonly kind: "enoent" };

export interface TerminalReply {
  readonly errno: number;
  readonly res: bigint;
  readonly payload: Uint8Array;
  readonly replyFlags: number;
  readonly replyEpoch: number;
}

export function decodeFcntlGetLockReply(reply: {
  readonly res: bigint;
  readonly payload: Uint8Array;
}): FcntlLockConflict | undefined {
  if (reply.res === 0n || reply.payload.byteLength < 24) return undefined;
  const v = new DataView(reply.payload.buffer, reply.payload.byteOffset, 24);
  return {
    type: v.getInt32(0, true) === 2 ? "exclusive" : "shared",
    pid: v.getInt32(4, true),
    start: v.getBigInt64(8, true),
    length: v.getBigInt64(16, true),
  };
}

/** Epoch- and credential-scoped guest-local LRU stat/ENOENT cache for `VfsGuestClient`. */
export class GuestStatCache {
  private readonly entries = new Map<string, CachedStatEntry>();
  private epoch = NAMESPACE_EPOCH_DISABLED;
  private hits = 0;
  private misses = 0;

  constructor(
    private readonly ctrl: Int32Array,
    private readonly maxEntries: number,
    private readonly assertOwnerLive: () => void,
  ) {}

  get stats(): { readonly hits: number; readonly misses: number; readonly size: number } {
    return { hits: this.hits, misses: this.misses, size: this.entries.size };
  }

  clear(): void {
    this.entries.clear();
    this.epoch = NAMESPACE_EPOCH_DISABLED;
  }

  private key(caller: CallerContext, rawPath: Uint8Array, follow: boolean): string {
    const grp = (caller.groups ?? []).join(",");
    return `${caller.uid}:${caller.gid}:${grp}:${follow ? 1 : 0}:${bytesToHex(rawPath)}`;
  }

  lookup(caller: CallerContext, rawPath: Uint8Array, follow: boolean): CachedStatEntry | undefined {
    this.assertOwnerLive();
    if (this.maxEntries <= 0 || rawPath.byteLength === 0 || rawPath[0] !== 0x2f) return undefined;
    const curEpoch = atomicsLoad(this.ctrl, WORD_NAMESPACE_EPOCH);
    if (curEpoch === NAMESPACE_EPOCH_DISABLED || curEpoch !== this.epoch) {
      this.entries.clear();
      this.epoch = curEpoch;
      this.misses++;
      return undefined;
    }
    const key = this.key(caller, rawPath, follow);
    const hit = this.entries.get(key);
    if (!hit) {
      this.misses++;
      return undefined;
    }
    this.assertOwnerLive();
    if (atomicsLoad(this.ctrl, WORD_NAMESPACE_EPOCH) !== curEpoch) {
      this.entries.clear();
      this.misses++;
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, hit);
    this.hits++;
    return hit;
  }

  unwrapHit(entry: CachedStatEntry): PathStat {
    if (entry.kind === "enoent") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist");
    return clonePathStat(entry.stat);
  }

  store(
    caller: CallerContext,
    rawPath: Uint8Array,
    follow: boolean,
    replyFlags: number,
    replyEpoch: number,
    entry: CachedStatEntry,
  ): void {
    if (this.maxEntries <= 0) return;
    if ((replyFlags & ReplyFlagBit.CACHEABLE) === 0 || replyEpoch === NAMESPACE_EPOCH_DISABLED) {
      return;
    }
    if (rawPath.byteLength === 0 || rawPath[0] !== 0x2f) return;
    if (atomicsLoad(this.ctrl, WORD_NAMESPACE_EPOCH) !== replyEpoch) return;
    if (this.epoch !== replyEpoch) {
      this.entries.clear();
      this.epoch = replyEpoch;
    }
    const key = this.key(caller, rawPath, follow);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, entry);
  }

  handleReply(
    caller: CallerContext,
    rawPath: Uint8Array,
    follow: boolean,
    callerMatches: boolean,
    res: TerminalReply,
  ): PathStat {
    if (res.errno === Errno.ENOENT) {
      if (callerMatches) {
        this.store(caller, rawPath, follow, res.replyFlags, res.replyEpoch, { kind: "enoent" });
      }
      throw new VfsErrnoError(Errno.ENOENT, "Path does not exist");
    }
    if (res.errno !== 0) {
      throw new VfsErrnoError(res.errno as ErrnoCode, `VFS stat failed (${res.errno})`);
    }
    const stat = decodePathStat(res.payload);
    if (callerMatches) {
      this.store(caller, rawPath, follow, res.replyFlags, res.replyEpoch, {
        kind: "stat",
        stat: clonePathStat(stat),
      });
    }
    return stat;
  }
}

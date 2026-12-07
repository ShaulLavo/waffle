import { Int32ArrayConstructor } from "../../proc/intrinsics/core.js";
import { SLOT_BYTES, sharedArrayBufferByteLength } from "../kernel/slot-table.js";
import type { CallerContext, PathStat } from "../types.js";
import { FcntlLockCmd, OpenFlagBit, SockFlagBit } from "./lane-layout.js";

const NativeRangeError = RangeError;

/** Signal hooks polled while a blocking synchronous call parks (structurally `LockWaitControl`). */
export interface SyncWaitControl {
  /** Throws to unwind the caller on a fatal signal; the kernel call is cancelled first. */
  checkActive?(): void;
  /** True while a signal is pending: the kernel call is cancelled and fails with `EINTR`. */
  interruptPending?(): boolean;
}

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

export function clonePathStat(stat: PathStat): PathStat {
  return { ...stat, version: { ...stat.version } };
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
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
  let flags = 0;
  if (options.access === "read" || options.access === "readwrite") flags |= OpenFlagBit.READ;
  if (options.access === "write" || options.access === "readwrite") flags |= OpenFlagBit.WRITE;
  if (options.create) flags |= OpenFlagBit.CREATE;
  if (options.exclusive) flags |= OpenFlagBit.EXCLUSIVE;
  if (options.truncate) flags |= OpenFlagBit.TRUNCATE;
  if (options.append) flags |= OpenFlagBit.APPEND;
  if (options.noFollow) flags |= OpenFlagBit.NOFOLLOW;
  if (options.sync) flags |= OpenFlagBit.SYNC;
  if (options.directory) flags |= OpenFlagBit.DIRECTORY;
  if (options.cloexec) flags |= OpenFlagBit.CLOEXEC;
  if (options.nonBlock) flags |= OpenFlagBit.NONBLOCK;
  if (options.noctty) flags |= OpenFlagBit.NOCTTY;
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

export function pollActive(control: SyncWaitControl): { readonly error: unknown } | undefined {
  try {
    control.checkActive?.();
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
  if (style === "ofd") {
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
  const cmd = style === "ofd" ? FcntlLockCmd.OFD_GETLK : FcntlLockCmd.POSIX_GETLK;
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

export function encodeSockFlags(options?: {
  readonly type?: "stream" | "dgram";
  readonly cloexec?: boolean;
  readonly nonBlock?: boolean;
}): number {
  return (
    (options?.type === "dgram" ? SockFlagBit.DGRAM : 0) |
    (options?.cloexec ? SockFlagBit.CLOEXEC : 0) |
    (options?.nonBlock ? SockFlagBit.NONBLOCK : 0)
  );
}

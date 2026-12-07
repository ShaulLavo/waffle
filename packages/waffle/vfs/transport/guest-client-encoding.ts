import { Int32ArrayConstructor } from "../../proc/intrinsics/core.js";
import { SLOT_BYTES, sharedArrayBufferByteLength } from "../kernel/slot-table.js";
import type { PathStat } from "../types.js";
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

export function encodeOpenFlags(options: {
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
}): number {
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
): number {
  let cmd: number;
  if (style === "ofd") {
    cmd = wait ? FcntlLockCmd.OFD_SETLKW : FcntlLockCmd.OFD_SETLK;
  } else {
    cmd = wait ? FcntlLockCmd.POSIX_SETLKW : FcntlLockCmd.POSIX_SETLK;
  }
  return cmd | (FLOCK_MODE_CODE[type] << 8);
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

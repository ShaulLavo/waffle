// The advisory lock operations of `runtime_fs.fd_flock` and `fd_lock`. This module imports
// nothing, so Node-run tools (tools/program-wasi-lock-table.ts) load it directly.

/** Advisory whole-file lock operations matching sys/file.h (flock(2)). */
export const LOCK_SH = 1;
export const LOCK_EX = 2;
export const LOCK_NB = 4;
export const LOCK_UN = 8;

/** Advisory byte-range lock commands (fcntl(2) POSIX and OFD locks). */
export const F_GETLK = 0;
export const F_SETLK = 1;
export const F_SETLKW = 2;
export const F_OFD_GETLK = 3;
export const F_OFD_SETLK = 4;
export const F_OFD_SETLKW = 5;

/** Advisory byte-range lock types (fcntl(2)). */
export const F_RDLCK = 0;
export const F_WRLCK = 1;
export const F_UNLCK = 2;

/** Where `fd_lock`'s start is measured from: the file's start, the descriptor's offset, its end. */
export const LOCK_WHENCE_SET = 0;
export const LOCK_WHENCE_CURRENT = 1;
export const LOCK_WHENCE_END = 2;

/** `{ u32 type, i32 pid, i64 start, i64 len }`, the record `fd_lock` writes for `F_GETLK`. */
export const LOCK_CONFLICT_BYTES = 24;
export const LOCK_CONFLICT_TYPE = 0;
export const LOCK_CONFLICT_PID = 4;
export const LOCK_CONFLICT_START = 8;
export const LOCK_CONFLICT_LENGTH = 16;

/** The largest offset a lock range may reach: Preview 1 reports it in a JS number. */
const MAX_LOCK_OFFSET = BigInt(Number.MAX_SAFE_INTEGER);

/** Why a lock range is refused: it reaches below offset 0 (EINVAL) or past `MAX_LOCK_OFFSET` (EOVERFLOW). */
export const LockRangeFault = {
  NEGATIVE: 1,
  OVERFLOW: 2,
} as const;
export type LockRangeFault = (typeof LockRangeFault)[keyof typeof LockRangeFault];

/**
 * The absolute range of a lock request `start` bytes from `base`, the offset its whence names, or
 * why Linux's `flock_to_posix_lock` refuses it. A zero `length` runs to EOF, and a negative one
 * covers the `-length` bytes before `base + start`.
 */
export function resolveLockRange(
  base: bigint,
  start: bigint,
  length: bigint,
): { readonly start: bigint; readonly length: bigint } | LockRangeFault {
  const pos = base + start;
  if (length === 0n) {
    if (pos < 0n) return LockRangeFault.NEGATIVE;
    if (pos > MAX_LOCK_OFFSET) return LockRangeFault.OVERFLOW;
    return { start: pos, length: 0n };
  }
  const rangeStart = length > 0n ? pos : pos + length;
  const rangeEnd = length > 0n ? pos + length : pos;
  if (rangeStart < 0n || rangeEnd < 0n) return LockRangeFault.NEGATIVE;
  if (rangeStart > MAX_LOCK_OFFSET || rangeEnd > MAX_LOCK_OFFSET) return LockRangeFault.OVERFLOW;
  return { start: rangeStart, length: rangeEnd - rangeStart };
}

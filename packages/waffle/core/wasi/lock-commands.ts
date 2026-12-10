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

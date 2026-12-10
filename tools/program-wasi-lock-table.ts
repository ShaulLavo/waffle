// The stock host's advisory lock table. It imports the kernel's lock table, whose modules name
// their neighbours with `.js`, so under Node it loads only through loadStockLocks in
// program-wasi-locks.ts.
import {
  EAGAIN,
  EBADF,
  EDEADLK,
  EFAULT,
  EINVAL,
  ENOLCK,
  EOVERFLOW,
  SUCCESS,
} from "../packages/waffle/core/control/errno.ts";
import {
  F_GETLK,
  F_OFD_GETLK,
  F_OFD_SETLKW,
  F_RDLCK,
  F_SETLKW,
  F_UNLCK,
  F_WRLCK,
  LOCK_CONFLICT_BYTES,
  LOCK_CONFLICT_LENGTH,
  LOCK_CONFLICT_PID,
  LOCK_CONFLICT_START,
  LOCK_CONFLICT_TYPE,
  LOCK_EX,
  LOCK_NB,
  LOCK_SH,
  LOCK_UN,
  LOCK_WHENCE_END,
  LOCK_WHENCE_SET,
  LockRangeFault,
  resolveLockRange,
} from "../packages/waffle/core/wasi/lock-commands.ts";
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../packages/waffle/core/rights.ts";
import { FT_DIR, FT_FILE } from "../packages/waffle/core/wasi/preview1-flags.ts";
import { Errno, isVfsErrnoError } from "../packages/waffle/vfs/errno.ts";
import {
  type LockHolder,
  type LockIdentity,
  LockStyle,
  VfsLockManager,
} from "../packages/waffle/vfs/locks.ts";
import type { LockRequest } from "../packages/waffle/vfs/types.ts";

/** The Preview 1 calls the stock lock imports describe, close and renumber a descriptor with. */
export interface StockLockPreview1 {
  fd_filestat_get(fd: number, buf: number): number;
  fd_fdstat_get(fd: number, buf: number): number;
  fd_tell(fd: number, offset: number): number;
  fd_close(fd: number): number;
  fd_renumber(from: number, to: number): number;
}

/** Guest bytes lent to Preview 1 as an output buffer: one `filestat`, the largest answer read. */
const SCRATCH = 0;
const SCRATCH_BYTES = 64;
const FILESTAT_DEV = 0;
const FILESTAT_INO = 8;
const FILESTAT_FILETYPE = 16;
const FILESTAT_SIZE = 32;
const FDSTAT_RIGHTS_BASE = 8;
/** Where `fd_tell` writes the descriptor's offset in the scratch bytes. */
const TELL_OFFSET = 0;
/** The one process a stock host runs, named as Waffle's Preview 1 names a process without a pid. */
const STOCK_PID = 1;

const RANGE_LOCK_TYPES: Readonly<Record<number, LockRequest["type"]>> = {
  [F_RDLCK]: "shared",
  [F_WRLCK]: "exclusive",
  [F_UNLCK]: "unlock",
};

const FLOCK_TYPES: Readonly<Record<number, LockRequest["type"]>> = {
  [LOCK_SH]: "shared",
  [LOCK_EX]: "exclusive",
  [LOCK_UN]: "unlock",
};

/** The lock table's failures a request can reach, as WASI errno. */
const LOCK_ERRNO: Readonly<Partial<Record<number, number>>> = {
  [Errno.EINVAL]: EINVAL,
  [Errno.EOVERFLOW]: EOVERFLOW,
  [Errno.ENOLCK]: ENOLCK,
};

function lockErrno(error: unknown): number {
  const errno = isVfsErrnoError(error) ? LOCK_ERRNO[error.errno] : undefined;
  if (errno === undefined) throw error;
  return errno;
}

/** A lockable descriptor's file: its identity in the lock table and its size for `SEEK_END`. */
interface LockFile {
  readonly target: LockIdentity;
  readonly size: bigint;
}

/** What closing a descriptor releases: its file, and its open file description if it locked. */
interface HeldFile {
  readonly target: LockIdentity;
  readonly ofdId: bigint | undefined;
}

/**
 * Advisory locks for one command on a stock host, kept in the kernel's own lock table
 * (`VfsLockManager`) with the command as the only process. Each descriptor is its own open file
 * description, as Preview 1 has no `dup`. A file is the host's device and inode, so two opens of
 * one file contend, while locks the host's other processes hold stay invisible. A request that
 * would have to wait can only wait for this command, which is blocked in the call, so `F_SETLKW`
 * and a blocking `flock` fail `EDEADLK` instead of waiting forever.
 */
class StockLockTable {
  private readonly table = new VfsLockManager();
  private readonly ofds = new Map<number, bigint>();
  private nextOfd = 1n;
  /** Whether a POSIX lock was ever taken, so a close must release the process's locks. */
  private posixHeld = false;
  private readonly preview1: () => StockLockPreview1;
  private readonly memory: () => WebAssembly.Memory;

  constructor(preview1: () => StockLockPreview1, memory: () => WebAssembly.Memory) {
    this.preview1 = preview1;
    this.memory = memory;
  }

  flock(fd: number, operation: number): number {
    const file = this.describe(fd);
    if (typeof file === "number") return file;
    if ((operation & ~(LOCK_SH | LOCK_EX | LOCK_NB | LOCK_UN)) !== 0) return EINVAL;
    const type = FLOCK_TYPES[operation & ~LOCK_NB];
    if (type === undefined) return EINVAL;
    try {
      if (this.table.tryLock(file.target, this.holder(fd), { style: LockStyle.FLOCK, type })) {
        return SUCCESS;
      }
      return (operation & LOCK_NB) === 0 ? EDEADLK : EAGAIN;
    } catch (error) {
      return lockErrno(error);
    }
  }

  fcntl(
    fd: number,
    cmd: number,
    type: number,
    whence: number,
    start: bigint,
    length: bigint,
    out: number,
  ): number {
    // As Linux's fcntl, a bad descriptor is EBADF before the request is checked.
    const file = this.describe(fd);
    if (typeof file === "number") return file;
    if (cmd < F_GETLK || cmd > F_OFD_SETLKW) return EINVAL;
    const isGet = cmd === F_GETLK || cmd === F_OFD_GETLK;
    // fcntl_getlk refuses an unlock or unknown type first; F_SETLK checks the type after the range.
    if (isGet && type !== F_RDLCK && type !== F_WRLCK) return EINVAL;
    if (whence > LOCK_WHENCE_END) return EINVAL;
    const range = this.requestRange(fd, file, whence, start, length);
    if (typeof range === "number") return range;
    const lockType = RANGE_LOCK_TYPES[type];
    if (lockType === undefined) return EINVAL;
    if (isGet && out + LOCK_CONFLICT_BYTES > this.memory().buffer.byteLength) return EFAULT;
    const denied = isGet ? SUCCESS : this.checkLockRight(fd, type);
    if (denied !== SUCCESS) return denied;
    const style = cmd >= F_OFD_GETLK ? LockStyle.OFD : LockStyle.POSIX;
    const request = { style, type: lockType, start: range.start, length: range.length };
    try {
      if (isGet) return this.writeConflict(out, file.target, fd, request, start, length);
      if (this.table.tryLock(file.target, this.holder(fd), request)) {
        if (style === LockStyle.POSIX && type !== F_UNLCK) this.posixHeld = true;
        return SUCCESS;
      }
      return cmd === F_SETLKW || cmd === F_OFD_SETLKW ? EDEADLK : EAGAIN;
    } catch (error) {
      return lockErrno(error);
    }
  }

  /** `fd_close`: releases what the descriptor's locks were, as closing a descriptor does. */
  close(fd: number): number {
    const held = this.heldBy(fd);
    const closed = this.preview1().fd_close(fd);
    if (closed === SUCCESS) this.release(fd, held);
    return closed;
  }

  /** `fd_renumber`: closes `to`, and `from`'s open file description moves there with its locks. */
  renumber(from: number, to: number): number {
    if (from === to) return this.preview1().fd_renumber(from, to);
    const held = this.heldBy(to);
    const renumbered = this.preview1().fd_renumber(from, to);
    if (renumbered !== SUCCESS) return renumbered;
    this.release(to, held);
    const moved = this.ofds.get(from);
    this.ofds.delete(from);
    if (moved !== undefined) this.ofds.set(to, moved);
    return renumbered;
  }

  private holder(fd: number): LockHolder {
    let ofdId = this.ofds.get(fd);
    if (ofdId === undefined) {
      ofdId = this.nextOfd++;
      this.ofds.set(fd, ofdId);
    }
    return { pid: STOCK_PID, ofdId, fdId: ofdId };
  }

  private heldBy(fd: number): HeldFile | undefined {
    const ofdId = this.ofds.get(fd);
    if (ofdId === undefined && !this.posixHeld) return undefined;
    const file = this.describe(fd);
    return typeof file === "number" ? undefined : { target: file.target, ofdId };
  }

  /** A closed descriptor drops the process's POSIX locks on its file and its own OFD's locks. */
  private release(fd: number, held: HeldFile | undefined): void {
    this.ofds.delete(fd);
    if (!held) return;
    this.table.releaseProcessLocksOnInode(held.target, STOCK_PID);
    if (held.ofdId !== undefined) this.table.releaseAllForOfd(held.target, held.ofdId);
  }

  /** The descriptor's lockable file: `EBADF` for no descriptor, `EINVAL` for a non-file. */
  private describe(fd: number): LockFile | number {
    return this.withScratch((view) => {
      const described = this.preview1().fd_filestat_get(fd, SCRATCH);
      if (described !== SUCCESS) return described;
      const filetype = view.getUint8(FILESTAT_FILETYPE);
      if (filetype !== FT_FILE && filetype !== FT_DIR) return EINVAL;
      const dev = view.getBigUint64(FILESTAT_DEV, true);
      const ino = view.getBigUint64(FILESTAT_INO, true);
      return { target: { fsId: dev.toString(16), ino }, size: view.getBigUint64(FILESTAT_SIZE, true) };
    });
  }

  /** A read lock needs a readable descriptor and a write lock a writable one (`EBADF`). */
  private checkLockRight(fd: number, type: number): number {
    if (type === F_UNLCK) return SUCCESS;
    const right = type === F_RDLCK ? RIGHT_FD_READ : RIGHT_FD_WRITE;
    return this.withScratch((view) => {
      const described = this.preview1().fd_fdstat_get(fd, SCRATCH);
      if (described !== SUCCESS) return described;
      return (view.getBigUint64(FDSTAT_RIGHTS_BASE, true) & right) === right ? SUCCESS : EBADF;
    });
  }

  /** A request's absolute range, or the errno Linux's fcntl gives it before the type and access. */
  private requestRange(
    fd: number,
    file: LockFile,
    whence: number,
    start: bigint,
    length: bigint,
  ): { readonly start: bigint; readonly length: bigint } | number {
    const base = this.lockBase(fd, file, whence);
    if (typeof base === "number") return base;
    const range = resolveLockRange(base, start, length);
    if (range === LockRangeFault.NEGATIVE) return EINVAL;
    if (range === LockRangeFault.OVERFLOW) return EOVERFLOW;
    return range;
  }

  /** The offset `whence` names: the file's start, the descriptor's offset or the file's end. */
  private lockBase(fd: number, file: LockFile, whence: number): bigint | number {
    if (whence === LOCK_WHENCE_SET) return 0n;
    if (whence === LOCK_WHENCE_END) return file.size;
    return this.withScratch((view) => {
      const told = this.preview1().fd_tell(fd, SCRATCH);
      return told === SUCCESS ? view.getBigUint64(TELL_OFFSET, true) : told;
    });
  }

  private writeConflict(
    out: number,
    target: LockIdentity,
    fd: number,
    request: Pick<LockRequest, "style" | "type" | "start" | "length">,
    start: bigint,
    length: bigint,
  ): number {
    const conflict = this.table.getRecordLock(target, this.holder(fd), request);
    const view = new DataView(this.memory().buffer, out, LOCK_CONFLICT_BYTES);
    if (!conflict) {
      // Waffle's answer when nothing conflicts: F_UNLCK over the range as the caller wrote it.
      view.setUint32(LOCK_CONFLICT_TYPE, F_UNLCK, true);
      view.setInt32(LOCK_CONFLICT_PID, 0, true);
      view.setBigInt64(LOCK_CONFLICT_START, start, true);
      view.setBigInt64(LOCK_CONFLICT_LENGTH, length, true);
      return SUCCESS;
    }
    view.setUint32(LOCK_CONFLICT_TYPE, conflict.type === "exclusive" ? F_WRLCK : F_RDLCK, true);
    view.setInt32(LOCK_CONFLICT_PID, conflict.pid, true);
    view.setBigInt64(LOCK_CONFLICT_START, conflict.start, true);
    view.setBigInt64(LOCK_CONFLICT_LENGTH, conflict.length, true);
    return SUCCESS;
  }

  /**
   * Lend the guest's first bytes to Preview 1 as an output buffer and put them back after `read`.
   * The guest is blocked in this call, and a stock host runs no other thread.
   */
  private withScratch<T>(read: (view: DataView) => T): T {
    const buffer = this.memory().buffer;
    const saved = new Uint8Array(buffer, SCRATCH, SCRATCH_BYTES).slice();
    try {
      return read(new DataView(buffer, SCRATCH, SCRATCH_BYTES));
    } finally {
      new Uint8Array(buffer, SCRATCH, SCRATCH_BYTES).set(saved);
    }
  }
}

/**
 * The `runtime_fs` lock imports of Waffle's `waffle-locks.o` (`fd_flock`, `fd_lock`) for a stock
 * host, and the Preview 1 `fd_close` and `fd_renumber` that release a closed descriptor's locks.
 */
export function stockLocks(
  preview1: () => StockLockPreview1,
  memory: () => WebAssembly.Memory,
) {
  const table = new StockLockTable(preview1, memory);
  return {
    runtimeFs: {
      fd_flock: (fd: number, operation: number) => table.flock(fd >>> 0, operation >>> 0),
      fd_lock: (
        fd: number,
        cmd: number,
        type: number,
        whence: number,
        start: bigint,
        length: bigint,
        out: number,
      ) => table.fcntl(fd >>> 0, cmd >>> 0, type >>> 0, whence >>> 0, start, length, out >>> 0),
    },
    preview1: {
      fd_close: (fd: number) => table.close(fd >>> 0),
      fd_renumber: (from: number, to: number) => table.renumber(from >>> 0, to >>> 0),
    },
  };
}

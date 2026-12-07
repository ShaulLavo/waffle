import {
  atomicsWaitAsync,
  atomicsWaitAsyncFor,
  closePort,
  postPortMessage,
} from "../../proc/intrinsics/host.js";
import { concatBytes, encodeBytePath } from "../bytes.js";
import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js";
import type { BytePath, CallerContext, DirectoryEntry, EntryVersion, PathStat } from "../types.js";
import {
  decodeAppendReply,
  decodeDirectoryEntries,
  decodeEntryVersion,
  decodeFdPair,
  decodePathStat,
  decodePollResults,
  decodeRecvMsgPayload,
  encodePollFds,
  encodeSendMsgPayload,
  gatherFromIovecs,
  packTwoPaths,
  scatterIntoIovecs,
  totalIovecBytes,
  type IovecCursor,
} from "./codec.js";
import {
  DoorbellState,
  ERRNO_OWNER_LOST,
  FcntlFdCmd,
  FcntlLockCmd,
  LANE_PAYLOAD_BYTES,
  LaneState,
  MAX_FUSED_READ_BYTES,
  NAMESPACE_EPOCH_DISABLED,
  OpenFlagBit,
  PtyIoctlCmd,
  RenameFlagBit,
  ReplyFlagBit,
  SockFlagBit,
  StatFlagBit,
  VfsOpcode,
  VfsOwnerLostError,
  WORD_ARG0_HI,
  WORD_ARG0_LO,
  WORD_ARG1_HI,
  WORD_ARG1_LO,
  WORD_ARG2_HI,
  WORD_ARG2_LO,
  WORD_ATTACH_GENERATION,
  WORD_AUX_LEN,
  WORD_CANCEL,
  WORD_DOORBELL_STATE,
  WORD_ERRNO,
  WORD_FLAGS,
  WORD_FRAME_LEN,
  WORD_FRAME_SEQ,
  WORD_GUEST_FRAME_SEQ,
  WORD_NAMESPACE_EPOCH,
  WORD_OPCODE,
  WORD_OWNER_EPOCH,
  WORD_REPLY_EPOCH,
  WORD_REPLY_FLAGS,
  WORD_REPLY_INCARNATION,
  WORD_REQUEST_INCARNATION,
  WORD_RES_HI,
  WORD_RES_LO,
  WORD_STATE,
  WORD_TARGET_GENERATION,
  WORD_WAIT_SEQ,
  compareAttachGeneration,
  createLaneView,
  loadI64,
  storeI64,
  type LaneView,
} from "./lane-layout.js";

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
}

/** Signal hooks polled while a blocking synchronous call parks (structurally `LockWaitControl`). */
export interface SyncWaitControl {
  /** Throws to unwind the caller on a fatal signal; the kernel call is cancelled first. */
  checkActive?(): void;
  /** True while a signal is pending: the kernel call is cancelled and fails with `EINTR`. */
  interruptPending?(): boolean;
}

export interface AppendResult {
  readonly written: number;
  /** Offset just past the appended bytes. */
  readonly offset: number;
}

/** Bounded park between signal checks while a cancellable call blocks in the kernel. */
const SIGNAL_POLL_MS = 10;
/** Longest async park before a reply wait rechecks its lane, should a wake be lost. */
const REPLY_RECHECK_MS = 50;

type CachedStatEntry =
  | { readonly kind: "stat"; readonly stat: PathStat }
  | { readonly kind: "enoent" };

interface TerminalReply {
  readonly errno: number;
  readonly res: bigint;
  readonly payload: Uint8Array;
  readonly replyFlags: number;
  readonly replyEpoch: number;
}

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

const FLOCK_MODE_CODE: Readonly<Record<"unlock" | "shared" | "exclusive", number>> = {
  unlock: 0,
  shared: 1,
  exclusive: 2,
};

const SEEK_WHENCE_CODE: Readonly<Record<"set" | "current" | "end", number>> = {
  set: 0,
  current: 1,
  end: 2,
};

function encodeOpenFlags(options: {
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

/**
 * Guest-side VFS transport client (Spec Section 10 + frozen Phase 0 transport decision).
 * Enforces strictly one in-flight request per lane, matches request incarnations and frame
 * sequences on continuations/terminal replies, binds guest-local stat cache fills to both
 * `namespaceEpoch` and `callerGeneration`, and never supplies untrusted identity over SAB.
 */
export class VfsGuestClient {
  readonly view: LaneView;
  readonly ownerEpoch: number;

  private readonly port: MessagePort;
  private readonly attachGeneration: number;
  private attachReady: boolean;
  private cancelAttachWait: (() => void) | undefined;
  private attachCancelled = false;
  private caller: CallerContext;
  private callerGeneration = 1;
  private nextIncarnation = 1;
  private activeIncarnation = 0;
  private inFlight = false;
  private readonly maxStatCacheEntries: number;
  private readonly statCache = new Map<string, CachedStatEntry>();
  private statCacheEpoch = NAMESPACE_EPOCH_DISABLED;
  private statCacheHits = 0;
  private statCacheMisses = 0;

  constructor(options: GuestClientOptions) {
    this.view = createLaneView(options.laneId, options.sab);
    this.port = options.doorbellPort;
    this.ownerEpoch = options.ownerEpoch;
    this.attachGeneration =
      (options.attachGeneration ?? Atomics.load(this.view.ctrl, WORD_TARGET_GENERATION)) | 0;
    this.attachReady =
      this.attachGeneration === 0 ||
      Atomics.load(this.view.ctrl, WORD_ATTACH_GENERATION) === this.attachGeneration;
    this.caller = { ...options.caller, groups: Array.from(options.caller.groups ?? []) };
    this.maxStatCacheEntries = options.maxStatCacheEntries ?? 256;
  }

  get cacheStats(): { readonly hits: number; readonly misses: number; readonly size: number } {
    return {
      hits: this.statCacheHits,
      misses: this.statCacheMisses,
      size: this.statCache.size,
    };
  }

  /**
   * Notify client that the process's kernel-owned credentials changed.
   * Increments callerGeneration and flushes local cache so any in-flight stat reply from the
   * prior credentials is discarded instead of poisoning the cache under the new credentials.
   */
  setCaller(caller: CallerContext): void {
    this.caller = { ...caller, groups: Array.from(caller.groups ?? []) };
    this.callerGeneration++;
    this.statCache.clear();
    this.statCacheEpoch = NAMESPACE_EPOCH_DISABLED;
  }

  /** Request signal cancellation on the currently active syscall and wake the kernel. */
  requestCancel(): void {
    if (this.cancelAttachWait) {
      this.attachCancelled = true;
      this.cancelAttachWait();
      return;
    }
    if (!this.attachReady) return;
    Atomics.store(this.view.ctrl, WORD_CANCEL, 1);
    this.ringDoorbell();
  }

  close(): void {
    this.statCache.clear();
    closePort(this.port);
  }

  // ---- Synchronous Worker-Thread Entrypoints (real Atomics.wait) ----

  statSync(path: BytePath, follow = true): PathStat {
    const raw = encodeBytePath(path);
    const cached = this.tryStatCacheLookup(raw, follow);
    if (cached) return this.unwrapStatCacheHit(cached);
    const startGen = this.callerGeneration;
    const res = this.runSimpleSync(
      VfsOpcode.STAT,
      follow ? StatFlagBit.FOLLOW : 0,
      0n,
      0n,
      0n,
      raw,
    );
    return this.handleStatReply(raw, follow, startGen, res);
  }

  readFileSync(
    path: BytePath,
    maxBytes = MAX_FUSED_READ_BYTES,
  ): { readonly bytes: Uint8Array; readonly version: EntryVersion } {
    const raw = encodeBytePath(path);
    return this.withLaneSync((inc) => {
      this.writeSingleRequest(inc, VfsOpcode.READ_FILE_FUSED, 0, BigInt(maxBytes), 0n, 0n, raw);
      const combined = concatBytes(this.collectReadChunksSync(inc));
      const { version, next } = decodeEntryVersion(combined, 0);
      return { bytes: combined.subarray(next), version };
    });
  }

  openSync(
    path: BytePath,
    options: {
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
    },
  ): number {
    const res = this.runSimpleSync(
      VfsOpcode.OPEN,
      encodeOpenFlags(options),
      BigInt((options.mode ?? 0o666) & 0o7777),
      0n,
      0n,
      encodeBytePath(path),
    );
    return Number(this.unwrapSimple(res).res);
  }

  closeFdSync(fd: number): void {
    this.unwrapSimple(this.runSimpleSync(VfsOpcode.CLOSE, 0, BigInt(fd), 0n, 0n, EMPTY));
  }

  /** POSIX `umask` of this lane's process: set the mask to `mask & 0777`, return the previous one. */
  umaskSync(mask: number): number {
    const res = this.runSimpleSync(VfsOpcode.UMASK, 0, BigInt(mask & 0o777), 0n, 0n, EMPTY);
    return Number(this.unwrapSimple(res).res);
  }

  /** Check effective access permissions relative to `dirFd` (`VfsOpcode.ACCESS_AT`). */
  accessAtSync(
    dirFd: number,
    path: BytePath,
    amode: number,
    follow = true,
    rooted = false,
  ): { readonly errno: number; readonly isDirectory: boolean } {
    const flags = (follow ? StatFlagBit.FOLLOW : 0) | (rooted ? StatFlagBit.ROOTED : 0);
    const reply = this.runSimpleSync(
      VfsOpcode.ACCESS_AT,
      flags,
      BigInt(dirFd),
      BigInt(amode),
      0n,
      encodeBytePath(path),
    );
    return { errno: reply.errno, isDirectory: reply.errno === 0 && reply.res === 1n };
  }

  /** {@link umaskSync} for an owner that must not block. */
  async umask(mask: number): Promise<number> {
    const res = await this.runSimpleAsync(VfsOpcode.UMASK, 0, BigInt(mask & 0o777), 0n, 0n, EMPTY);
    return Number(this.unwrapSimple(res).res);
  }

  flockSync(
    fd: number,
    mode: "unlock" | "shared" | "exclusive",
    nonBlocking = false,
    control?: SyncWaitControl,
  ): void {
    const res = this.runSimpleSync(
      VfsOpcode.FLOCK,
      nonBlocking ? 1 : 0,
      BigInt(fd),
      BigInt(FLOCK_MODE_CODE[mode]),
      0n,
      EMPTY,
      control,
    );
    this.unwrapSimple(res);
  }

  readvSync(fd: number, iovecs: readonly Uint8Array[], offset?: bigint): number {
    const total = totalIovecBytes(iovecs);
    if (total === 0) return 0;
    return this.withLaneSync((inc) => {
      this.writeSingleRequest(
        inc,
        offset !== undefined ? VfsOpcode.PREAD : VfsOpcode.READ,
        0,
        BigInt(fd),
        offset ?? 0n,
        BigInt(total),
        EMPTY,
      );
      return this.collectReadIovecsSync(inc, iovecs);
    });
  }

  writevSync(fd: number, iovecs: readonly Uint8Array[], offset?: bigint): number {
    const total = totalIovecBytes(iovecs);
    if (total === 0) return 0;
    const opcode = offset !== undefined ? VfsOpcode.PWRITE : VfsOpcode.WRITE;
    return this.withLaneSync((inc) =>
      Number(this.streamWriteSync(inc, opcode, fd, offset ?? 0n, iovecs, total).res),
    );
  }

  /** Append every iovec at EOF as one atomic write of any size; returns the resulting offset. */
  appendvSync(fd: number, iovecs: readonly Uint8Array[]): AppendResult {
    const total = totalIovecBytes(iovecs);
    return this.withLaneSync((inc) =>
      decodeAppendReply(this.streamWriteSync(inc, VfsOpcode.APPEND_FD, fd, 0n, iovecs, total)),
    );
  }

  // ---- Async Entrypoints (Atomics.waitAsync / main-thread & test safe) ----

  async stat(path: BytePath, follow = true): Promise<PathStat> {
    const raw = encodeBytePath(path);
    const cached = this.tryStatCacheLookup(raw, follow);
    if (cached) return this.unwrapStatCacheHit(cached);
    const startGen = this.callerGeneration;
    const res = await this.runSimpleAsync(
      VfsOpcode.STAT,
      follow ? StatFlagBit.FOLLOW : 0,
      0n,
      0n,
      0n,
      raw,
    );
    return this.handleStatReply(raw, follow, startGen, res);
  }

  async fstat(fd: number): Promise<PathStat> {
    const res = this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.FSTAT, 0, BigInt(fd), 0n, 0n, EMPTY),
    );
    return decodePathStat(res.payload);
  }

  async open(
    path: BytePath,
    options: {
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
    },
  ): Promise<number> {
    const res = await this.runSimpleAsync(
      VfsOpcode.OPEN,
      encodeOpenFlags(options),
      BigInt((options.mode ?? 0o666) & 0o7777),
      0n,
      0n,
      encodeBytePath(path),
    );
    return Number(this.unwrapSimple(res).res);
  }

  async closeFd(fd: number): Promise<void> {
    this.unwrapSimple(await this.runSimpleAsync(VfsOpcode.CLOSE, 0, BigInt(fd), 0n, 0n, EMPTY));
  }

  async appendFd(fd: number, data: Uint8Array): Promise<AppendResult> {
    const iovecs = [data];
    return this.withLaneAsync(async (inc) =>
      decodeAppendReply(
        await this.streamWriteAsync(inc, VfsOpcode.APPEND_FD, fd, 0n, iovecs, data.byteLength),
      ),
    );
  }

  async dup(fd: number): Promise<number> {
    const res = await this.runSimpleAsync(VfsOpcode.DUP, 0, BigInt(fd), 0n, 0n, EMPTY);
    return Number(this.unwrapSimple(res).res);
  }

  read(fd: number, into: Uint8Array, offset?: bigint): Promise<number> {
    return this.readv(fd, [into], offset);
  }

  async readv(fd: number, iovecs: readonly Uint8Array[], offset?: bigint): Promise<number> {
    const total = totalIovecBytes(iovecs);
    if (total === 0) return 0;
    return this.withLaneAsync(async (inc) => {
      this.writeSingleRequest(
        inc,
        offset !== undefined ? VfsOpcode.PREAD : VfsOpcode.READ,
        0,
        BigInt(fd),
        offset ?? 0n,
        BigInt(total),
        EMPTY,
      );
      return this.collectReadIovecsAsync(inc, iovecs);
    });
  }

  write(fd: number, bytes: Uint8Array, offset?: bigint): Promise<number> {
    return this.writev(fd, [bytes], offset);
  }

  async writev(fd: number, iovecs: readonly Uint8Array[], offset?: bigint): Promise<number> {
    const total = totalIovecBytes(iovecs);
    if (total === 0) return 0;
    const opcode = offset !== undefined ? VfsOpcode.PWRITE : VfsOpcode.WRITE;
    return this.withLaneAsync(async (inc) =>
      Number((await this.streamWriteAsync(inc, opcode, fd, offset ?? 0n, iovecs, total)).res),
    );
  }

  async readFile(
    path: BytePath,
    maxBytes = MAX_FUSED_READ_BYTES,
  ): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }> {
    const raw = encodeBytePath(path);
    return this.withLaneAsync(async (inc) => {
      this.writeSingleRequest(inc, VfsOpcode.READ_FILE_FUSED, 0, BigInt(maxBytes), 0n, 0n, raw);
      const combined = concatBytes(await this.collectReadChunksAsync(inc));
      const { version, next } = decodeEntryVersion(combined, 0);
      return { bytes: combined.subarray(next), version };
    });
  }

  async seek(fd: number, offset: bigint, whence: "set" | "current" | "end"): Promise<bigint> {
    const res = await this.runSimpleAsync(
      VfsOpcode.SEEK,
      SEEK_WHENCE_CODE[whence],
      BigInt(fd),
      offset,
      0n,
      EMPTY,
    );
    return this.unwrapSimple(res).res;
  }

  async truncate(path: BytePath, size: bigint): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.TRUNCATE, 0, size, 0n, 0n, encodeBytePath(path)),
    );
  }

  async ftruncate(fd: number, size: bigint): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.FTRUNCATE, 0, BigInt(fd), size, 0n, EMPTY),
    );
  }

  async mkdir(path: BytePath, mode = 0o777): Promise<void> {
    await this.runPathModeOp(VfsOpcode.MKDIR, path, mode);
  }

  async unlink(path: BytePath): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.UNLINK, 0, 0n, 0n, 0n, encodeBytePath(path)),
    );
  }

  async rmdir(path: BytePath): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.RMDIR, 0, 0n, 0n, 0n, encodeBytePath(path)),
    );
  }

  async rename(
    from: BytePath,
    to: BytePath,
    options: { readonly noReplace?: boolean; readonly exchange?: boolean } = {},
  ): Promise<void> {
    let flags = 0;
    if (options.noReplace) flags |= RenameFlagBit.NOREPLACE;
    if (options.exchange) flags |= RenameFlagBit.EXCHANGE;
    this.unwrapSimple(
      await this.runTwoPathAsync(VfsOpcode.RENAME, flags, encodeBytePath(from), encodeBytePath(to)),
    );
  }

  async link(existing: BytePath, destination: BytePath): Promise<void> {
    this.unwrapSimple(
      await this.runTwoPathAsync(
        VfsOpcode.LINK,
        0,
        encodeBytePath(existing),
        encodeBytePath(destination),
      ),
    );
  }

  async symlink(target: BytePath, destination: BytePath): Promise<void> {
    this.unwrapSimple(
      await this.runTwoPathAsync(
        VfsOpcode.SYMLINK,
        0,
        encodeBytePath(target),
        encodeBytePath(destination),
      ),
    );
  }

  async readlink(path: BytePath): Promise<Uint8Array> {
    const res = await this.runSimpleAsync(VfsOpcode.READLINK, 0, 0n, 0n, 0n, encodeBytePath(path));
    return this.unwrapSimple(res).payload;
  }

  async chmod(path: BytePath, mode: number): Promise<void> {
    await this.runPathModeOp(VfsOpcode.CHMOD, path, mode);
  }

  private async runPathModeOp(opcode: number, path: BytePath, mode: number): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(opcode, 0, BigInt(mode & 0o7777), 0n, 0n, encodeBytePath(path)),
    );
  }

  async setTimes(path: BytePath, atimeNs: bigint, mtimeNs: bigint, follow = true): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(
        VfsOpcode.SET_TIMES,
        follow ? StatFlagBit.FOLLOW : 0,
        atimeNs,
        mtimeNs,
        0n,
        encodeBytePath(path),
      ),
    );
  }

  async sync(fd = -1): Promise<void> {
    this.unwrapSimple(await this.runSimpleAsync(VfsOpcode.SYNC, 0, BigInt(fd), 0n, 0n, EMPTY));
  }

  async flock(
    fd: number,
    mode: "unlock" | "shared" | "exclusive",
    nonBlocking = false,
  ): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(
        VfsOpcode.FLOCK,
        nonBlocking ? 1 : 0,
        BigInt(fd),
        BigInt(FLOCK_MODE_CODE[mode]),
        0n,
        EMPTY,
      ),
    );
  }

  async readdir(path: BytePath, limit = 128): Promise<readonly DirectoryEntry[]> {
    const res = this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.READDIR, 0, BigInt(limit), 0n, 0n, encodeBytePath(path)),
    );
    return decodeDirectoryEntries(res.payload);
  }

  /** Open a path relative to a directory descriptor. */
  async openAt(
    dirFd: number,
    relPath: BytePath,
    options: {
      readonly access: "read" | "write" | "readwrite";
      readonly create?: boolean;
      readonly truncate?: boolean;
      readonly append?: boolean;
      readonly noFollow?: boolean;
      readonly directory?: boolean;
      readonly cloexec?: boolean;
      readonly nonBlock?: boolean;
      /** Mode for a created file, before the process umask. */
      readonly mode?: number;
    },
  ): Promise<number> {
    let flags = 0;
    if (options.access === "read" || options.access === "readwrite") flags |= OpenFlagBit.READ;
    if (options.access === "write" || options.access === "readwrite") flags |= OpenFlagBit.WRITE;
    if (options.create) flags |= OpenFlagBit.CREATE;
    if (options.truncate) flags |= OpenFlagBit.TRUNCATE;
    if (options.append) flags |= OpenFlagBit.APPEND;
    if (options.noFollow) flags |= OpenFlagBit.NOFOLLOW;
    if (options.directory) flags |= OpenFlagBit.DIRECTORY;
    if (options.cloexec) flags |= OpenFlagBit.CLOEXEC;
    if (options.nonBlock) flags |= OpenFlagBit.NONBLOCK;
    const res = this.unwrapSimple(
      await this.runSimpleAsync(
        VfsOpcode.OPENAT,
        flags,
        BigInt(dirFd),
        BigInt((options.mode ?? 0o644) & 0o7777),
        0n,
        encodeBytePath(relPath),
      ),
    );
    return Number(res.res);
  }

  // ---- Phase 2 Canonical Syscalls (K5-K9) ----

  async dup2(
    oldFd: number,
    newFd: number,
    options?: { readonly cloexec?: boolean; readonly isDup3?: boolean },
  ): Promise<number> {
    const flags = (options?.isDup3 ? 1 : 0) | (options?.cloexec ? OpenFlagBit.CLOEXEC : 0);
    const res = this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.DUP2, flags, BigInt(oldFd), BigInt(newFd), 0n, EMPTY),
    );
    return Number(res.res);
  }

  async fcntlFd(fd: number, cmd: number, arg = 0n): Promise<bigint> {
    const res = this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.FCNTL_FD, cmd, BigInt(fd), arg, 0n, EMPTY),
    );
    return res.res;
  }

  async fcntlLock(
    fd: number,
    options: {
      readonly style: "posix" | "ofd";
      readonly type: "unlock" | "shared" | "exclusive";
      readonly start?: bigint;
      readonly length?: bigint;
      readonly wait?: boolean;
    },
  ): Promise<void> {
    const flags = encodeFcntlLockFlags(options.style, options.type, Boolean(options.wait));
    this.unwrapSimple(
      await this.runSimpleAsync(
        VfsOpcode.FCNTL_LOCK,
        flags,
        BigInt(fd),
        options.start ?? 0n,
        options.length ?? 0n,
        EMPTY,
      ),
    );
  }

  async fcntlGetLock(
    fd: number,
    options: {
      readonly style: "posix" | "ofd";
      readonly type: "shared" | "exclusive";
      readonly start?: bigint;
      readonly length?: bigint;
    },
  ): Promise<
    | {
        readonly type: "shared" | "exclusive";
        readonly pid: number;
        readonly start: bigint;
        readonly length: bigint;
      }
    | undefined
  > {
    const cmd = options.style === "ofd" ? FcntlLockCmd.OFD_GETLK : FcntlLockCmd.POSIX_GETLK;
    const flags = cmd | (FLOCK_MODE_CODE[options.type] << 8);
    const res = this.unwrapSimple(
      await this.runSimpleAsync(
        VfsOpcode.FCNTL_LOCK,
        flags,
        BigInt(fd),
        options.start ?? 0n,
        options.length ?? 0n,
        EMPTY,
      ),
    );
    if (res.res === 0n || res.payload.byteLength < 24) return undefined;
    const v = new DataView(res.payload.buffer, res.payload.byteOffset, 24);
    return {
      type: v.getInt32(0, true) === 2 ? "exclusive" : "shared",
      pid: v.getInt32(4, true),
      start: v.getBigInt64(8, true),
      length: v.getBigInt64(16, true),
    };
  }

  async chdir(path: BytePath): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.CHDIR, 0, 0n, 0n, 0n, encodeBytePath(path)),
    );
  }

  async getcwd(): Promise<Uint8Array> {
    const res = this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.GETCWD, 0, 0n, 0n, 0n, EMPTY),
    );
    return res.payload.slice();
  }

  async pipe(options?: {
    readonly cloexec?: boolean;
    readonly nonBlock?: boolean;
  }): Promise<readonly [number, number]> {
    const flags =
      (options?.cloexec ? OpenFlagBit.CLOEXEC : 0) | (options?.nonBlock ? OpenFlagBit.NONBLOCK : 0);
    const res = this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.PIPE, flags, 0n, 0n, 0n, EMPTY),
    );
    const v = new DataView(res.payload.buffer, res.payload.byteOffset, 8);
    return [v.getInt32(0, true), v.getInt32(4, true)];
  }

  async poll(
    fds: readonly { readonly fd: number; readonly events: number }[],
    timeoutMs = -1,
  ): Promise<readonly { readonly fd: number; readonly revents: number }[]> {
    const res = this.unwrapSimple(
      await this.runSimpleAsync(
        VfsOpcode.POLL,
        0,
        BigInt(fds.length),
        BigInt(timeoutMs),
        0n,
        encodePollFds(fds),
      ),
    );
    return decodePollResults(res);
  }

  pollSync(
    fds: readonly { readonly fd: number; readonly events: number }[],
    timeoutMs = -1,
  ): readonly { readonly fd: number; readonly revents: number }[] {
    const res = this.unwrapSimple(
      this.runSimpleSync(
        VfsOpcode.POLL,
        0,
        BigInt(fds.length),
        BigInt(timeoutMs),
        0n,
        encodePollFds(fds),
      ),
    );
    return decodePollResults(res);
  }

  fcntlFdSync(fd: number, cmd: number, arg = 0n): bigint {
    return this.unwrapSimple(
      this.runSimpleSync(VfsOpcode.FCNTL_FD, cmd, BigInt(fd), arg, 0n, EMPTY),
    ).res;
  }

  fcntlLockSync(
    fd: number,
    options: {
      readonly style: "posix" | "ofd";
      readonly type: "unlock" | "shared" | "exclusive";
      readonly start?: bigint;
      readonly length?: bigint;
      readonly wait?: boolean;
      readonly control?: SyncWaitControl;
    },
  ): void {
    const flags = encodeFcntlLockFlags(options.style, options.type, Boolean(options.wait));
    this.unwrapSimple(
      this.runSimpleSync(
        VfsOpcode.FCNTL_LOCK,
        flags,
        BigInt(fd),
        options.start ?? 0n,
        options.length ?? 0n,
        EMPTY,
        options.control,
      ),
    );
  }

  getcwdSync(): Uint8Array {
    return this.unwrapSimple(
      this.runSimpleSync(VfsOpcode.GETCWD, 0, 0n, 0n, 0n, EMPTY),
    ).payload.slice();
  }

  socketpairSync(options?: {
    readonly type?: "stream" | "dgram";
    readonly cloexec?: boolean;
    readonly nonBlock?: boolean;
  }): readonly [number, number] {
    const res = this.unwrapSimple(
      this.runSimpleSync(VfsOpcode.SOCK_PAIR, encodeSockFlags(options), 0n, 0n, 0n, EMPTY),
    );
    return decodeFdPair(res.payload);
  }

  sendMsgSync(
    fd: number,
    data: Uint8Array,
    fds: readonly number[] = [],
    options?: { readonly nonBlock?: boolean },
  ): number {
    const res = this.unwrapSimple(
      this.runSimpleSync(
        VfsOpcode.SOCK_SEND,
        options?.nonBlock ? SockFlagBit.NONBLOCK : 0,
        BigInt(fd),
        0n,
        0n,
        encodeSendMsgPayload(data, fds),
      ),
    );
    return Number(res.res);
  }

  recvMsgSync(
    fd: number,
    maxBytes = 4096,
    options?: { readonly nonBlock?: boolean; readonly cmsgCloexec?: boolean },
  ): { readonly data: Uint8Array; readonly fds: readonly number[] } {
    const flags =
      (options?.nonBlock ? SockFlagBit.NONBLOCK : 0) |
      (options?.cmsgCloexec ? SockFlagBit.CMSG_CLOEXEC : 0);
    const res = this.unwrapSimple(
      this.runSimpleSync(VfsOpcode.SOCK_RECV, flags, BigInt(fd), BigInt(maxBytes), 0n, EMPTY),
    );
    return decodeRecvMsgPayload(res.payload);
  }

  ptyIoctlSync(
    fd: number,
    cmd: number,
    arg1 = 0n,
    arg2 = 0n,
    payload: Uint8Array = EMPTY,
  ): { readonly res: bigint; readonly payload: Uint8Array } {
    const out = this.unwrapSimple(
      this.runSimpleSync(VfsOpcode.PTY_IOCTL, cmd, BigInt(fd), arg1, arg2, payload),
    );
    return { res: out.res, payload: out.payload.slice() };
  }

  async socket(options?: {
    readonly type?: "stream" | "dgram";
    readonly cloexec?: boolean;
    readonly nonBlock?: boolean;
  }): Promise<number> {
    const flags =
      (options?.type === "dgram" ? SockFlagBit.DGRAM : 0) |
      (options?.cloexec ? SockFlagBit.CLOEXEC : 0) |
      (options?.nonBlock ? SockFlagBit.NONBLOCK : 0);
    const res = this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.SOCK_CREATE, flags, 0n, 0n, 0n, EMPTY),
    );
    return Number(res.res);
  }

  async socketpair(options?: {
    readonly type?: "stream" | "dgram";
    readonly cloexec?: boolean;
    readonly nonBlock?: boolean;
  }): Promise<readonly [number, number]> {
    const res = this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.SOCK_PAIR, encodeSockFlags(options), 0n, 0n, 0n, EMPTY),
    );
    return decodeFdPair(res.payload);
  }

  async bind(fd: number, path: BytePath): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.SOCK_BIND, 0, BigInt(fd), 0n, 0n, encodeBytePath(path)),
    );
  }

  async listen(fd: number, backlog = 128): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.SOCK_LISTEN, 0, BigInt(fd), BigInt(backlog), 0n, EMPTY),
    );
  }

  async accept(
    fd: number,
    options?: { readonly cloexec?: boolean; readonly nonBlock?: boolean },
  ): Promise<number> {
    const flags =
      (options?.cloexec ? SockFlagBit.CLOEXEC : 0) | (options?.nonBlock ? SockFlagBit.NONBLOCK : 0);
    const res = this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.SOCK_ACCEPT, flags, BigInt(fd), 0n, 0n, EMPTY),
    );
    return Number(res.res);
  }

  async connect(fd: number, path: BytePath): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(
        VfsOpcode.SOCK_CONNECT,
        0,
        BigInt(fd),
        0n,
        0n,
        encodeBytePath(path),
      ),
    );
  }

  async sendMsg(
    fd: number,
    data: Uint8Array,
    fds: readonly number[] = [],
    options?: { readonly nonBlock?: boolean },
  ): Promise<number> {
    const res = this.unwrapSimple(
      await this.runSimpleAsync(
        VfsOpcode.SOCK_SEND,
        options?.nonBlock ? SockFlagBit.NONBLOCK : 0,
        BigInt(fd),
        0n,
        0n,
        encodeSendMsgPayload(data, fds),
      ),
    );
    return Number(res.res);
  }

  async recvMsg(
    fd: number,
    maxBytes = 4096,
    options?: { readonly nonBlock?: boolean; readonly cmsgCloexec?: boolean },
  ): Promise<{ readonly data: Uint8Array; readonly fds: readonly number[] }> {
    const flags =
      (options?.nonBlock ? SockFlagBit.NONBLOCK : 0) |
      (options?.cmsgCloexec ? SockFlagBit.CMSG_CLOEXEC : 0);
    const res = this.unwrapSimple(
      await this.runSimpleAsync(
        VfsOpcode.SOCK_RECV,
        flags,
        BigInt(fd),
        BigInt(maxBytes),
        0n,
        EMPTY,
      ),
    );
    return decodeRecvMsgPayload(res.payload);
  }

  async shutdown(fd: number, how: number): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.SOCK_SHUTDOWN, 0, BigInt(fd), BigInt(how), 0n, EMPTY),
    );
  }

  async ptyIoctl(
    fd: number,
    cmd: number,
    arg1 = 0n,
    arg2 = 0n,
    payload: Uint8Array = EMPTY,
  ): Promise<{ readonly res: bigint; readonly payload: Uint8Array }> {
    const out = this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.PTY_IOCTL, cmd, BigInt(fd), arg1, arg2, payload),
    );
    return { res: out.res, payload: out.payload.slice() };
  }

  /** Helper exposing FcntlFdCmd / PtyIoctlCmd constants cleanly. */
  static readonly fcntlCmd = FcntlFdCmd;
  static readonly ptyCmd = PtyIoctlCmd;

  // ---- Exclusive Lane Lock & Protocol Helpers ----

  private acquireLane(): number {
    this.assertOwnerLive();
    if (this.inFlight) {
      throw new VfsErrnoError(Errno.EBUSY, "VFS lane already has an active request");
    }
    this.inFlight = true;
    const inc = this.nextIncarnation++;
    this.activeIncarnation = inc;
    return inc;
  }

  private withLaneSync<T>(fn: (inc: number) => T, control?: SyncWaitControl): T {
    const inc = this.acquireLane();
    try {
      this.waitForAttachSync(control);
      return fn(inc);
    } finally {
      this.inFlight = false;
    }
  }

  private async withLaneAsync<T>(fn: (inc: number) => Promise<T>): Promise<T> {
    const inc = this.acquireLane();
    try {
      if (!this.attachReady && !this.checkAttachReady()) {
        await this.waitForAttachAsync();
        this.finishAttachWait();
      }
      return await fn(inc);
    } finally {
      this.cancelAttachWait = undefined;
      this.attachCancelled = false;
      this.inFlight = false;
    }
  }

  private waitForAttachSync(control?: SyncWaitControl): void {
    if (this.attachReady) return;
    const ctrl = this.view.ctrl;
    while (true) {
      const seq = Atomics.load(ctrl, WORD_WAIT_SEQ);
      if (this.checkAttachReady()) return;
      if (control) {
        control.checkActive?.();
        if (control.interruptPending?.() === true) {
          throw new VfsErrnoError(Errno.EINTR, "VFS call interrupted while awaiting lane attach");
        }
      }
      Atomics.wait(ctrl, WORD_WAIT_SEQ, seq, control ? SIGNAL_POLL_MS : undefined);
    }
  }

  private async waitForAttachAsync(): Promise<void> {
    const cancel = Promise.withResolvers<void>();
    this.attachCancelled = false;
    this.cancelAttachWait = cancel.resolve;
    await this.pollAttachReadyAsync(cancel.promise);
  }

  /**
   * Release the local attach-cancel gate right before `fn(inc)` publishes synchronously, so a
   * `requestCancel()` queued after `checkAttachReady()` cannot slip into `WORD_CANCEL` early.
   */
  private finishAttachWait(): void {
    const cancelled = this.attachCancelled;
    this.cancelAttachWait = undefined;
    this.attachCancelled = false;
    if (cancelled) {
      throw new VfsErrnoError(Errno.EINTR, "VFS call interrupted while awaiting lane attach");
    }
  }

  private async pollAttachReadyAsync(cancelled: Promise<void>): Promise<void> {
    const ctrl = this.view.ctrl;
    while (true) {
      if (this.attachCancelled) {
        throw new VfsErrnoError(Errno.EINTR, "VFS call interrupted while awaiting lane attach");
      }
      const seq = Atomics.load(ctrl, WORD_WAIT_SEQ);
      if (this.checkAttachReady()) return;
      await Promise.race([this.waitForSeqChangeAsync(seq), cancelled]);
    }
  }

  private checkAttachReady(): boolean {
    this.assertOwnerLive();
    const ctrl = this.view.ctrl;
    if (Atomics.load(ctrl, WORD_STATE) === LaneState.OWNER_LOST) {
      throw new VfsOwnerLostError();
    }
    const order = compareAttachGeneration(
      Atomics.load(ctrl, WORD_ATTACH_GENERATION),
      this.attachGeneration,
    );
    if (order < 0) return false;
    if (order > 0) {
      throw new VfsOwnerLostError("Filesystem lane attachment was replaced");
    }
    this.attachReady = true;
    return true;
  }

  private runSimpleSync(
    opcode: number,
    flags: number,
    arg0: bigint,
    arg1: bigint,
    arg2: bigint,
    payload: Uint8Array,
    control?: SyncWaitControl,
  ): TerminalReply {
    return this.withLaneSync((inc) => {
      this.writeSingleRequest(inc, opcode, flags, arg0, arg1, arg2, payload);
      const st = control ? this.waitCancellableSync(control) : this.waitForNonActiveSync();
      if (st === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
      return this.collectTerminalReply(inc);
    }, control);
  }

  /**
   * Park in bounded slices, cancelling the kernel call once a signal is pending or the process
   * must unwind. An unwind is rethrown only after the kernel settles, so the lane stays usable.
   */
  private waitCancellableSync(control: SyncWaitControl): number {
    const ctrl = this.view.ctrl;
    let unwind: { readonly error: unknown } | undefined;
    let cancelled = false;
    while (true) {
      const seq = Atomics.load(ctrl, WORD_WAIT_SEQ);
      const st = this.settledLaneState();
      if (st !== undefined) {
        if (unwind) throw unwind.error;
        return st;
      }
      if (!cancelled) {
        unwind = pollActive(control);
        cancelled = unwind !== undefined || control.interruptPending?.() === true;
        if (cancelled) this.requestCancel();
      }
      Atomics.wait(ctrl, WORD_WAIT_SEQ, seq, cancelled ? undefined : SIGNAL_POLL_MS);
    }
  }

  private settledLaneState(): number | undefined {
    const ctrl = this.view.ctrl;
    const st = Atomics.load(ctrl, WORD_STATE);
    if (st === LaneState.DONE || st === LaneState.FRAME_TO_GUEST || st === LaneState.OWNER_LOST) {
      return st;
    }
    if (Atomics.load(ctrl, WORD_OWNER_EPOCH) !== this.ownerEpoch) return LaneState.OWNER_LOST;
    return undefined;
  }

  private runSimpleAsync(
    opcode: number,
    flags: number,
    arg0: bigint,
    arg1: bigint,
    arg2: bigint,
    payload: Uint8Array,
  ): Promise<TerminalReply> {
    return this.withLaneAsync(async (inc) => {
      this.writeSingleRequest(inc, opcode, flags, arg0, arg1, arg2, payload);
      const st = await this.waitForNonActiveAsync();
      if (st === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
      return this.collectTerminalReply(inc);
    });
  }

  private runTwoPathAsync(
    opcode: number,
    flags: number,
    first: Uint8Array,
    second: Uint8Array,
  ): Promise<TerminalReply> {
    return this.withLaneAsync(async (inc) => {
      const { primaryLen, auxLen } = packTwoPaths(first, second, this.view.payload);
      this.publishHeader(inc, opcode, flags, 0n, 0n, 0n, primaryLen, auxLen);
      const st = await this.waitForNonActiveAsync();
      if (st === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
      return this.collectTerminalReply(inc);
    });
  }

  private assertOwnerLive(): void {
    const epoch = Atomics.load(this.view.ctrl, WORD_OWNER_EPOCH);
    if (epoch !== this.ownerEpoch || epoch === 0) {
      this.statCache.clear();
      this.statCacheEpoch = NAMESPACE_EPOCH_DISABLED;
      throw new VfsOwnerLostError();
    }
  }

  private statCacheKey(rawPath: Uint8Array, follow: boolean): string {
    const grp = (this.caller.groups ?? []).join(",");
    return `${this.caller.uid}:${this.caller.gid}:${grp}:${follow ? 1 : 0}:${bytesToHex(rawPath)}`;
  }

  private tryStatCacheLookup(rawPath: Uint8Array, follow: boolean): CachedStatEntry | undefined {
    this.assertOwnerLive();
    if (this.maxStatCacheEntries <= 0) return undefined;
    if (rawPath.byteLength === 0 || rawPath[0] !== 0x2f) return undefined;
    const curEpoch = Atomics.load(this.view.ctrl, WORD_NAMESPACE_EPOCH);
    if (curEpoch === NAMESPACE_EPOCH_DISABLED || curEpoch !== this.statCacheEpoch) {
      this.statCache.clear();
      this.statCacheEpoch = curEpoch;
      this.statCacheMisses++;
      return undefined;
    }
    const key = this.statCacheKey(rawPath, follow);
    const hit = this.statCache.get(key);
    if (!hit) {
      this.statCacheMisses++;
      return undefined;
    }
    this.assertOwnerLive();
    if (Atomics.load(this.view.ctrl, WORD_NAMESPACE_EPOCH) !== curEpoch) {
      this.statCache.clear();
      this.statCacheMisses++;
      return undefined;
    }
    this.statCache.delete(key);
    this.statCache.set(key, hit);
    this.statCacheHits++;
    return hit;
  }

  private unwrapStatCacheHit(entry: CachedStatEntry): PathStat {
    if (entry.kind === "enoent") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist");
    return clonePathStat(entry.stat);
  }

  private maybeCacheStat(
    rawPath: Uint8Array,
    follow: boolean,
    startGen: number,
    replyFlags: number,
    replyEpoch: number,
    entry: CachedStatEntry,
  ): void {
    if (startGen !== this.callerGeneration) return;
    if (this.maxStatCacheEntries <= 0) return;
    if ((replyFlags & ReplyFlagBit.CACHEABLE) === 0 || replyEpoch === NAMESPACE_EPOCH_DISABLED) {
      return;
    }
    if (rawPath.byteLength === 0 || rawPath[0] !== 0x2f) return;
    if (Atomics.load(this.view.ctrl, WORD_NAMESPACE_EPOCH) !== replyEpoch) return;
    if (this.statCacheEpoch !== replyEpoch) {
      this.statCache.clear();
      this.statCacheEpoch = replyEpoch;
    }
    const key = this.statCacheKey(rawPath, follow);
    if (this.statCache.has(key)) {
      this.statCache.delete(key);
    } else if (this.statCache.size >= this.maxStatCacheEntries) {
      const oldest = this.statCache.keys().next().value;
      if (oldest !== undefined) this.statCache.delete(oldest);
    }
    this.statCache.set(key, entry);
  }

  private handleStatReply(
    rawPath: Uint8Array,
    follow: boolean,
    startGen: number,
    res: TerminalReply,
  ): PathStat {
    if (res.errno === Errno.ENOENT) {
      this.maybeCacheStat(rawPath, follow, startGen, res.replyFlags, res.replyEpoch, {
        kind: "enoent",
      });
      throw new VfsErrnoError(Errno.ENOENT, "Path does not exist");
    }
    if (res.errno !== 0) {
      throw new VfsErrnoError(res.errno as ErrnoCode, `VFS stat failed (${res.errno})`);
    }
    const stat = decodePathStat(res.payload);
    this.maybeCacheStat(rawPath, follow, startGen, res.replyFlags, res.replyEpoch, {
      kind: "stat",
      stat: clonePathStat(stat),
    });
    return stat;
  }

  private writeSingleRequest(
    inc: number,
    opcode: number,
    flags: number,
    arg0: bigint,
    arg1: bigint,
    arg2: bigint,
    payload: Uint8Array,
  ): void {
    if (payload.byteLength > LANE_PAYLOAD_BYTES) {
      throw new VfsErrnoError(Errno.ERANGE, "Request payload exceeds 64 KiB lane");
    }
    if (payload.byteLength > 0) this.view.payload.set(payload, 0);
    this.publishHeader(inc, opcode, flags, arg0, arg1, arg2, payload.byteLength, 0);
  }

  private publishHeader(
    inc: number,
    opcode: number,
    flags: number,
    arg0: bigint,
    arg1: bigint,
    arg2: bigint,
    frameLen: number,
    auxLen: number,
  ): void {
    const ctrl = this.view.ctrl;
    Atomics.store(ctrl, WORD_OPCODE, opcode);
    Atomics.store(ctrl, WORD_FLAGS, flags);
    storeI64(ctrl, WORD_ARG0_LO, WORD_ARG0_HI, arg0);
    storeI64(ctrl, WORD_ARG1_LO, WORD_ARG1_HI, arg1);
    storeI64(ctrl, WORD_ARG2_LO, WORD_ARG2_HI, arg2);
    Atomics.store(ctrl, WORD_FRAME_LEN, frameLen);
    Atomics.store(ctrl, WORD_AUX_LEN, auxLen);
    Atomics.store(ctrl, WORD_CANCEL, 0);
    Atomics.store(ctrl, WORD_GUEST_FRAME_SEQ, 0);
    Atomics.store(ctrl, WORD_REQUEST_INCARNATION, inc);
    Atomics.store(ctrl, WORD_STATE, LaneState.REQUEST_READY);
    this.ringDoorbell();
  }

  private ringDoorbell(): void {
    const prev = Atomics.compareExchange(
      this.view.ctrl,
      WORD_DOORBELL_STATE,
      DoorbellState.IDLE,
      DoorbellState.SCHEDULED,
    );
    if (prev !== DoorbellState.IDLE) return;
    if (Atomics.notify(this.view.ctrl, WORD_DOORBELL_STATE, 1) === 0) postPortMessage(this.port, 0);
  }

  private waitForNonActiveSync(): number {
    const ctrl = this.view.ctrl;
    while (true) {
      const seq = Atomics.load(ctrl, WORD_WAIT_SEQ);
      const st = Atomics.load(ctrl, WORD_STATE);
      if (st === LaneState.DONE || st === LaneState.FRAME_TO_GUEST || st === LaneState.OWNER_LOST) {
        return st;
      }
      if (Atomics.load(ctrl, WORD_OWNER_EPOCH) !== this.ownerEpoch) return LaneState.OWNER_LOST;
      Atomics.wait(ctrl, WORD_WAIT_SEQ, seq);
    }
  }

  private async waitForNonActiveAsync(): Promise<number> {
    const ctrl = this.view.ctrl;
    while (true) {
      const seq = Atomics.load(ctrl, WORD_WAIT_SEQ);
      const st = Atomics.load(ctrl, WORD_STATE);
      if (st === LaneState.DONE || st === LaneState.FRAME_TO_GUEST || st === LaneState.OWNER_LOST) {
        return st;
      }
      if (Atomics.load(ctrl, WORD_OWNER_EPOCH) !== this.ownerEpoch) return LaneState.OWNER_LOST;
      await this.waitForSeqChangeAsync(seq);
    }
  }

  /** Park until the kernel bumps the wait sequence, or poll a timer without `Atomics.waitAsync`. */
  private async waitForSeqChangeAsync(seq: number): Promise<void> {
    if (!atomicsWaitAsync) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
      return;
    }
    // A bounded wait: WebKit can lose a waitAsync wake (plans/browser-workarounds.md).
    const res = atomicsWaitAsyncFor(this.view.ctrl, WORD_WAIT_SEQ, seq, REPLY_RECHECK_MS);
    if (res.async) await res.value;
  }

  private assertFrameMatch(inc: number, expectedFrameSeq: number): void {
    const ctrl = this.view.ctrl;
    const replyInc = Atomics.load(ctrl, WORD_REPLY_INCARNATION);
    const frameSeq = Atomics.load(ctrl, WORD_FRAME_SEQ);
    if (replyInc !== inc || frameSeq !== expectedFrameSeq) {
      throw new VfsErrnoError(Errno.EIO, "VFS transport frame sequence/incarnation mismatch");
    }
  }

  private collectTerminalReply(inc: number): TerminalReply {
    this.assertOwnerLive();
    const ctrl = this.view.ctrl;
    const errno = Atomics.load(ctrl, WORD_ERRNO);
    if (errno === ERRNO_OWNER_LOST) throw new VfsOwnerLostError();
    if (Atomics.load(ctrl, WORD_REPLY_INCARNATION) !== inc) {
      throw new VfsErrnoError(Errno.EIO, "VFS transport terminal reply incarnation mismatch");
    }
    const res = loadI64(ctrl, WORD_RES_LO, WORD_RES_HI);
    const len = Math.max(0, Math.min(LANE_PAYLOAD_BYTES, Atomics.load(ctrl, WORD_FRAME_LEN)));
    const payload = this.view.payload.slice(0, len);
    const replyFlags = Atomics.load(ctrl, WORD_REPLY_FLAGS);
    const replyEpoch = Atomics.load(ctrl, WORD_REPLY_EPOCH);
    Atomics.store(ctrl, WORD_STATE, LaneState.IDLE);
    return { errno, res, payload, replyFlags, replyEpoch };
  }

  private unwrapSimple(reply: TerminalReply): {
    readonly res: bigint;
    readonly payload: Uint8Array;
  } {
    if (reply.errno !== 0) {
      throw new VfsErrnoError(reply.errno as ErrnoCode, `VFS syscall failed (${reply.errno})`);
    }
    return reply;
  }

  private ackReadFrame(
    inc: number,
    expectedSeq: number,
    onChunk: (chunk: Uint8Array) => void,
  ): boolean {
    this.assertOwnerLive();
    this.assertFrameMatch(inc, expectedSeq);
    const len = Math.max(
      0,
      Math.min(LANE_PAYLOAD_BYTES, Atomics.load(this.view.ctrl, WORD_FRAME_LEN)),
    );
    const copy = this.view.payload.slice(0, len);
    Atomics.store(this.view.ctrl, WORD_GUEST_FRAME_SEQ, expectedSeq);
    // Mutually exclusive CAS so guest ACK can never overwrite a concurrent terminal DONE/OWNER_LOST!
    const prev = Atomics.compareExchange(
      this.view.ctrl,
      WORD_STATE,
      LaneState.FRAME_TO_GUEST,
      LaneState.IN_PROGRESS,
    );
    if (prev !== LaneState.FRAME_TO_GUEST) return false;
    onChunk(copy);
    this.ringDoorbell();
    return true;
  }

  private collectReadChunksSync(inc: number): Uint8Array[] {
    const chunks: Uint8Array[] = [];
    let seq = 1;
    while (true) {
      const st = this.waitForNonActiveSync();
      if (st === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
      if (st !== LaneState.FRAME_TO_GUEST) break;
      if (!this.ackReadFrame(inc, seq++, (chunk) => chunks.push(chunk))) continue;
    }
    const term = this.unwrapSimple(this.collectTerminalReply(inc));
    if (term.payload.byteLength > 0) chunks.push(term.payload);
    return chunks;
  }

  private async collectReadChunksAsync(inc: number): Promise<Uint8Array[]> {
    const chunks: Uint8Array[] = [];
    let seq = 1;
    while (true) {
      const st = await this.waitForNonActiveAsync();
      if (st === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
      if (st !== LaneState.FRAME_TO_GUEST) break;
      if (!this.ackReadFrame(inc, seq++, (chunk) => chunks.push(chunk))) continue;
    }
    const term = this.unwrapSimple(this.collectTerminalReply(inc));
    if (term.payload.byteLength > 0) chunks.push(term.payload);
    return chunks;
  }

  private finishReadIovecs(
    inc: number,
    iovecs: readonly Uint8Array[],
    cursor: IovecCursor,
  ): number {
    const term = this.unwrapSimple(this.collectTerminalReply(inc));
    if (term.payload.byteLength > 0) {
      scatterIntoIovecs(term.payload, term.payload.byteLength, iovecs, cursor);
    }
    return Number(term.res);
  }

  private collectReadIovecsSync(inc: number, iovecs: readonly Uint8Array[]): number {
    const cursor: IovecCursor = { index: 0, offset: 0 };
    let seq = 1;
    while (true) {
      const st = this.waitForNonActiveSync();
      if (st === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
      if (st !== LaneState.FRAME_TO_GUEST) break;
      const acked = this.ackReadFrame(inc, seq++, (chunk) =>
        scatterIntoIovecs(chunk, chunk.byteLength, iovecs, cursor),
      );
      if (!acked) continue;
    }
    return this.finishReadIovecs(inc, iovecs, cursor);
  }

  private async collectReadIovecsAsync(
    inc: number,
    iovecs: readonly Uint8Array[],
  ): Promise<number> {
    const cursor: IovecCursor = { index: 0, offset: 0 };
    let seq = 1;
    while (true) {
      const st = await this.waitForNonActiveAsync();
      if (st === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
      if (st !== LaneState.FRAME_TO_GUEST) break;
      const acked = this.ackReadFrame(inc, seq++, (chunk) =>
        scatterIntoIovecs(chunk, chunk.byteLength, iovecs, cursor),
      );
      if (!acked) continue;
    }
    return this.finishReadIovecs(inc, iovecs, cursor);
  }

  private sendNextWriteFrame(
    inc: number,
    expectedSeq: number,
    iovecs: readonly Uint8Array[],
    cursor: IovecCursor,
  ): boolean {
    this.assertOwnerLive();
    this.assertFrameMatch(inc, expectedSeq);
    const nextLen = gatherFromIovecs(iovecs, cursor, this.view.payload, LANE_PAYLOAD_BYTES);
    Atomics.store(this.view.ctrl, WORD_FRAME_LEN, nextLen);
    Atomics.store(this.view.ctrl, WORD_GUEST_FRAME_SEQ, expectedSeq);
    // Mutually exclusive CAS so guest input frame can never overwrite concurrent terminal DONE!
    const prev = Atomics.compareExchange(
      this.view.ctrl,
      WORD_STATE,
      LaneState.FRAME_TO_GUEST,
      LaneState.FRAME_FROM_GUEST,
    );
    if (prev !== LaneState.FRAME_TO_GUEST) return false;
    this.ringDoorbell();
    return true;
  }

  private beginWriteStream(
    inc: number,
    opcode: number,
    fd: number,
    offset: bigint,
    iovecs: readonly Uint8Array[],
    total: number,
  ): IovecCursor {
    const cursor: IovecCursor = { index: 0, offset: 0 };
    const firstLen = gatherFromIovecs(iovecs, cursor, this.view.payload, LANE_PAYLOAD_BYTES);
    this.publishHeader(inc, opcode, 0, BigInt(fd), offset, BigInt(total), firstLen, 0);
    return cursor;
  }

  private streamWriteSync(
    inc: number,
    opcode: number,
    fd: number,
    offset: bigint,
    iovecs: readonly Uint8Array[],
    total: number,
  ): { readonly res: bigint; readonly payload: Uint8Array } {
    const cursor = this.beginWriteStream(inc, opcode, fd, offset, iovecs, total);
    let seq = 2;
    while (true) {
      const st = this.waitForNonActiveSync();
      if (st === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
      if (st !== LaneState.FRAME_TO_GUEST) break;
      if (!this.sendNextWriteFrame(inc, seq++, iovecs, cursor)) continue;
    }
    return this.unwrapSimple(this.collectTerminalReply(inc));
  }

  private async streamWriteAsync(
    inc: number,
    opcode: number,
    fd: number,
    offset: bigint,
    iovecs: readonly Uint8Array[],
    total: number,
  ): Promise<{ readonly res: bigint; readonly payload: Uint8Array }> {
    const cursor = this.beginWriteStream(inc, opcode, fd, offset, iovecs, total);
    let seq = 2;
    while (true) {
      const st = await this.waitForNonActiveAsync();
      if (st === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
      if (st !== LaneState.FRAME_TO_GUEST) break;
      if (!this.sendNextWriteFrame(inc, seq++, iovecs, cursor)) continue;
    }
    return this.unwrapSimple(this.collectTerminalReply(inc));
  }

  /** Current owner-published atomic namespace epoch (0 when caching is disabled). */
  get currentNamespaceEpoch(): number {
    return Atomics.load(this.view.ctrl, WORD_NAMESPACE_EPOCH);
  }

  /** Low-level synchronous SAB RPC hook for companion frontends (e.g. WASI FileSystem adapter). */
  invokeSync(
    opcode: number,
    flags: number,
    arg0: bigint,
    arg1: bigint,
    arg2: bigint,
    payload: Uint8Array = EMPTY,
  ): TerminalReply {
    return this.runSimpleSync(opcode, flags, arg0, arg1, arg2, payload);
  }
}

const EMPTY = new Uint8Array(0);

function pollActive(control: SyncWaitControl): { readonly error: unknown } | undefined {
  try {
    control.checkActive?.();
    return undefined;
  } catch (error) {
    return { error };
  }
}

function encodeFcntlLockFlags(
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

function encodeSockFlags(options?: {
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

import { encodeBytePath } from "../bytes.js";
import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js";
import type { BytePath, CallerContext, DirectoryEntry, EntryVersion, PathStat } from "../types.js";
import {
  decodeDirectoryEntries,
  decodeEntryVersion,
  decodePathStat,
  gatherFromIovecs,
  packTwoPaths,
  scatterIntoIovecs,
  totalIovecBytes,
  type IovecCursor,
} from "./codec.js";
import {
  DoorbellState,
  ERRNO_OWNER_LOST,
  LANE_PAYLOAD_BYTES,
  LaneState,
  NAMESPACE_EPOCH_DISABLED,
  OpenFlagBit,
  RenameFlagBit,
  ReplyFlagBit,
  StatFlagBit,
  VfsOpcode,
  VfsOwnerLostError,
  WORD_ARG0_HI,
  WORD_ARG0_LO,
  WORD_ARG1_HI,
  WORD_ARG1_LO,
  WORD_ARG2_HI,
  WORD_ARG2_LO,
  WORD_AUX_LEN,
  WORD_CALLER_GID,
  WORD_CALLER_PID,
  WORD_CALLER_UID,
  WORD_CALLER_UMASK,
  WORD_CANCEL,
  WORD_DOORBELL_STATE,
  WORD_ERRNO,
  WORD_FLAGS,
  WORD_FRAME_LEN,
  WORD_NAMESPACE_EPOCH,
  WORD_OPCODE,
  WORD_OWNER_EPOCH,
  WORD_REPLY_EPOCH,
  WORD_REPLY_FLAGS,
  WORD_REQUEST_INCARNATION,
  WORD_RES_HI,
  WORD_RES_LO,
  WORD_STATE,
  WORD_WAIT_SEQ,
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
}

type CachedStatEntry =
  | { readonly kind: "stat"; readonly stat: PathStat }
  | { readonly kind: "enoent" };

function clonePathStat(stat: PathStat): PathStat {
  return {
    ...stat,
    version: { ...stat.version },
  };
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
  return flags;
}

/**
 * Guest-side VFS transport client (Spec Section 10 + frozen Phase 0 transport decision).
 * Supports both blocking worker-thread syscalls (`*Sync` via Atomics.wait) and async calls
 * (`*` via Atomics.waitAsync / microtask fallback), with:
 * - Bounded guest-local stat/ENOENT cache gated strictly by WORD_NAMESPACE_EPOCH
 * - Coalesced MessagePort doorbell (only IDLE -> SCHEDULED posts)
 * - Multi-frame regular I/O + 2-copy/B iovec scatter/gather (readv/writev)
 * - Explicit fused readFile convenience RPC
 * - Immediate OWNER_LOST checks before consuming any reply or cache hit
 */
export class VfsGuestClient {
  readonly view: LaneView;
  readonly ownerEpoch: number;

  private readonly port: MessagePort;
  private caller: CallerContext;
  private nextIncarnation = 1;
  private readonly maxStatCacheEntries: number;
  private readonly statCache = new Map<string, CachedStatEntry>();
  private statCacheEpoch = NAMESPACE_EPOCH_DISABLED;
  private statCacheHits = 0;
  private statCacheMisses = 0;

  constructor(options: GuestClientOptions) {
    this.view = createLaneView(options.laneId, options.sab);
    this.port = options.doorbellPort;
    this.ownerEpoch = options.ownerEpoch;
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

  /** Update guest caller credentials (immediately flushes guest-local stat cache). */
  setCaller(caller: CallerContext): void {
    this.caller = { ...caller, groups: Array.from(caller.groups ?? []) };
    this.statCache.clear();
    this.statCacheEpoch = NAMESPACE_EPOCH_DISABLED;
  }

  /** Request signal cancellation on the currently active syscall and wake the kernel. */
  requestCancel(): void {
    Atomics.store(this.view.ctrl, WORD_CANCEL, 1);
    this.ringDoorbell();
  }

  close(): void {
    this.statCache.clear();
    this.port.close();
  }

  // ---- Synchronous Worker-Thread Entrypoints (real Atomics.wait) ----

  statSync(path: BytePath, follow = true): PathStat {
    const raw = encodeBytePath(path);
    const cached = this.tryStatCacheLookup(raw, follow);
    if (cached) return this.unwrapStatCacheHit(cached);
    this.prepareRequest(VfsOpcode.STAT, follow ? StatFlagBit.FOLLOW : 0, 0n, 0n, 0n, raw);
    const res = this.executeSimpleSync();
    return this.handleStatReply(raw, follow, res);
  }

  readFileSync(
    path: BytePath,
    maxBytes = 16 * 1024 * 1024,
  ): { readonly bytes: Uint8Array; readonly version: EntryVersion } {
    const raw = encodeBytePath(path);
    this.prepareRequest(VfsOpcode.READ_FILE_FUSED, 0, BigInt(maxBytes), 0n, 0n, raw);
    const chunks = this.executeMultiFrameReadSync();
    const combined = concatBuffers(chunks);
    const { version, next } = decodeEntryVersion(combined, 0);
    return { bytes: combined.subarray(next), version };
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
      readonly mode?: number;
    },
  ): number {
    const raw = encodeBytePath(path);
    this.prepareRequest(
      VfsOpcode.OPEN,
      encodeOpenFlags(options),
      BigInt((options.mode ?? 0o666) & 0o7777),
      0n,
      0n,
      raw,
    );
    return Number(this.unwrapSimple(this.executeSimpleSync()).res);
  }

  closeFdSync(fd: number): void {
    this.prepareRequest(VfsOpcode.CLOSE, 0, BigInt(fd), 0n, 0n, new Uint8Array(0));
    this.unwrapSimple(this.executeSimpleSync());
  }

  flockSync(fd: number, mode: "unlock" | "shared" | "exclusive", nonBlocking = false): void {
    this.prepareRequest(
      VfsOpcode.FLOCK,
      nonBlocking ? 1 : 0,
      BigInt(fd),
      BigInt(FLOCK_MODE_CODE[mode]),
      0n,
      new Uint8Array(0),
    );
    this.unwrapSimple(this.executeSimpleSync());
  }

  readvSync(fd: number, iovecs: readonly Uint8Array[], offset?: bigint): number {
    const total = totalIovecBytes(iovecs);
    if (total === 0) return 0;
    const isPread = offset !== undefined;
    this.prepareRequest(
      isPread ? VfsOpcode.PREAD : VfsOpcode.READ,
      0,
      BigInt(fd),
      offset ?? 0n,
      BigInt(total),
      new Uint8Array(0),
    );
    return this.executeReadIntoIovecsSync(iovecs);
  }

  writevSync(fd: number, iovecs: readonly Uint8Array[], offset?: bigint): number {
    const total = totalIovecBytes(iovecs);
    if (total === 0) return 0;
    const isPwrite = offset !== undefined;
    return this.executeWriteFromIovecsSync(fd, isPwrite, offset ?? 0n, iovecs, total);
  }

  // ---- Async Entrypoints (Atomics.waitAsync / main-thread & test safe) ----

  async stat(path: BytePath, follow = true): Promise<PathStat> {
    const raw = encodeBytePath(path);
    const cached = this.tryStatCacheLookup(raw, follow);
    if (cached) return this.unwrapStatCacheHit(cached);
    this.prepareRequest(VfsOpcode.STAT, follow ? StatFlagBit.FOLLOW : 0, 0n, 0n, 0n, raw);
    const res = await this.executeSimpleAsync();
    return this.handleStatReply(raw, follow, res);
  }

  async fstat(fd: number): Promise<PathStat> {
    this.prepareRequest(VfsOpcode.FSTAT, 0, BigInt(fd), 0n, 0n, new Uint8Array(0));
    const res = this.unwrapSimple(await this.executeSimpleAsync());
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
      readonly mode?: number;
    },
  ): Promise<number> {
    const raw = encodeBytePath(path);
    this.prepareRequest(
      VfsOpcode.OPEN,
      encodeOpenFlags(options),
      BigInt((options.mode ?? 0o666) & 0o7777),
      0n,
      0n,
      raw,
    );
    return Number(this.unwrapSimple(await this.executeSimpleAsync()).res);
  }

  async closeFd(fd: number): Promise<void> {
    this.prepareRequest(VfsOpcode.CLOSE, 0, BigInt(fd), 0n, 0n, new Uint8Array(0));
    this.unwrapSimple(await this.executeSimpleAsync());
  }

  async dup(fd: number): Promise<number> {
    this.prepareRequest(VfsOpcode.DUP, 0, BigInt(fd), 0n, 0n, new Uint8Array(0));
    return Number(this.unwrapSimple(await this.executeSimpleAsync()).res);
  }

  async read(fd: number, into: Uint8Array, offset?: bigint): Promise<number> {
    return this.readv(fd, [into], offset);
  }

  async readv(fd: number, iovecs: readonly Uint8Array[], offset?: bigint): Promise<number> {
    const total = totalIovecBytes(iovecs);
    if (total === 0) return 0;
    const isPread = offset !== undefined;
    this.prepareRequest(
      isPread ? VfsOpcode.PREAD : VfsOpcode.READ,
      0,
      BigInt(fd),
      offset ?? 0n,
      BigInt(total),
      new Uint8Array(0),
    );
    return this.executeReadIntoIovecsAsync(iovecs);
  }

  async write(fd: number, bytes: Uint8Array, offset?: bigint): Promise<number> {
    return this.writev(fd, [bytes], offset);
  }

  async writev(fd: number, iovecs: readonly Uint8Array[], offset?: bigint): Promise<number> {
    const total = totalIovecBytes(iovecs);
    if (total === 0) return 0;
    const isPwrite = offset !== undefined;
    return this.executeWriteFromIovecsAsync(fd, isPwrite, offset ?? 0n, iovecs, total);
  }

  async readFile(
    path: BytePath,
    maxBytes = 16 * 1024 * 1024,
  ): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }> {
    const raw = encodeBytePath(path);
    this.prepareRequest(VfsOpcode.READ_FILE_FUSED, 0, BigInt(maxBytes), 0n, 0n, raw);
    const chunks = await this.executeMultiFrameReadAsync();
    const combined = concatBuffers(chunks);
    const { version, next } = decodeEntryVersion(combined, 0);
    return { bytes: combined.subarray(next), version };
  }

  async seek(fd: number, offset: bigint, whence: "set" | "current" | "end"): Promise<bigint> {
    this.prepareRequest(
      VfsOpcode.SEEK,
      SEEK_WHENCE_CODE[whence],
      BigInt(fd),
      offset,
      0n,
      new Uint8Array(0),
    );
    return this.unwrapSimple(await this.executeSimpleAsync()).res;
  }

  async truncate(path: BytePath, size: bigint): Promise<void> {
    const raw = encodeBytePath(path);
    this.prepareRequest(VfsOpcode.TRUNCATE, 0, size, 0n, 0n, raw);
    this.unwrapSimple(await this.executeSimpleAsync());
  }

  async ftruncate(fd: number, size: bigint): Promise<void> {
    this.prepareRequest(VfsOpcode.FTRUNCATE, 0, BigInt(fd), size, 0n, new Uint8Array(0));
    this.unwrapSimple(await this.executeSimpleAsync());
  }

  async mkdir(path: BytePath, mode = 0o777): Promise<void> {
    const raw = encodeBytePath(path);
    this.prepareRequest(VfsOpcode.MKDIR, 0, BigInt(mode & 0o7777), 0n, 0n, raw);
    this.unwrapSimple(await this.executeSimpleAsync());
  }

  async unlink(path: BytePath): Promise<void> {
    const raw = encodeBytePath(path);
    this.prepareRequest(VfsOpcode.UNLINK, 0, 0n, 0n, 0n, raw);
    this.unwrapSimple(await this.executeSimpleAsync());
  }

  async rmdir(path: BytePath): Promise<void> {
    const raw = encodeBytePath(path);
    this.prepareRequest(VfsOpcode.RMDIR, 0, 0n, 0n, 0n, raw);
    this.unwrapSimple(await this.executeSimpleAsync());
  }

  async rename(
    from: BytePath,
    to: BytePath,
    options: { readonly noReplace?: boolean; readonly exchange?: boolean } = {},
  ): Promise<void> {
    let flags = 0;
    if (options.noReplace) flags |= RenameFlagBit.NOREPLACE;
    if (options.exchange) flags |= RenameFlagBit.EXCHANGE;
    this.prepareTwoPathRequest(VfsOpcode.RENAME, flags, encodeBytePath(from), encodeBytePath(to));
    this.unwrapSimple(await this.executeSimpleAsync());
  }

  async link(existing: BytePath, destination: BytePath): Promise<void> {
    this.prepareTwoPathRequest(
      VfsOpcode.LINK,
      0,
      encodeBytePath(existing),
      encodeBytePath(destination),
    );
    this.unwrapSimple(await this.executeSimpleAsync());
  }

  async symlink(target: BytePath, destination: BytePath): Promise<void> {
    this.prepareTwoPathRequest(
      VfsOpcode.SYMLINK,
      0,
      encodeBytePath(target),
      encodeBytePath(destination),
    );
    this.unwrapSimple(await this.executeSimpleAsync());
  }

  async readlink(path: BytePath): Promise<Uint8Array> {
    const raw = encodeBytePath(path);
    this.prepareRequest(VfsOpcode.READLINK, 0, 0n, 0n, 0n, raw);
    return this.unwrapSimple(await this.executeSimpleAsync()).payload;
  }

  async chmod(path: BytePath, mode: number): Promise<void> {
    const raw = encodeBytePath(path);
    this.prepareRequest(VfsOpcode.CHMOD, 0, BigInt(mode & 0o7777), 0n, 0n, raw);
    this.unwrapSimple(await this.executeSimpleAsync());
  }

  async setTimes(path: BytePath, atimeNs: bigint, mtimeNs: bigint, follow = true): Promise<void> {
    const raw = encodeBytePath(path);
    this.prepareRequest(
      VfsOpcode.SET_TIMES,
      follow ? StatFlagBit.FOLLOW : 0,
      atimeNs,
      mtimeNs,
      0n,
      raw,
    );
    this.unwrapSimple(await this.executeSimpleAsync());
  }

  async sync(fd = -1): Promise<void> {
    this.prepareRequest(VfsOpcode.SYNC, 0, BigInt(fd), 0n, 0n, new Uint8Array(0));
    this.unwrapSimple(await this.executeSimpleAsync());
  }

  async flock(
    fd: number,
    mode: "unlock" | "shared" | "exclusive",
    nonBlocking = false,
  ): Promise<void> {
    this.prepareRequest(
      VfsOpcode.FLOCK,
      nonBlocking ? 1 : 0,
      BigInt(fd),
      BigInt(FLOCK_MODE_CODE[mode]),
      0n,
      new Uint8Array(0),
    );
    this.unwrapSimple(await this.executeSimpleAsync());
  }

  async readdir(path: BytePath, limit = 128): Promise<readonly DirectoryEntry[]> {
    const raw = encodeBytePath(path);
    this.prepareRequest(VfsOpcode.READDIR, 0, BigInt(limit), 0n, 0n, raw);
    const res = this.unwrapSimple(await this.executeSimpleAsync());
    return decodeDirectoryEntries(res.payload);
  }

  // ---- Internal Transport Mechanics ----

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
    // Only cache absolute paths without relative/dotdot ambiguity.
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
    // Re-check owner & epoch before returning cached data.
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
    replyFlags: number,
    replyEpoch: number,
    entry: CachedStatEntry,
  ): void {
    if (this.maxStatCacheEntries <= 0) return;
    if ((replyFlags & ReplyFlagBit.CACHEABLE) === 0 || replyEpoch === NAMESPACE_EPOCH_DISABLED) {
      return;
    }
    if (rawPath.byteLength === 0 || rawPath[0] !== 0x2f) return;
    const liveEpoch = Atomics.load(this.view.ctrl, WORD_NAMESPACE_EPOCH);
    if (liveEpoch !== replyEpoch) return;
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
    res: {
      readonly errno: number;
      readonly payload: Uint8Array;
      readonly replyFlags: number;
      readonly replyEpoch: number;
    },
  ): PathStat {
    if (res.errno === Errno.ENOENT) {
      this.maybeCacheStat(rawPath, follow, res.replyFlags, res.replyEpoch, { kind: "enoent" });
      throw new VfsErrnoError(Errno.ENOENT, "Path does not exist");
    }
    if (res.errno !== 0) {
      throw new VfsErrnoError(res.errno as ErrnoCode, `VFS stat failed (${res.errno})`);
    }
    const stat = decodePathStat(res.payload);
    this.maybeCacheStat(rawPath, follow, res.replyFlags, res.replyEpoch, {
      kind: "stat",
      stat: clonePathStat(stat),
    });
    return stat;
  }

  private commitRequestHeader(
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
    Atomics.store(ctrl, WORD_CALLER_PID, this.caller.pid);
    Atomics.store(ctrl, WORD_CALLER_UID, this.caller.uid);
    Atomics.store(ctrl, WORD_CALLER_GID, this.caller.gid);
    Atomics.store(ctrl, WORD_CALLER_UMASK, this.caller.umask);
    Atomics.store(ctrl, WORD_REQUEST_INCARNATION, this.nextIncarnation++);
    Atomics.store(ctrl, WORD_STATE, LaneState.REQUEST_READY);
    this.ringDoorbell();
  }

  private prepareRequest(
    opcode: number,
    flags: number,
    arg0: bigint,
    arg1: bigint,
    arg2: bigint,
    payload: Uint8Array,
  ): void {
    this.assertOwnerLive();
    if (payload.byteLength > LANE_PAYLOAD_BYTES) {
      throw new VfsErrnoError(Errno.ERANGE, "Request payload exceeds 64 KiB lane");
    }
    this.view.payload.set(payload, 0);
    this.commitRequestHeader(opcode, flags, arg0, arg1, arg2, payload.byteLength, 0);
  }

  private prepareTwoPathRequest(
    opcode: number,
    flags: number,
    first: Uint8Array,
    second: Uint8Array,
  ): void {
    this.assertOwnerLive();
    const { primaryLen, auxLen } = packTwoPaths(first, second, this.view.payload);
    this.commitRequestHeader(opcode, flags, 0n, 0n, 0n, primaryLen, auxLen);
  }

  /** Coalesced doorbell: only the IDLE -> SCHEDULED transition sends a MessagePort wake. */
  private ringDoorbell(): void {
    const prev = Atomics.compareExchange(
      this.view.ctrl,
      WORD_DOORBELL_STATE,
      DoorbellState.IDLE,
      DoorbellState.SCHEDULED,
    );
    if (prev === DoorbellState.IDLE) {
      this.port.postMessage(0);
    }
  }

  private waitForNonActiveSync(): number {
    const ctrl = this.view.ctrl;
    while (true) {
      const seq = Atomics.load(ctrl, WORD_WAIT_SEQ);
      const st = Atomics.load(ctrl, WORD_STATE);
      if (st === LaneState.DONE || st === LaneState.FRAME_TO_GUEST || st === LaneState.OWNER_LOST) {
        return st;
      }
      if (Atomics.load(ctrl, WORD_OWNER_EPOCH) !== this.ownerEpoch) {
        return LaneState.OWNER_LOST;
      }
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
      if (Atomics.load(ctrl, WORD_OWNER_EPOCH) !== this.ownerEpoch) {
        return LaneState.OWNER_LOST;
      }
      const waitAsync = (
        Atomics as unknown as {
          waitAsync?: (
            arr: Int32Array,
            idx: number,
            val: number,
          ) => { async: boolean; value: Promise<string> | string };
        }
      ).waitAsync;
      if (waitAsync) {
        const res = waitAsync(ctrl, WORD_WAIT_SEQ, seq);
        if (res.async) await res.value;
      } else {
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      }
    }
  }

  private collectTerminalReply(): {
    readonly errno: number;
    readonly res: bigint;
    readonly payload: Uint8Array;
    readonly replyFlags: number;
    readonly replyEpoch: number;
  } {
    // Spec §9.4: ALWAYS recheck terminal owner epoch BEFORE consuming any reply!
    this.assertOwnerLive();
    const ctrl = this.view.ctrl;
    const errno = Atomics.load(ctrl, WORD_ERRNO);
    if (errno === ERRNO_OWNER_LOST) throw new VfsOwnerLostError();
    const res = loadI64(ctrl, WORD_RES_LO, WORD_RES_HI);
    const len = Math.max(0, Math.min(LANE_PAYLOAD_BYTES, Atomics.load(ctrl, WORD_FRAME_LEN)));
    const payload = this.view.payload.slice(0, len);
    const replyFlags = Atomics.load(ctrl, WORD_REPLY_FLAGS);
    const replyEpoch = Atomics.load(ctrl, WORD_REPLY_EPOCH);
    Atomics.store(ctrl, WORD_STATE, LaneState.IDLE);
    return { errno, res, payload, replyFlags, replyEpoch };
  }

  private unwrapSimple(reply: {
    readonly errno: number;
    readonly res: bigint;
    readonly payload: Uint8Array;
  }): { readonly res: bigint; readonly payload: Uint8Array } {
    if (reply.errno !== 0) {
      throw new VfsErrnoError(reply.errno as ErrnoCode, `VFS syscall failed (${reply.errno})`);
    }
    return reply;
  }

  private executeSimpleSync() {
    const st = this.waitForNonActiveSync();
    if (st === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
    return this.collectTerminalReply();
  }

  private async executeSimpleAsync() {
    const st = await this.waitForNonActiveAsync();
    if (st === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
    return this.collectTerminalReply();
  }

  private handleReadFrameStep(st: number, chunks: Uint8Array[]): boolean {
    if (st === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
    this.assertOwnerLive();
    if (st !== LaneState.FRAME_TO_GUEST) return true;
    const len = Math.max(
      0,
      Math.min(LANE_PAYLOAD_BYTES, Atomics.load(this.view.ctrl, WORD_FRAME_LEN)),
    );
    chunks.push(this.view.payload.slice(0, len));
    Atomics.store(this.view.ctrl, WORD_STATE, LaneState.IN_PROGRESS);
    this.ringDoorbell();
    return false;
  }

  private finalizeReadChunks(chunks: Uint8Array[]): Uint8Array[] {
    const term = this.unwrapSimple(this.collectTerminalReply());
    if (term.payload.byteLength > 0) chunks.push(term.payload);
    return chunks;
  }

  private executeMultiFrameReadSync(): Uint8Array[] {
    const chunks: Uint8Array[] = [];
    while (!this.handleReadFrameStep(this.waitForNonActiveSync(), chunks)) {}
    return this.finalizeReadChunks(chunks);
  }

  private async executeMultiFrameReadAsync(): Promise<Uint8Array[]> {
    const chunks: Uint8Array[] = [];
    while (!this.handleReadFrameStep(await this.waitForNonActiveAsync(), chunks)) {}
    return this.finalizeReadChunks(chunks);
  }

  private handleReadIovecStep(
    st: number,
    iovecs: readonly Uint8Array[],
    cursor: IovecCursor,
  ): boolean {
    if (st === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
    this.assertOwnerLive();
    if (st !== LaneState.FRAME_TO_GUEST) return true;
    const len = Math.max(
      0,
      Math.min(LANE_PAYLOAD_BYTES, Atomics.load(this.view.ctrl, WORD_FRAME_LEN)),
    );
    scatterIntoIovecs(this.view.payload, len, iovecs, cursor);
    Atomics.store(this.view.ctrl, WORD_STATE, LaneState.IN_PROGRESS);
    this.ringDoorbell();
    return false;
  }

  private finalizeReadIovecs(iovecs: readonly Uint8Array[], cursor: IovecCursor): number {
    const term = this.unwrapSimple(this.collectTerminalReply());
    if (term.payload.byteLength > 0) {
      scatterIntoIovecs(term.payload, term.payload.byteLength, iovecs, cursor);
    }
    return Number(term.res);
  }

  private executeReadIntoIovecsSync(iovecs: readonly Uint8Array[]): number {
    const cursor: IovecCursor = { index: 0, offset: 0 };
    while (!this.handleReadIovecStep(this.waitForNonActiveSync(), iovecs, cursor)) {}
    return this.finalizeReadIovecs(iovecs, cursor);
  }

  private async executeReadIntoIovecsAsync(iovecs: readonly Uint8Array[]): Promise<number> {
    const cursor: IovecCursor = { index: 0, offset: 0 };
    while (!this.handleReadIovecStep(await this.waitForNonActiveAsync(), iovecs, cursor)) {}
    return this.finalizeReadIovecs(iovecs, cursor);
  }

  private handleWriteIovecStep(
    st: number,
    iovecs: readonly Uint8Array[],
    cursor: IovecCursor,
  ): boolean {
    if (st === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
    this.assertOwnerLive();
    if (st !== LaneState.FRAME_TO_GUEST) return true;
    const nextLen = gatherFromIovecs(iovecs, cursor, this.view.payload, LANE_PAYLOAD_BYTES);
    Atomics.store(this.view.ctrl, WORD_FRAME_LEN, nextLen);
    Atomics.store(this.view.ctrl, WORD_STATE, LaneState.FRAME_FROM_GUEST);
    this.ringDoorbell();
    return false;
  }

  private beginWriteIovecs(
    fd: number,
    isPwrite: boolean,
    offset: bigint,
    iovecs: readonly Uint8Array[],
    total: number,
  ): IovecCursor {
    this.assertOwnerLive();
    const cursor: IovecCursor = { index: 0, offset: 0 };
    const firstLen = gatherFromIovecs(iovecs, cursor, this.view.payload, LANE_PAYLOAD_BYTES);
    this.publishWriteHeader(fd, isPwrite, offset, total, firstLen);
    return cursor;
  }

  private executeWriteFromIovecsSync(
    fd: number,
    isPwrite: boolean,
    offset: bigint,
    iovecs: readonly Uint8Array[],
    total: number,
  ): number {
    const cursor = this.beginWriteIovecs(fd, isPwrite, offset, iovecs, total);
    while (!this.handleWriteIovecStep(this.waitForNonActiveSync(), iovecs, cursor)) {}
    return Number(this.unwrapSimple(this.collectTerminalReply()).res);
  }

  private async executeWriteFromIovecsAsync(
    fd: number,
    isPwrite: boolean,
    offset: bigint,
    iovecs: readonly Uint8Array[],
    total: number,
  ): Promise<number> {
    const cursor = this.beginWriteIovecs(fd, isPwrite, offset, iovecs, total);
    while (!this.handleWriteIovecStep(await this.waitForNonActiveAsync(), iovecs, cursor)) {}
    return Number(this.unwrapSimple(this.collectTerminalReply()).res);
  }

  private publishWriteHeader(
    fd: number,
    isPwrite: boolean,
    offset: bigint,
    total: number,
    firstLen: number,
  ): void {
    this.commitRequestHeader(
      isPwrite ? VfsOpcode.PWRITE : VfsOpcode.WRITE,
      0,
      BigInt(fd),
      offset,
      BigInt(total),
      firstLen,
      0,
    );
  }
}

function concatBuffers(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

import { enterClaimedReleases, leaveClaimedReleases } from "../../core/control/bootstrap-claim.js";
import {
  Int32ArrayConstructor,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  atomicsWait,
} from "../../proc/intrinsics/core.js";
import {
  afterNativePromise,
  cancelTimeout,
  hasAtomicsWaitAsync,
  KickFlag,
  closePort,
  createDeferredVoid,
  postPortMessage,
  raceNativePromises,
  scheduleTimeout,
  setPortMessageHandler,
} from "../../proc/intrinsics/host.js";
import { concatBytes, encodeBytePath } from "../bytes.js";
import { dupSlot } from "./slot-description.js";
import {
  NO_GRANT_REQUIREMENTS,
  carriesGrantRequirements,
  storeGrantRequirements,
  type GrantRequirement,
} from "./grant-requirements.js";
import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js";
import {
  listSharedSlots,
  pinSharedSlot,
  readSharedSlotGeneration,
  readSharedSlotStatus,
  unpinSharedSlot,
  type SharedSlotSnapshot,
  type SlotKindValue,
} from "../kernel/slot-table.js";
import type { BytePath, CallerContext, DirectoryEntry, EntryVersion, PathStat } from "../types.js";
import {
  FLOCK_MODE_CODE,
  GuestStatCache,
  SEEK_WHENCE_CODE,
  createSlotTableCells,
  decodeFcntlGetLockReply,
  encodeDup2Flags,
  encodeDupFlags,
  encodeDupSource,
  encodeFcntlGetLockFlags,
  encodeFcntlLockFlags,
  encodeOpenFlags,
  pollActive,
  type AppendResult,
  type FcntlGetLockOptions,
  type FcntlLockConflict,
  type FcntlLockOptions,
  type GuestClientOptions,
  type GuestDupOptions,
  type GuestOpenOptions,
  type SyncWaitControl,
  type TerminalReply,
} from "./guest-client-encoding.js";
export type { AppendResult, FcntlLockConflict, GuestClientOptions, SyncWaitControl };
import {
  decodeAppendReply,
  decodeDirectoryEntries,
  decodeEntryVersion,
  decodePathStat,
  decodePollResults,
  encodePollFds,
  encodeTwoPaths,
  gatherFromIovecs,
  scatterIntoIovecs,
  totalIovecBytes,
  type IovecCursor,
} from "./codec.js";
import {
  ATTACH_GENERATION_UNSET,
  GRANT_REQUIREMENT_SLOTS,
  DoorbellState,
  ERRNO_OWNER_LOST,
  FcntlFdCmd,
  FtruncateFlagBit,
  LANE_PAYLOAD_BYTES,
  LaneState,
  MAX_FUSED_READ_BYTES,
  OpenFlagBit,
  openAccessFlags,
  RenameFlagBit,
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
  WORD_DOORBELL_SEQ,
  WORD_DOORBELL_STATE,
  WORD_ERRNO,
  WORD_FLAGS,
  WORD_FRAME_LEN,
  WORD_FRAME_SEQ,
  WORD_GUEST_FRAME_SEQ,
  WORD_KICK_ARMED,
  WORD_NAMESPACE_EPOCH,
  WORD_OPCODE,
  WORD_OWNER_EPOCH,
  WORD_PIN_DESC_ID,
  WORD_REPLY_EPOCH,
  WORD_REPLY_FLAGS,
  WORD_REPLY_INCARNATION,
  WORD_REPLY_KICK_ARMED,
  ReplyFlagBit,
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
  nativeLaneWordWait,
  type LaneView,
  type LaneWordWait,
  LaneCancel,
  PIN_DESC_NONE,
  GUEST_FRAME_SEQ_START,
} from "./lane-layout.js";
import { OpenAccess } from "../../core/open-access.js";
import { waitCancellableSync } from "./guest-sync-wait.js";
import { SLOT_CLOSED, type SlotClosed } from "../../core/slot-closed.js";

/** Longest async park before a reply wait rechecks its lane, should a wake be lost. */
const REPLY_RECHECK_MS = 50;

const ignoreEvent = (): void => {};

/**
 * Guest-side VFS transport client (Spec Section 10 + frozen Phase 0 transport decision).
 * Enforces strictly one in-flight request per lane, matches request incarnations and frame
 * sequences on continuations/terminal replies, binds guest-local stat cache fills to both
 * `namespaceEpoch` and `callerGeneration`, and never supplies untrusted identity over SAB.
 */
/**
 * Take the ring releases a reply hands this lane (`ReplyFlagBit.RELEASE_HERE`). A kernel retiring
 * the lane before it collects the reply clears the bit itself and releases them instead; one
 * compare-and-swap on the word decides which side does. The lane enters its image's release
 * section first, and leaves the releases to the kernel once the image is stopping.
 */
function claimReleases(ctrl: Int32Array, replyFlags: number, claim: Int32Array | undefined): number {
  if ((replyFlags & ReplyFlagBit.RELEASE_HERE) === 0) return replyFlags;
  const unclaimed = replyFlags & ~ReplyFlagBit.RELEASE_HERE;
  if (!enterClaimedReleases(claim)) return unclaimed;
  if (atomicsCompareExchange(ctrl, WORD_REPLY_FLAGS, replyFlags, unclaimed) === replyFlags) {
    return replyFlags;
  }
  leaveClaimedReleases(claim);
  return unclaimed;
}

export class VfsGuestClient {
  readonly view: LaneView;
  readonly ownerEpoch: number;
  readonly slotTableCells: Int32Array | undefined;
  readonly pinCtrl: Int32Array;

  private readonly port: MessagePort;
  private readonly park: Int32Array | undefined;
  private readonly replyRecheckMs: number | null;
  /** Undefined where the engine has no `Atomics.waitAsync`. */
  private readonly replyWait: LaneWordWait | undefined;
  private readonly onAttachReady: () => void;
  private readonly beforeWriteFrame: (frameSeq: number) => void;
  private readonly onRequest: (opcode: number) => void;
  private readonly onReleasesClaimed: () => void;
  /** The image's bootstrap claim word, whose release section this lane enters. */
  private readonly releaseClaim: Int32Array | undefined;
  /** The lane claimed its last reply's releases and they have not all run yet. */
  private releasing = false;
  private readonly attachGeneration: number;
  private attachReady: boolean;
  private cancelAttachWait: (() => void) | undefined;
  private attachCancelled = false;
  private replyWake: (() => void) | undefined;
  private portListening = false;
  private ownerLost = false;
  private caller: CallerContext;
  private callerGeneration = 1;
  private nextIncarnation = 1;
  private activeIncarnation = 0;
  /** The WASI rights requests run under inside a `withGrantRights` scope. */
  private grantRequirements = NO_GRANT_REQUIREMENTS;
  private activePinDescId = 0;
  private inFlight = false;
  private readonly statCache: GuestStatCache;

  constructor(options: GuestClientOptions) {
    this.view = createLaneView(options.laneId, options.sab);
    this.pinCtrl = this.view.ctrl;
    this.slotTableCells = createSlotTableCells(options.slotTable);
    this.port = options.doorbellPort;
    this.park = options.park;
    this.replyRecheckMs =
      options.replyRecheckMs === undefined ? REPLY_RECHECK_MS : options.replyRecheckMs;
    this.replyWait =
      options.replyWait ??
      (hasAtomicsWaitAsync ? nativeLaneWordWait(this.replyRecheckMs) : undefined);
    this.onAttachReady = options.onAttachReady ?? ignoreEvent;
    this.beforeWriteFrame = options.beforeWriteFrame ?? ignoreEvent;
    this.onRequest = options.onRequest ?? ignoreEvent;
    this.onReleasesClaimed = options.onReleasesClaimed ?? ignoreEvent;
    this.releaseClaim = options.bootstrapClaim && new Int32ArrayConstructor(options.bootstrapClaim);
    this.ownerEpoch = options.ownerEpoch;
    this.attachGeneration =
      (options.attachGeneration ?? atomicsLoad(this.view.ctrl, WORD_TARGET_GENERATION)) | 0;
    this.attachReady =
      this.attachGeneration === 0 ||
      atomicsLoad(this.view.ctrl, WORD_ATTACH_GENERATION) === this.attachGeneration;
    this.caller = { ...options.caller, groups: Array.from(options.caller.groups ?? []) };
    this.statCache = new GuestStatCache(this.view.ctrl, options.maxStatCacheEntries ?? 256, () =>
      this.assertOwnerLive(),
    );
  }

  get cacheStats(): { readonly hits: number; readonly misses: number; readonly size: number } {
    return this.statCache.stats;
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
  }

  /** Request signal cancellation on the currently active syscall and wake the kernel. */
  requestCancel(): void {
    if (this.cancelAttachWait) {
      this.attachCancelled = true;
      this.cancelAttachWait();
      return;
    }
    if (!this.attachReady) return;
    atomicsStore(this.view.ctrl, WORD_CANCEL, LaneCancel.REQUESTED);
    this.ringDoorbell();
  }

  /** Lock-free snapshot of descriptor `fd` from the context shared slot table, if attached. */
  readSlot(fd: number): SharedSlotSnapshot | undefined {
    const status = this.readSlotStatus(fd);
    return status === SLOT_CLOSED ? undefined : status;
  }

  /** Slot `fd`'s current seqlock generation, or `undefined` without a slot table. */
  slotGeneration(fd: number): number | undefined {
    if (!this.slotTableCells) return undefined;
    return readSharedSlotGeneration(this.slotTableCells, fd);
  }

  /** Lock-free slot read distinguishing closed slots (`"closed"`) from unattached/revoked lanes (`undefined`). */
  readSlotStatus(fd: number): SharedSlotSnapshot | SlotClosed | undefined {
    if (!this.slotTableCells || !this.isLaneAdmitted()) return undefined;
    const status = readSharedSlotStatus(this.slotTableCells, fd, () => this.isLaneAdmitted());
    if (status === undefined || !this.isLaneAdmitted()) return undefined;
    return status;
  }

  /**
   * The fds the context's slot table holds, ascending, read lock-free; empty when the lane is not
   * admitted. Each still needs a `readSlotStatus` to confirm it.
   */
  listSlots(): number[] {
    if (!this.slotTableCells || !this.isLaneAdmitted()) return [];
    return listSharedSlots(this.slotTableCells);
  }

  /** Publish a direct-plane hazard-pointer pin for `fd` into this lane's `WORD_PIN_DESC_ID`. */
  pinSlot(
    fd: number,
    requiredKind?: SlotKindValue,
    requiredAccess = 0,
    expectedIncarnation?: number,
  ): SharedSlotSnapshot | undefined {
    if (!this.slotTableCells || !this.isLaneAdmitted()) return undefined;
    const snapshot = pinSharedSlot(
      this.slotTableCells,
      fd,
      this.pinCtrl,
      WORD_PIN_DESC_ID,
      requiredKind,
      requiredAccess,
      () => this.isLaneAdmitted(),
      expectedIncarnation,
    );
    if (!snapshot) return undefined;
    if (!this.isLaneAdmitted()) {
      atomicsCompareExchange(this.pinCtrl, WORD_PIN_DESC_ID, snapshot.descId, PIN_DESC_NONE);
      return undefined;
    }
    this.activePinDescId = snapshot.descId;
    return snapshot;
  }

  /** Clear this lane's direct-plane hazard-pointer pin in `WORD_PIN_DESC_ID`. */
  unpinSlot(): void {
    const active = this.activePinDescId;
    this.activePinDescId = 0;
    if (active !== 0) {
      atomicsCompareExchange(this.pinCtrl, WORD_PIN_DESC_ID, active, PIN_DESC_NONE);
      return;
    }
    if (this.isLaneAdmitted()) {
      unpinSharedSlot(this.pinCtrl, WORD_PIN_DESC_ID);
    }
  }

  /**
   * Wait until the owner acknowledges this lane's attach, as the lane's next request would; at once
   * when it already has. False when the owner was lost or a newer attach replaced this one instead.
   * A lane's lock-free slot reads see nothing until then, so a read that came back empty settles
   * and reads again. `control` ends the wait as the calling guest's own waits end; a signal it
   * reports pending throws `EINTR`.
   */
  settleAttachSync(control?: SyncWaitControl): boolean {
    try {
      // A lane attached without a target generation sends requests at once, which the kernel
      // serves once attached; its slot reads still see nothing until the kernel acknowledges.
      if (this.attachGeneration === ATTACH_GENERATION_UNSET)
        this.waitUntilSync(() => this.acknowledgedAny(), control);
      else this.waitForAttachSync(control);
      return true;
    } catch (error) {
      if (error instanceof VfsOwnerLostError) return false;
      throw error;
    }
  }

  /** Direct-plane pinning requires a live owner epoch and a nonzero matching attach acknowledgement. */
  private isLaneAdmitted(): boolean {
    if (atomicsLoad(this.pinCtrl, WORD_OWNER_EPOCH) !== this.ownerEpoch) return false;
    if (atomicsLoad(this.pinCtrl, WORD_STATE) === LaneState.OWNER_LOST) return false;
    const attached = atomicsLoad(this.pinCtrl, WORD_ATTACH_GENERATION);
    if (attached === 0) return false;
    if (this.attachGeneration !== 0) {
      if (attached !== this.attachGeneration) return false;
      this.attachReady = true;
      return true;
    }
    const target = atomicsLoad(this.pinCtrl, WORD_TARGET_GENERATION);
    return target === 0 || attached === target;
  }

  /** Wake any parked async waiter when the Page observes VFS owner loss. */
  notifyOwnerLost(): void {
    this.ownerLost = true;
    this.statCache.clear();
    this.replyWake?.();
  }

  /**
   * The releases the last reply handed this lane have run (or never will): leave the image's
   * release section, so a stop waiting on it ends the Worker.
   */
  releasesRan(): void {
    if (!this.releasing) return;
    this.releasing = false;
    leaveClaimedReleases(this.releaseClaim);
  }

  close(): void {
    this.releasesRan();
    this.unpinSlot();
    this.statCache.clear();
    this.ownerLost = true;
    this.replyWake?.();
    if (this.portListening) {
      setPortMessageHandler(this.port, null);
      this.portListening = false;
    }
    closePort(this.port);
  }

  // ---- Synchronous Worker-Thread Entrypoints (real Atomics.wait) ----

  statSync(path: BytePath, follow = true): PathStat {
    const raw = encodeBytePath(path);
    const cached = this.tryStatCacheLookup(raw, follow);
    if (cached) return this.unwrapStatCacheHit(cached);
    const startGen = this.callerGeneration;
    const res = this.runSimpleSync(
      VfsOpcode.STAT_AT,
      (follow ? StatFlagBit.FOLLOW : 0) | StatFlagBit.ROOTED,
      -1n,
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

  openSync(path: BytePath, options: GuestOpenOptions): number {
    const res = this.runSimpleSync(
      VfsOpcode.OPENAT,
      encodeOpenFlags(options) | OpenFlagBit.ROOTED,
      -1n,
      BigInt((options.mode ?? 0o666) & 0o7777),
      BigInt(options.minFd ?? 0),
      encodeBytePath(path),
    );
    return Number(this.unwrapSimple(res).res);
  }

  closeFdSync(fd: number, expectedSlotIncarnation?: number): void {
    this.unwrapSimple(
      this.runSimpleSync(
        VfsOpcode.CLOSE,
        0,
        BigInt(fd),
        BigInt(expectedSlotIncarnation ?? 0),
        0n,
        EMPTY,
      ),
    );
  }

  dupSync(fd: number, options?: GuestDupOptions): number {
    return dupSlot(this, fd, options ?? {}).fd;
  }

  dup2Sync(
    oldFd: number,
    newFd: number,
    options?: {
      readonly cloexec?: boolean;
      readonly isDup3?: boolean;
      readonly expectedSrcIncarnation?: number;
      readonly expectedDestIncarnation?: number;
    },
  ): number {
    const flags = encodeDup2Flags(options);
    const packedInc =
      (BigInt((options?.expectedSrcIncarnation ?? 0) >>> 0) << 32n) |
      BigInt((options?.expectedDestIncarnation ?? 0) >>> 0);
    const res = this.runSimpleSync(
      VfsOpcode.DUP2,
      flags,
      BigInt(oldFd),
      BigInt(newFd),
      packedInc,
      EMPTY,
    );
    return Number(this.unwrapSimple(res).res);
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

  seekSync(fd: number, offset: bigint, whence: "set" | "current" | "end"): bigint {
    const res = this.runSimpleSync(
      VfsOpcode.SEEK,
      SEEK_WHENCE_CODE[whence],
      BigInt(fd),
      offset,
      0n,
      EMPTY,
    );
    return this.unwrapSimple(res).res;
  }

  // ---- Async Entrypoints (Atomics.waitAsync / main-thread & test safe) ----

  async stat(path: BytePath, follow = true): Promise<PathStat> {
    const raw = encodeBytePath(path);
    const cached = this.tryStatCacheLookup(raw, follow);
    if (cached) return this.unwrapStatCacheHit(cached);
    const startGen = this.callerGeneration;
    const res = await this.runSimpleAsync(
      VfsOpcode.STAT_AT,
      (follow ? StatFlagBit.FOLLOW : 0) | StatFlagBit.ROOTED,
      -1n,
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

  async open(path: BytePath, options: GuestOpenOptions): Promise<number> {
    const res = await this.runSimpleAsync(
      VfsOpcode.OPENAT,
      encodeOpenFlags(options) | OpenFlagBit.ROOTED,
      -1n,
      BigInt((options.mode ?? 0o666) & 0o7777),
      0n,
      encodeBytePath(path),
    );
    return Number(this.unwrapSimple(res).res);
  }

  async closeFd(fd: number, expectedSlotIncarnation?: number): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(
        VfsOpcode.CLOSE,
        0,
        BigInt(fd),
        BigInt(expectedSlotIncarnation ?? 0),
        0n,
        EMPTY,
      ),
    );
  }

  async appendFd(fd: number, data: Uint8Array): Promise<AppendResult> {
    const iovecs = [data];
    return this.withLaneAsync(async (inc) =>
      decodeAppendReply(
        await this.streamWriteAsync(inc, VfsOpcode.APPEND_FD, fd, 0n, iovecs, data.byteLength),
      ),
    );
  }

  async dup(fd: number, options?: GuestDupOptions): Promise<number> {
    const res = await this.runSimpleAsync(
      VfsOpcode.DUP,
      encodeDupFlags(options),
      encodeDupSource(fd, options),
      BigInt(options?.expectedSrcIncarnation ?? 0),
      options?.attenuateWasiBase ?? 0n,
      EMPTY,
    );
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
      await this.runSimpleAsync(
        VfsOpcode.TRUNCATE_AT,
        FtruncateFlagBit.ROOTED,
        -1n,
        size,
        0n,
        encodeBytePath(path),
      ),
    );
  }

  async ftruncate(fd: number, size: bigint): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.FTRUNCATE, 0, BigInt(fd), size, 0n, EMPTY),
    );
  }

  private async runRootedAtAsync(opcode: number, arg1: bigint, path: BytePath): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(opcode, StatFlagBit.ROOTED, -1n, arg1, 0n, encodeBytePath(path)),
    );
  }

  async mkdir(path: BytePath, mode = 0o777): Promise<void> {
    await this.runRootedAtAsync(VfsOpcode.MKDIR_AT, BigInt(mode & 0o7777), path);
  }

  async unlink(path: BytePath): Promise<void> {
    await this.runRootedAtAsync(VfsOpcode.UNLINK_AT, 0n, path);
  }

  async rmdir(path: BytePath): Promise<void> {
    await this.runRootedAtAsync(VfsOpcode.RMDIR_AT, 0n, path);
  }

  async rename(
    from: BytePath,
    to: BytePath,
    options: { readonly noReplace?: boolean; readonly exchange?: boolean } = {},
  ): Promise<void> {
    let flags = RenameFlagBit.ROOTED;
    if (options.noReplace) flags |= RenameFlagBit.NOREPLACE;
    if (options.exchange) flags |= RenameFlagBit.EXCHANGE;
    this.unwrapSimple(
      await this.runSimpleAsync(
        VfsOpcode.RENAME_AT,
        flags,
        -1n,
        -1n,
        0n,
        encodeTwoPaths(encodeBytePath(from), encodeBytePath(to)),
      ),
    );
  }

  async link(existing: BytePath, destination: BytePath): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(
        VfsOpcode.LINK_AT,
        RenameFlagBit.ROOTED,
        -1n,
        -1n,
        0n,
        encodeTwoPaths(encodeBytePath(existing), encodeBytePath(destination)),
      ),
    );
  }

  async symlink(target: BytePath, destination: BytePath): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(
        VfsOpcode.SYMLINK_AT,
        StatFlagBit.ROOTED,
        -1n,
        0n,
        0n,
        encodeTwoPaths(encodeBytePath(target), encodeBytePath(destination)),
      ),
    );
  }

  async readlink(path: BytePath): Promise<Uint8Array> {
    const res = await this.runSimpleAsync(
      VfsOpcode.READLINK_AT,
      StatFlagBit.ROOTED,
      -1n,
      0n,
      0n,
      encodeBytePath(path),
    );
    return this.unwrapSimple(res).payload;
  }

  async chmod(path: BytePath, mode: number): Promise<void> {
    await this.runRootedAtAsync(VfsOpcode.CHMOD_AT, BigInt(mode & 0o7777), path);
  }

  async setTimes(path: BytePath, atimeNs: bigint, mtimeNs: bigint, follow = true): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(
        VfsOpcode.SET_TIMES_AT,
        (follow ? StatFlagBit.FOLLOW : 0) | StatFlagBit.ROOTED | (1 << 2) | (1 << 3),
        -1n,
        atimeNs,
        mtimeNs,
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
    const maxEntries = Math.max(1, Math.min(256, limit || 128));
    const fd = await this.open(path, { access: OpenAccess.READ, directory: true });
    try {
      const all: DirectoryEntry[] = [];
      let after: Uint8Array = EMPTY;
      for (;;) {
        const room = maxEntries - all.length;
        if (room <= 0) break;
        const res = this.unwrapSimple(
          await this.runSimpleAsync(
            VfsOpcode.READDIR_FD,
            0,
            BigInt(fd),
            BigInt(room),
            BigInt(after.byteLength),
            after,
          ),
        );
        const page = decodeDirectoryEntries(res.payload);
        if (page.length === 0) break;
        all.push(...(page.length > room ? page.slice(0, room) : page));
        if ((res.res & (1n << 32n)) === 0n) break;
        after = page[page.length - 1]!.name;
      }
      return all;
    } finally {
      await this.closeFd(fd).catch(() => {});
    }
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
    let flags = openAccessFlags(options.access);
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
    const flags = encodeDup2Flags(options);
    const res = this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.DUP2, flags, BigInt(oldFd), BigInt(newFd), 0n, EMPTY),
    );
    return Number(res.res);
  }

  async fcntlFd(fd: number, cmd: number, arg = 0n, expectedIncarnation = 0): Promise<bigint> {
    const res = this.unwrapSimple(
      await this.runSimpleAsync(
        VfsOpcode.FCNTL_FD,
        cmd,
        BigInt(fd),
        arg,
        BigInt(expectedIncarnation),
        EMPTY,
      ),
    );
    return res.res;
  }

  async fcntlLock(fd: number, options: FcntlLockOptions): Promise<void> {
    const flags = encodeFcntlLockFlags(
      options.style,
      options.type,
      Boolean(options.wait),
      options.whence,
    );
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
    options: FcntlGetLockOptions,
  ): Promise<FcntlLockConflict | undefined> {
    const flags = encodeFcntlGetLockFlags(options.style, options.type, options.whence);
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
    return decodeFcntlGetLockReply(res);
  }

  async chdir(path: BytePath): Promise<void> {
    this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.CHDIR, 0, 0n, 0n, 0n, encodeBytePath(path)),
    );
  }

  async fchdir(fd: number): Promise<void> {
    this.unwrapSimple(await this.runSimpleAsync(VfsOpcode.FCHDIR, 0, BigInt(fd), 0n, 0n, EMPTY));
  }

  async getcwd(): Promise<Uint8Array> {
    const res = this.unwrapSimple(
      await this.runSimpleAsync(VfsOpcode.GETCWD, 0, 0n, 0n, 0n, EMPTY),
    );
    return res.payload.slice();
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

  fcntlFdSync(fd: number, cmd: number, arg = 0n, expectedIncarnation = 0): bigint {
    return this.unwrapSimple(
      this.runSimpleSync(
        VfsOpcode.FCNTL_FD,
        cmd,
        BigInt(fd),
        arg,
        BigInt(expectedIncarnation),
        EMPTY,
      ),
    ).res;
  }

  fcntlLockSync(
    fd: number,
    options: FcntlLockOptions & { readonly control?: SyncWaitControl },
  ): void {
    const flags = encodeFcntlLockFlags(
      options.style,
      options.type,
      Boolean(options.wait),
      options.whence,
    );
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

  fcntlGetLockSync(fd: number, options: FcntlGetLockOptions): FcntlLockConflict | undefined {
    const flags = encodeFcntlGetLockFlags(options.style, options.type, options.whence);
    const res = this.unwrapSimple(
      this.runSimpleSync(
        VfsOpcode.FCNTL_LOCK,
        flags,
        BigInt(fd),
        options.start ?? 0n,
        options.length ?? 0n,
        EMPTY,
      ),
    );
    return decodeFcntlGetLockReply(res);
  }

  chdirSync(path: BytePath): void {
    this.unwrapSimple(this.runSimpleSync(VfsOpcode.CHDIR, 0, 0n, 0n, 0n, encodeBytePath(path)));
  }

  fchdirSync(fd: number): void {
    this.unwrapSimple(this.runSimpleSync(VfsOpcode.FCHDIR, 0, BigInt(fd), 0n, 0n, EMPTY));
  }

  getcwdSync(): Uint8Array {
    return this.unwrapSimple(
      this.runSimpleSync(VfsOpcode.GETCWD, 0, 0n, 0n, 0n, EMPTY),
    ).payload.slice();
  }

  /** Helper exposing FcntlFdCmd constants cleanly. */
  static readonly fcntlCmd = FcntlFdCmd;

  // ---- Exclusive Lane Lock & Protocol Helpers ----

  private acquireLane(): number {
    // Releases a caller left unrun are gone by the next request; never hold a stop on them.
    this.releasesRan();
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
    this.waitUntilSync(() => this.checkAttachReady(), control);
  }

  /** Park on this lane's wake word until `ready` holds; the kernel wakes it on every attach. */
  private waitUntilSync(ready: () => boolean, control?: SyncWaitControl): void {
    const ctrl = this.view.ctrl;
    const park = this.park;
    while (true) {
      const seq = park ? atomicsLoad(park, 0) : atomicsLoad(ctrl, WORD_WAIT_SEQ);
      if (ready()) return;
      if (control) {
        const unwind = pollActive(control);
        if (unwind) throw unwind.error;
        if (control.isJobStopped?.() === true) {
          control.parkIfJobStopped?.();
          continue;
        }
        if (control.interruptPending?.() === true) {
          throw new VfsErrnoError(Errno.EINTR, "VFS call interrupted while awaiting lane attach");
        }
      }
      if (park) {
        atomicsWait(park, 0, seq);
      } else {
        atomicsWait(ctrl, WORD_WAIT_SEQ, seq);
      }
    }
  }

  private async waitForAttachAsync(): Promise<void> {
    const cancel = createDeferredVoid();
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
      const seq = atomicsLoad(ctrl, WORD_WAIT_SEQ);
      if (this.checkAttachReady()) return;
      try {
        await raceNativePromises(this.waitForSeqChangeAsync(seq), cancelled);
      } finally {
        this.replyWake?.();
      }
    }
  }

  /** Whether the kernel acknowledged any attach of this lane; throws once the owner is lost. */
  private acknowledgedAny(): boolean {
    this.assertOwnerLive();
    if (atomicsLoad(this.view.ctrl, WORD_STATE) === LaneState.OWNER_LOST) {
      throw new VfsOwnerLostError();
    }
    return atomicsLoad(this.view.ctrl, WORD_ATTACH_GENERATION) !== ATTACH_GENERATION_UNSET;
  }

  private checkAttachReady(): boolean {
    this.assertOwnerLive();
    const ctrl = this.view.ctrl;
    if (atomicsLoad(ctrl, WORD_STATE) === LaneState.OWNER_LOST) {
      throw new VfsOwnerLostError();
    }
    const order = compareAttachGeneration(
      atomicsLoad(ctrl, WORD_ATTACH_GENERATION),
      this.attachGeneration,
    );
    if (order < 0) return false;
    if (order > 0) {
      throw new VfsOwnerLostError("Filesystem lane attachment was replaced");
    }
    this.attachReady = true;
    this.onAttachReady();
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
    while (true) {
      let retryForStop = false;
      const reply = this.withLaneSync((inc) => {
        this.writeSingleRequest(inc, opcode, flags, arg0, arg1, arg2, payload);
        if (!control) {
          const st = this.waitForNonActiveSync();
          if (st === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
          return this.collectTerminalReply(inc);
        }
        const waited = waitCancellableSync(this, this.park, control);
        if (waited.state === LaneState.OWNER_LOST) throw new VfsOwnerLostError();
        const terminal = this.collectTerminalReply(inc);
        if (waited.stoppedByJob && terminal.errno === Errno.EINTR) {
          retryForStop = true;
        }
        return terminal;
      }, control);
      if (retryForStop) {
        control?.parkIfJobStopped?.();
        if (control?.interruptPending?.() === true) return reply;
        continue;
      }
      if (control?.isJobStopped?.() === true) {
        control.parkIfJobStopped?.();
      }
      return reply;
    }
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

  private assertOwnerLive(): void {
    const epoch = atomicsLoad(this.view.ctrl, WORD_OWNER_EPOCH);
    if (epoch !== this.ownerEpoch || epoch === 0) {
      this.statCache.clear();
      throw new VfsOwnerLostError();
    }
  }

  private tryStatCacheLookup(rawPath: Uint8Array, follow: boolean) {
    return this.statCache.lookup(this.caller, rawPath, follow);
  }

  private unwrapStatCacheHit(entry: NonNullable<ReturnType<GuestStatCache["lookup"]>>): PathStat {
    return this.statCache.unwrapHit(entry);
  }

  private handleStatReply(
    rawPath: Uint8Array,
    follow: boolean,
    startGen: number,
    res: TerminalReply,
  ): PathStat {
    return this.statCache.handleReply(
      this.caller,
      rawPath,
      follow,
      startGen === this.callerGeneration,
      res,
    );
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
    atomicsStore(ctrl, WORD_OPCODE, opcode);
    atomicsStore(ctrl, WORD_FLAGS, flags);
    storeI64(ctrl, WORD_ARG0_LO, WORD_ARG0_HI, arg0);
    storeI64(ctrl, WORD_ARG1_LO, WORD_ARG1_HI, arg1);
    storeI64(ctrl, WORD_ARG2_LO, WORD_ARG2_HI, arg2);
    atomicsStore(ctrl, WORD_FRAME_LEN, frameLen);
    atomicsStore(ctrl, WORD_AUX_LEN, auxLen);
    atomicsStore(ctrl, WORD_CANCEL, LaneCancel.NONE);
    atomicsStore(ctrl, WORD_GUEST_FRAME_SEQ, GUEST_FRAME_SEQ_START);
    storeGrantRequirements(
      ctrl,
      carriesGrantRequirements(opcode) ? this.grantRequirements : NO_GRANT_REQUIREMENTS,
    );
    atomicsStore(ctrl, WORD_REQUEST_INCARNATION, inc);
    atomicsStore(ctrl, WORD_STATE, LaneState.REQUEST_READY);
    this.ringDoorbell();
    this.onRequest(opcode);
  }

  private ringDoorbell(): void {
    const ctrl = this.view.ctrl;
    atomicsAdd(ctrl, WORD_DOORBELL_SEQ, 1);
    const prev = atomicsCompareExchange(
      ctrl,
      WORD_DOORBELL_STATE,
      DoorbellState.IDLE,
      DoorbellState.SCHEDULED,
    );
    if (prev === DoorbellState.IDLE) atomicsNotify(ctrl, WORD_DOORBELL_STATE, 1);
    if (
      atomicsCompareExchange(ctrl, WORD_KICK_ARMED, KickFlag.ARMED, KickFlag.DISARMED) ===
      KickFlag.ARMED
    ) {
      postPortMessage(this.port, 0);
    }
  }

  private waitForNonActiveSync(): number {
    const ctrl = this.view.ctrl;
    const park = this.park;
    while (true) {
      const seq = park ? atomicsLoad(park, 0) : atomicsLoad(ctrl, WORD_WAIT_SEQ);
      const st = atomicsLoad(ctrl, WORD_STATE);
      if (st === LaneState.DONE || st === LaneState.FRAME_TO_GUEST || st === LaneState.OWNER_LOST) {
        return st;
      }
      if (atomicsLoad(ctrl, WORD_OWNER_EPOCH) !== this.ownerEpoch) return LaneState.OWNER_LOST;
      if (park) {
        atomicsWait(park, 0, seq);
      } else {
        atomicsWait(ctrl, WORD_WAIT_SEQ, seq);
      }
    }
  }

  private async waitForNonActiveAsync(): Promise<number> {
    const ctrl = this.view.ctrl;
    while (true) {
      const seq = atomicsLoad(ctrl, WORD_WAIT_SEQ);
      const st = atomicsLoad(ctrl, WORD_STATE);
      if (st === LaneState.DONE || st === LaneState.FRAME_TO_GUEST || st === LaneState.OWNER_LOST) {
        return st;
      }
      if (this.ownerLost || atomicsLoad(ctrl, WORD_OWNER_EPOCH) !== this.ownerEpoch) {
        return LaneState.OWNER_LOST;
      }
      await this.waitForSeqChangeAsync(seq);
    }
  }

  private ensurePortListener(): void {
    if (this.portListening) return;
    this.portListening = true;
    setPortMessageHandler(this.port, () => {
      this.replyWake?.();
    });
  }

  /**
   * Park until the kernel bumps the wait sequence, sends a coalesced reply port kick
   * (`WORD_REPLY_KICK_ARMED`), or the Page reports owner loss.
   */
  private async waitForSeqChangeAsync(seq: number): Promise<void> {
    if (this.ownerLost) return;
    const ctrl = this.view.ctrl;
    this.ensurePortListener();
    const waiter = createDeferredVoid();
    let settled = false;
    let timer: ReturnType<typeof scheduleTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        cancelTimeout(timer);
        timer = undefined;
      }
      if (this.replyWake === finish) {
        this.replyWake = undefined;
        atomicsStore(ctrl, WORD_REPLY_KICK_ARMED, KickFlag.DISARMED);
      }
      waiter.resolve();
    };
    this.replyWake = finish;
    atomicsStore(ctrl, WORD_REPLY_KICK_ARMED, KickFlag.ARMED);
    if (this.ownerLost || atomicsLoad(ctrl, WORD_WAIT_SEQ) !== seq) {
      finish();
      return;
    }
    if (this.replyWait) {
      const res = this.replyWait(ctrl, WORD_WAIT_SEQ, seq);
      if (!res.async) {
        finish();
        return;
      }
      afterNativePromise(res.value, finish, finish);
    } else if (this.replyRecheckMs !== null) {
      timer = scheduleTimeout(finish, this.replyRecheckMs);
    }
    await waiter.promise;
  }

  private assertFrameMatch(inc: number, expectedFrameSeq: number): void {
    const ctrl = this.view.ctrl;
    const replyInc = atomicsLoad(ctrl, WORD_REPLY_INCARNATION);
    const frameSeq = atomicsLoad(ctrl, WORD_FRAME_SEQ);
    if (replyInc !== inc || frameSeq !== expectedFrameSeq) {
      throw new VfsErrnoError(Errno.EIO, "VFS transport frame sequence/incarnation mismatch");
    }
  }

  private collectTerminalReply(inc: number): TerminalReply {
    this.assertOwnerLive();
    const ctrl = this.view.ctrl;
    const errno = atomicsLoad(ctrl, WORD_ERRNO);
    if (errno === ERRNO_OWNER_LOST) throw new VfsOwnerLostError();
    if (atomicsLoad(ctrl, WORD_REPLY_INCARNATION) !== inc) {
      throw new VfsErrnoError(Errno.EIO, "VFS transport terminal reply incarnation mismatch");
    }
    const res = loadI64(ctrl, WORD_RES_LO, WORD_RES_HI);
    const len = Math.max(0, Math.min(LANE_PAYLOAD_BYTES, atomicsLoad(ctrl, WORD_FRAME_LEN)));
    const payload = this.view.payload.slice(0, len);
    const replyFlags = claimReleases(
      ctrl,
      atomicsLoad(ctrl, WORD_REPLY_FLAGS),
      this.releaseClaim,
    );
    const replyEpoch = atomicsLoad(ctrl, WORD_REPLY_EPOCH);
    atomicsStore(ctrl, WORD_STATE, LaneState.IDLE);
    if ((replyFlags & ReplyFlagBit.RELEASE_HERE) !== 0) {
      this.releasing = true;
      this.onReleasesClaimed();
    }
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
      Math.min(LANE_PAYLOAD_BYTES, atomicsLoad(this.view.ctrl, WORD_FRAME_LEN)),
    );
    const copy = this.view.payload.slice(0, len);
    atomicsStore(this.view.ctrl, WORD_GUEST_FRAME_SEQ, expectedSeq);
    // Mutually exclusive CAS so guest ACK can never overwrite a concurrent terminal DONE/OWNER_LOST!
    const prev = atomicsCompareExchange(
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
    this.beforeWriteFrame(expectedSeq);
    this.assertOwnerLive();
    this.assertFrameMatch(inc, expectedSeq);
    const nextLen = gatherFromIovecs(iovecs, cursor, this.view.payload, LANE_PAYLOAD_BYTES);
    atomicsStore(this.view.ctrl, WORD_FRAME_LEN, nextLen);
    atomicsStore(this.view.ctrl, WORD_GUEST_FRAME_SEQ, expectedSeq);
    // Mutually exclusive CAS so guest input frame can never overwrite concurrent terminal DONE!
    const prev = atomicsCompareExchange(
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
    return atomicsLoad(this.view.ctrl, WORD_NAMESPACE_EPOCH);
  }

  /** Low-level synchronous SAB RPC hook for companion frontends (e.g. WASI FileSystem adapter). */
  /**
   * Run `run` with every request it makes authorized under `requirements` (at most
   * `GRANT_REQUIREMENT_SLOTS`): the kernel refuses a request unless each named slot's exact grant
   * holds its right. Slot bookkeeping requests are exempt (`carriesGrantRequirements`).
   */
  withGrantRights<T>(requirements: readonly GrantRequirement[], run: () => T): T {
    if (requirements.length > GRANT_REQUIREMENT_SLOTS) {
      throw new VfsErrnoError(Errno.EINVAL, "Too many grant requirements for one request");
    }
    const outer = this.grantRequirements;
    this.grantRequirements = requirements;
    try {
      return run();
    } finally {
      this.grantRequirements = outer;
    }
  }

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

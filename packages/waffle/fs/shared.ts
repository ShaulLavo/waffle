import { WatchRing } from "./watch/watch-ring.js";
import type { MemoryBudget } from "./shared/memory-budget.js";
import { allocateStartupRoot } from "./shared/root-memory-budget.js";
import { DirtyAdmission, DIRTY_NODE_UNITS } from "./storage/dirty-admission.js";
import type { SharedPageVersion } from "./shared/shared-version-pages.js";
import {
  IdentityAllocator,
  readIdentityWords,
  writeIdentityWords,
  type FileIdentity,
  type FileId,
  type FileVersion,
} from "./storage/file-identity.js";
import { atomicsLoad } from "../proc/intrinsics/core.js";
import { PublicationDomain, type PublicationAdmission } from "./publication.js";
import type { PublicationBuffers } from "./publication-internal.js";
import type { FileHandle, FileStat, FileTime } from "../core/index.js";
import { fileTimeNow } from "../core/filesystem.js";
import {
  FilesystemError,
  DEFAULT_SHARED_MAX_BYTES,
  normalizeSharedMaxBytes,
  type FilesystemSection,
} from "./protocol.js";
import {
  DATA_PAGE_BYTES,
  TOTAL_DATA_PAGES,
  MAX_FILES,
  SLOT_WORDS,
  HEADER_WORDS,
  MACHINE_ID_OFFSET,
  SLOT_OFFSET,
  WATCH_OFFSET,
  SHARED_ROOT_BYTES,
} from "./storage/storage-geometry.js";
import { SHARED_SEGMENT_BYTES } from "./storage/shared-capacity.js";
import {
  CAPACITY,
  FILE_SIZE,
  HANDLE,
  MODE,
  RESIDENT,
  REVISION_STATE,
  SERVICE_OWNER,
  USED_PAGES,
  slotWord,
} from "./shared/layout.js";
import { MissingSegmentError, SharedFilesystemPages, type SharedSegment } from "./shared/pages.js";
import {
  MissingDataError,
  SharedFilesystemFileData,
  fixedWriteSources,
  type PlannedIdentityRevision,
  type StagedWrite,
} from "./shared/file-data.js";

import {
  ATIME,
  CTIME,
  INO,
  MTIME,
  NLINK,
  DIRTY_MARK,
  DIRTY_SIZE,
  FILE_LOCK,
  REGISTERED_SLOTS,
  advanceSlotRevision,
  clearRegisteredSlot,
  readSharedMachineId,
  readSlotRevision,
  readSlotStat,
  readSlotTime,
  readSnapshotStat,
  reconcileSlotDirty,
  sameSlotTimes,
  storeSlotTime,
  storeSlotTimes,
  writeRegisteredSlot,
  writeSharedMachineId,
} from "./shared/root-metadata.js";

export {
  machineIdFromWorkspace,
  readSharedMachineId,
  writeSharedMachineId,
  sharedRevoked,
} from "./shared/root-metadata.js";
export { SHARED_SEGMENT_BYTES, DEFAULT_SHARED_MAX_BYTES } from "./protocol.js";
export { SLOT_WORDS } from "./storage/storage-geometry.js";
export { MissingSegmentError, MissingDataError, fixedWriteSources };
export type { SharedSegment, StagedWrite };

const MAGIC = 0x42574653;
const FILE_ID = 13;
const FILE_VERSION = 17;
const GLOBAL_LOCK = 1;
const CHANGE_SEQUENCE = 12;
/** Active POSIX byte-range lock count maintained by FilesystemService so fd_close skips RPCs when 0. */
export const POSIX_LOCK_COUNT = 13;
// Unlinks of this table, for capability trimming. Kept across remount, so it never repeats.
const UNLINK_GENERATION = 31;
export const CLIENT_MODE = 30;
export const CLIENT_MODE_NO_DIRECT_IO = 1;
export const CLIENT_MODE_NO_CLIENT_CACHE = 2;
export const CLIENT_MODE_NO_WATCH_DRAIN = 4;
const REFS = 6;
const UNLINKED = 7;
export interface SharedFileSnapshot {
  stat: FileStat;
  data: Uint8Array;
  revision: number;
}
export interface SharedFileInfo extends FileStat {
  capacity: number;
}
/** Shared metadata and a pool of fixed data segments. The owner state builds a segment when a
 * page in it is first needed; every other state holds only the segments it was given. A page
 * table entry can name a page in a segment this agent lacks: each path below resolves its
 * backing before it changes anything, and a miss sends that operation to the owner. */
export class SharedFilesystemState {
  readonly buffer: SharedArrayBuffer;
  readonly dirtyAdmission: DirtyAdmission;
  readonly identities: IdentityAllocator;
  private identityGroup = false;
  readonly cells: Int32Array;
  readonly owners: Int32Array;
  readonly slots: Int32Array;
  /** The slot table again, as 64-bit cells for the time fields. */
  private readonly times: BigUint64Array;
  readonly pages: Int32Array;
  readonly segments: SharedArrayBuffer[];
  readonly pendingSegments: SharedSegment[];
  private readonly backing: SharedFilesystemPages;
  private readonly fileData: SharedFilesystemFileData;
  private serviceMutation = false;
  private globalOwner: number | undefined;
  private globalDepth = 0;
  private fileOwnsGlobal = new Set<number>();
  private currentOwner: number | undefined;
  readonly publication?: PublicationDomain;
  readonly watch: WatchRing;
  /** Slots this state has registered or seen registered, so listing them need not walk the
   * whole identity table. Entries whose slot was freed since are dropped as they are found. */
  private registeredIndex?: Set<number>;
  /** The index in ascending slot order, rebuilt only after the index changes. */
  private registeredOrder?: number[];
  onContention?: () => void;
  constructor(
    buffer?: SharedArrayBuffer,
    maxBytes = DEFAULT_SHARED_MAX_BYTES,
    readonly lockOwner = SERVICE_OWNER,
    segments: readonly SharedArrayBuffer[] = [],
    private readonly section?: FilesystemSection,
    publication?: PublicationBuffers,
    readonly startupMemoryBudget?: MemoryBudget,
  ) {
    if (buffer && startupMemoryBudget)
      throw new TypeError("an imported root cannot use startup allocation admission");
    const allocation = startupMemoryBudget
      ? allocateStartupRoot(startupMemoryBudget, SHARED_ROOT_BYTES)
      : undefined;
    this.buffer = buffer ?? allocation?.buffer ?? SharedFilesystemState.createBuffer();
    buffer = this.buffer;
    try {
      this.dirtyAdmission = new DirtyAdmission(buffer);
      if (publication) this.publication = new PublicationDomain(publication, lockOwner, section);
      const pageReaders = publication?.pageReaders
        ? new Int32Array(publication.pageReaders)
        : undefined;
      this.cells = new Int32Array(buffer, 0, HEADER_WORDS);
      this.watch = new WatchRing(buffer, WATCH_OFFSET);
      this.identities = new IdentityAllocator(new Int32Array(buffer, 16 * 4, 9));
      const initialized = Atomics.compareExchange(this.cells, 0, 0, MAGIC);
      if (initialized === 0) {
        Atomics.store(this.cells, USED_PAGES, 0);
        Atomics.store(this.cells, 4, normalizeSharedMaxBytes(maxBytes) / SHARED_SEGMENT_BYTES);
      }
      while (initialized !== 0 && Atomics.load(this.cells, 0) !== MAGIC) {
        /* another connection initializes */
      }
      this.owners = new Int32Array(buffer, HEADER_WORDS * 4, TOTAL_DATA_PAGES);
      this.slots = new Int32Array(buffer, SLOT_OFFSET * 4, MAX_FILES * SLOT_WORDS);
      this.times = new BigUint64Array(buffer, SLOT_OFFSET * 4, (MAX_FILES * SLOT_WORDS) / 2);
      this.backing = new SharedFilesystemPages(
        buffer,
        this.cells,
        this.owners,
        this.slots,
        this.dirtyAdmission,
        lockOwner,
        pageReaders,
        segments,
        (slot, size, resident) => this.checkDirty(slot, size, resident),
      );
      this.pages = this.backing.pages;
      this.segments = this.backing.segments;
      this.pendingSegments = this.backing.pendingSegments;
      this.fileData = new SharedFilesystemFileData(this.slots, this.backing, this.publication, {
        assertDirectPublication: (admission) => this.assertDirectPublication(admission),
        checkDirty: (slot, size) => this.checkDirty(slot, size),
        dirty: (slot, size) => this.dirty(slot, size),
        prepareIdentityVersion: (slot, changed) => this.prepareIdentityVersion(slot, changed),
        commitIdentityVersion: (slot, identity) => this.commitIdentityVersion(slot, identity),
        publicationFile: (slot, identity) => this.publicationFile(slot, identity),
        mtime: (slot) => this.time(slot, MTIME),
        setModified: (slot, time) => this.setModified(slot, time),
        changed: (slot) => this.changed(slot),
        wakeChange: () => {
          Atomics.add(this.cells, CHANGE_SEQUENCE, 1);
        },
      });
      allocation?.publish();
    } catch (error) {
      allocation?.cancel();
      throw error;
    }
  }
  retainVersionPages(handle: FileHandle, offset: number, length: number): SharedPageVersion {
    this.globalLock();
    try {
      const slot = this.slot(handle);
      this.settleUnderLock(slot);
      this.checkFile(slot, handle);
      this.checkAccess(slot, 4);
      this.backing.assertRetention();
      const size = this.slots[slotWord(slot, FILE_SIZE)]!;
      if (!(this.slots[slotWord(slot, REVISION_STATE)]! & RESIDENT))
        throw new MissingDataError("shared filesystem file has not been loaded");
      return this.backing.retainVersionPages(slot, offset, length, size, (pages) =>
        this.releaseVersionPages(pages),
      );
    } finally {
      this.globalUnlock();
    }
  }
  readerPinBytes(): number {
    return this.backing.readerPinBytes();
  }
  setClientMode(mode: number): void {
    Atomics.store(this.cells, CLIENT_MODE, mode | 0);
  }
  setMachineId(machineId: string): void {
    writeSharedMachineId(this.cells, machineId);
  }
  getMachineId(): string | undefined {
    return readSharedMachineId(this.cells);
  }
  isDirectDisabled(): boolean {
    return (atomicsLoad(this.cells, CLIENT_MODE) & CLIENT_MODE_NO_DIRECT_IO) !== 0;
  }
  isClientCacheDisabled(): boolean {
    return (atomicsLoad(this.cells, CLIENT_MODE) & CLIENT_MODE_NO_CLIENT_CACHE) !== 0;
  }
  isWatchDrainDisabled(): boolean {
    return (atomicsLoad(this.cells, CLIENT_MODE) & CLIENT_MODE_NO_WATCH_DRAIN) !== 0;
  }
  /** Reset all per-mount filesystem state in place across Host remount/demotion while preserving
   * tab-lifetime header invariants (`MAGIC`, `maxSegments`, owner/probe words, `WATCH_OFFSET`,
   * `watch.cells[3]`, `CLIENT_MODE`, `UNLINK_GENERATION`, `MACHINE_ID_OFFSET..76`) and reusing
   * tab-lifetime segments at their exact indexes. */
  resetForRemount(retainedSegments: readonly (SharedArrayBuffer | undefined)[] = []): void {
    Atomics.store(this.cells, GLOBAL_LOCK, 0);
    Atomics.store(this.cells, USED_PAGES, 0);
    for (let i = 7; i <= 25; i++) Atomics.store(this.cells, i, 0);
    this.backing.resetHints();
    for (let i = 32; i < MACHINE_ID_OFFSET; i++) Atomics.store(this.cells, i, 0);
    this.owners.fill(0);
    this.slots.fill(0);
    this.backing.clearBacking();
    this.fileData.clearStages();
    this.serviceMutation = false;
    this.globalOwner = undefined;
    this.globalDepth = 0;
    this.fileOwnsGlobal.clear();
    this.currentOwner = undefined;
    this.backing.resetSegments(retainedSegments);
  }
  private releaseVersionPages(pages: Uint32Array): void {
    this.globalLock(undefined, this.lockOwner, false, "release");
    try {
      this.backing.releaseVersionPages(pages);
    } finally {
      this.globalUnlock();
    }
  }
  /** Reserves growth and every COW page before publication changes logical state. */
  prepareVersionWrite(
    handle: FileHandle,
    offset: number,
    length: number,
    size: number,
  ): { rollback(): void; commit(): void } {
    const slot = this.slot(handle);
    this.lock(slotWord(slot, FILE_LOCK));
    let undo: () => void;
    try {
      undo = this.backing.reserveVersionWrite(slot, offset, length, size);
    } finally {
      this.unlock(slotWord(slot, FILE_LOCK));
    }
    return this.backing.versionWrite(undo);
  }
  static createBuffer(memoryBudget?: MemoryBudget): SharedArrayBuffer {
    if (!memoryBudget) return new SharedArrayBuffer(SHARED_ROOT_BYTES);
    const allocation = allocateStartupRoot(memoryBudget, SHARED_ROOT_BYTES);
    try {
      allocation.publish();
      return allocation.buffer;
    } catch (error) {
      allocation.cancel();
      throw error;
    }
  }

  /** Attaches an announced segment at its index. A segment is always complete when it is
   * announced. Delivery can repeat, arrive out of order or follow a launch snapshot, so the
   * first wrapper accepted for an index stays and later ones are ignored. */
  addSegment(buffer: SharedArrayBuffer, index: number): void {
    this.backing.addSegment(buffer, index);
  }
  takeNewSegments(): SharedSegment[] {
    return this.backing.takeNewSegments();
  }
  private findSlot(handle: FileHandle, create = false): number {
    if (!Number.isInteger(handle) || handle < 0 || handle >= 0x7ffffffe) return 0;
    const start = handle % (MAX_FILES - 1);
    let available = 0;
    for (let probe = 0; probe < MAX_FILES - 1; probe++) {
      const slot = ((start + probe) % (MAX_FILES - 1)) + 1;
      const key = Atomics.load(this.slots, slotWord(slot, HANDLE));
      if (key === handle + 1) return slot;
      if (key <= 0 && !available) available = slot;
      // A matching tombstone ends this handle's probe chain, even after table saturation.
      if (key === 0 || key === -handle - 1) return create ? available : 0;
    }
    return create ? available : 0;
  }
  private slot(handle: FileHandle): number {
    const slot = this.findSlot(handle);
    if (!slot) throw new FilesystemError(8);
    return slot;
  }
  fileSlot(handle: FileHandle): number {
    const slot = this.findSlot(handle);
    return slot !== 0 && Atomics.load(this.slots, slotWord(slot, 0)) === 1 ? slot : 0;
  }
  hasFile(handle: FileHandle): boolean {
    const slot = this.findSlot(handle);
    return slot !== 0 && Atomics.load(this.slots, slotWord(slot, 0)) === 1;
  }
  isUnlinked(handle: FileHandle): boolean {
    const slot = this.findSlot(handle);
    return slot !== 0 && Atomics.load(this.slots, slotWord(slot, UNLINKED)) !== 0;
  }
  /** Spin for a held lock. Only a contended caller checks revocation here; every acquirer
   * checks it once after its locks are held, so a revoked guest never proceeds under a lock. */
  private contend(
    cells: Int32Array,
    index: number,
    revoked: (() => boolean) | undefined,
    owner: number,
  ): void {
    for (;;) {
      if (revoked?.()) throw new FilesystemError(11);
      this.publication?.assertLive();
      this.onContention?.();
      if (Atomics.compareExchange(cells, index, 0, owner) === 0) return;
    }
  }
  private assertLockAccess(access: "data" | "activation" | "release"): void {
    if (access === "release") return;
    if (access === "activation") this.publication?.assertLive();
    else this.publication?.assertAccess();
  }
  private lock(
    index: number,
    revoked?: () => boolean,
    owner = this.lockOwner,
    access: "data" | "release" = "data",
  ): void {
    const global =
      (this.dirtyAdmission.enabled || !!this.publication || this.identities.active) &&
      this.globalOwner === undefined;
    if (global) this.globalLock(revoked, owner, false, access);
    else this.assertLockAccess(access);
    this.section?.enter();
    let held = false;
    try {
      if (Atomics.compareExchange(this.slots, index, 0, owner) !== 0)
        this.contend(this.slots, index, revoked, owner);
      held = true;
      if (revoked?.()) throw new FilesystemError(11);
      // Every owner operation on a file first applies the staged writes its clients committed,
      // so no owner path can serve, persist or reclaim that file's older bytes.
      if (this.fileData.hasStages) this.fileData.settleStaged((index - FILE_LOCK) / SLOT_WORDS);
      if (global) this.fileOwnsGlobal.add(index);
    } catch (error) {
      if (held) Atomics.compareExchange(this.slots, index, owner, 0);
      this.section?.exit();
      if (global) this.globalUnlock(owner);
      throw error;
    }
  }
  private unlock(index: number, owner = this.lockOwner): void {
    Atomics.compareExchange(this.slots, index, owner, 0);
    this.section?.exit();
    if (!this.fileOwnsGlobal.delete(index)) return;
    this.globalUnlock(owner);
  }
  private globalLock(
    revoked?: () => boolean,
    owner = this.lockOwner,
    nonblocking = false,
    access: "data" | "activation" | "release" = "data",
    revocation: "global" | "file" = "global",
  ): void {
    if (this.globalOwner === owner) {
      this.assertLockAccess(access);
      this.globalDepth++;
      return;
    }
    if (this.serviceMutation && owner === SERVICE_OWNER) {
      this.assertLockAccess(access);
      return;
    }
    this.section?.enter();
    let held = false;
    try {
      held = Atomics.compareExchange(this.cells, GLOBAL_LOCK, 0, owner) === 0;
      if (!held && nonblocking) throw new FilesystemError(6);
      if (!held) this.contend(this.cells, GLOBAL_LOCK, revoked, owner);
      held = true;
      if (revocation === "global" && revoked?.()) throw new FilesystemError(11);
      this.assertLockAccess(access);
      this.globalOwner = owner;
    } catch (error) {
      if (held) Atomics.compareExchange(this.cells, GLOBAL_LOCK, owner, 0);
      this.section?.exit();
      throw error;
    }
  }
  private globalUnlock(owner = this.lockOwner): void {
    if (this.globalDepth > 0) {
      this.globalDepth--;
      return;
    }
    if (this.serviceMutation) return;
    this.globalOwner = undefined;
    Atomics.compareExchange(this.cells, GLOBAL_LOCK, owner, 0);
    this.section?.exit();
  }
  activateResidentAuthority(): void {
    this.globalLock(undefined, this.lockOwner, false, "activation");
    try {
      this.publication!.activateResident();
    } finally {
      this.globalUnlock();
    }
  }
  beginServiceMutation(epoch: Int32Array, residentGrant = 0): void {
    this.globalLock();
    try {
      this.publication?.assertCurrent(residentGrant);
    } catch (error) {
      this.globalUnlock();
      throw error;
    }
    this.serviceMutation = true;
    Atomics.add(epoch, 0, 1);
  }
  endServiceMutation(epoch: Int32Array): void {
    Atomics.add(epoch, 0, 1);
    this.serviceMutation = false;
    this.globalUnlock();
  }
  get ownsServiceMutation(): boolean {
    return this.serviceMutation;
  }
  mutate<T>(
    epoch: Int32Array | undefined,
    revoked: (() => boolean) | undefined,
    fn: () => T,
    owner = this.lockOwner,
  ): T {
    this.globalLock(revoked, owner);
    if (epoch) Atomics.add(epoch, 0, 1);
    const previous = this.currentOwner;
    this.currentOwner = owner;
    try {
      this.publication?.assertCurrent();
      return fn();
    } finally {
      this.currentOwner = previous;
      if (epoch) Atomics.add(epoch, 0, 1);
      this.globalUnlock(owner);
    }
  }
  private time(slot: number, field: number): FileTime {
    return readSlotTime(this.times, slot, field);
  }
  private setTime(slot: number, field: number, time: FileTime): void {
    storeSlotTime(this.times, slot, field, time);
  }
  /** Content changes set mtime and ctime together. */
  private setModified(slot: number, time: FileTime): void {
    this.setTime(slot, MTIME, time);
    this.setTime(slot, CTIME, time);
  }
  get changeSequence(): number {
    return Atomics.load(this.cells, CHANGE_SEQUENCE);
  }
  private changed(slot: number): void {
    advanceSlotRevision(this.slots, slot);
    Atomics.add(this.cells, CHANGE_SEQUENCE, 1);
  }
  private checkDirty(slot: number, size: number, resident = this.backing.residentBytes()): void {
    this.dirtyAdmission.checkFile(
      resident,
      this.slots[slotWord(slot, DIRTY_SIZE)]!,
      size,
      this.slots[slotWord(slot, DIRTY_MARK)] !== 1,
    );
  }
  private dirty(slot: number, size = this.slots[slotWord(slot, FILE_SIZE)]!): void {
    if (!this.dirtyAdmission.enabled) return;
    const previous = this.slots[slotWord(slot, DIRTY_SIZE)]!;
    this.dirtyAdmission.file(
      this.backing.residentBytes(),
      previous,
      size,
      this.slots[slotWord(slot, DIRTY_MARK)] !== 1,
    );
    this.slots[slotWord(slot, DIRTY_SIZE)] = Math.max(previous, size);
    this.slots[slotWord(slot, DIRTY_MARK)] = 1;
  }
  checkDirtyGrowth(handle: FileHandle, size: number): void {
    this.checkDirty(this.slot(handle), size);
  }
  prepareDirtyMutation(files: ReadonlyMap<FileHandle, number>, namespace: number): void {
    let bytes = 0,
      metadata = 0;
    for (const [handle, size] of files) {
      const slot = this.slot(handle);
      this.checkDirty(slot, size);
      bytes += Math.max(0, size - this.slots[slotWord(slot, DIRTY_SIZE)]!) * 2;
      if (this.slots[slotWord(slot, DIRTY_MARK)] !== 1) metadata += DIRTY_NODE_UNITS;
    }
    this.dirtyAdmission.mutation(this.backing.residentBytes(), namespace, bytes, metadata);
    for (const [handle, size] of files) {
      const slot = this.slot(handle);
      this.slots[slotWord(slot, DIRTY_SIZE)] = Math.max(
        size,
        this.slots[slotWord(slot, DIRTY_SIZE)]!,
      );
      this.slots[slotWord(slot, DIRTY_MARK)] = 1;
    }
  }
  reconcileDirty(
    handles: Iterable<FileHandle>,
    namespace: number,
    dirtyNamespace: number,
    isDirty: (handle: FileHandle, kind: number, revision: number, dirtyMark: number) => boolean,
  ): void {
    if (!this.dirtyAdmission.enabled) return;
    let dirtyBytes = 0;
    let dirtyMetadata = 0;
    for (const handle of handles) {
      const slot = this.findSlot(handle);
      if (!slot) continue;
      if (this.fileData.hasStages && this.fileData.hasStage(slot)) this.settleUnderLock(slot);
      const size = reconcileSlotDirty(this.slots, slot, handle, isDirty);
      if (size === undefined) continue;
      dirtyBytes += size * 2;
      dirtyMetadata += DIRTY_NODE_UNITS;
    }
    this.dirtyAdmission.reconcile(namespace, dirtyNamespace, dirtyBytes, dirtyMetadata);
  }
  private checkFile(slot: number, handle: FileHandle): void {
    if (this.slots[slotWord(slot, HANDLE)] !== handle + 1) throw new FilesystemError(8);
    if (this.slots[slotWord(slot, 0)] !== 1) throw new FilesystemError(31);
  }
  private refreshRegistered(slot: number, stat: FileStat): boolean {
    if (!this.slots[slotWord(slot, 0)] || this.slots[slotWord(slot, INO)] !== stat.ino)
      return false;
    Atomics.store(this.slots, slotWord(slot, NLINK), stat.nlink);
    if (this.slots[slotWord(slot, MODE)] !== (stat.mode ?? -1)) {
      this.slots[slotWord(slot, MODE)] = stat.mode ?? -1;
      this.changed(slot);
    }
    if (stat.kind === "directory" && !sameSlotTimes(this.times, slot, stat)) {
      storeSlotTimes(this.times, slot, stat);
      this.changed(slot);
    }
    return true;
  }
  register(
    handle: FileHandle,
    stat: FileStat,
    data?: Uint8Array,
    resident = true,
    identity?: FileIdentity,
  ): void {
    this.globalLock();
    try {
      const slot = this.findSlot(handle, true);
      if (!slot) throw new FilesystemError(51, "shared filesystem identity table exhausted");
      this.lock(slotWord(slot, FILE_LOCK));
      let pinned = false;
      try {
        if (this.refreshRegistered(slot, stat)) return;
        this.dirtyAdmission.pin(1, this.backing.residentBytes());
        pinned = true;
        const loaded = resident || stat.size === 0;
        if (stat.kind === "file" && loaded)
          this.fileData.initializeRegisteredFile(slot, stat, data);
        writeRegisteredSlot(this.cells, this.slots, this.times, slot, stat, loaded);
        if (identity) this.installIdentity(slot, identity);
        this.publishHandle(slot, handle);
      } catch (error) {
        if (pinned) this.dirtyAdmission.pin(-1, this.backing.residentBytes());
        throw error;
      } finally {
        this.unlock(slotWord(slot, FILE_LOCK));
      }
    } finally {
      this.globalUnlock();
    }
  }
  /** Waits for the global lock like stat() does: another owner's critical section is short, and
   * the owner's contention sweep reclaims a dead holder's lock. A non-blocking probe here failed
   * blocking descriptor reads with EAGAIN. revoked ends the wait for a cancelled request. */
  identity(handle: FileHandle, revoked?: () => boolean): FileIdentity | undefined {
    this.globalLock(revoked, this.lockOwner);
    try {
      const slot = this.findSlot(handle);
      if (!slot) return undefined;
      const id = readIdentityWords(this.slots, slotWord(slot, FILE_ID));
      if (id === 0n) return undefined;
      return {
        id: id as FileId,
        version: readIdentityWords(this.slots, slotWord(slot, FILE_VERSION)) as FileVersion,
      };
    } finally {
      this.globalUnlock();
    }
  }
  updateIdentity(handle: FileHandle, identity: FileIdentity): void {
    const slot = this.findSlot(handle);
    if (slot) this.installIdentity(slot, identity);
  }
  applyPlannedIdentities(apply: () => void): void {
    this.identityGroup = true;
    try {
      apply();
    } finally {
      this.identityGroup = false;
    }
  }
  private installIdentity(slot: number, identity: FileIdentity): void {
    writeIdentityWords(this.slots, slotWord(slot, FILE_ID), identity.id);
    writeIdentityWords(this.slots, slotWord(slot, FILE_VERSION), identity.version);
  }
  private prepareIdentityVersion(
    slot: number,
    changed: boolean,
  ): PlannedIdentityRevision | undefined {
    if (!changed || this.identityGroup || !this.identities.active) return undefined;
    const id = readIdentityWords(this.slots, slotWord(slot, FILE_ID));
    if (id === 0n) throw new FilesystemError(29, "missing shared file identity");
    const allocation = this.identities.stage();
    return { allocation, identity: { id: id as FileId, version: allocation.versions(1)[0]! } };
  }
  private commitIdentityVersion(slot: number, revision: PlannedIdentityRevision | undefined): void {
    if (!revision) return;
    this.identities.copyFrom(revision.allocation);
    this.installIdentity(slot, revision.identity);
    this.watch.change(revision.identity.id, this.slots[slotWord(slot, MODE)]!);
  }
  private publicationFile(slot: number, revision: PlannedIdentityRevision | undefined) {
    const id = readIdentityWords(this.slots, slotWord(slot, FILE_ID));
    if (id === 0n) throw new FilesystemError(29, "missing shared file identity");
    return {
      birthHistory: this.publication!.buffers.history,
      ino: this.slots[slotWord(slot, INO)]!,
      id: id as FileId,
      version:
        revision?.identity.version ??
        (readIdentityWords(this.slots, slotWord(slot, FILE_VERSION)) as FileVersion),
    };
  }
  /** Install persisted bytes without changing the file's metadata or dirty revision. */
  hydrate(handle: FileHandle, data: Uint8Array): void {
    this.globalLock();
    try {
      const slot = this.slot(handle);
      this.lock(slotWord(slot, FILE_LOCK));
      try {
        this.checkFile(slot, handle);
        this.fileData.hydrate(slot, data);
      } finally {
        this.unlock(slotWord(slot, FILE_LOCK));
      }
    } finally {
      this.globalUnlock();
    }
  }
  isResident(handle: FileHandle): boolean {
    const slot = this.findSlot(handle);
    if (!slot) return false;
    this.lock(slotWord(slot, FILE_LOCK));
    try {
      return (
        this.slots[slotWord(slot, HANDLE)] === handle + 1 &&
        this.slots[slotWord(slot, 0)] === 1 &&
        (this.slots[slotWord(slot, REVISION_STATE)]! & RESIDENT) !== 0
      );
    } finally {
      this.unlock(slotWord(slot, FILE_LOCK));
    }
  }
  /** Publishes a registered slot's handle, then adds the slot to this state's index. */
  private publishHandle(slot: number, handle: FileHandle): void {
    Atomics.store(this.slots, slotWord(slot, HANDLE), handle + 1);
    if (!this.registeredIndex || this.registeredIndex.has(slot)) return;
    this.registeredIndex.add(slot);
    this.registeredOrder = undefined;
  }
  /** Bounded by the resident identity table, not the size of the persisted namespace. In slot
   * order. Another agent's registration, or one racing this read, makes the indexed count differ
   * from the header's, and then the whole table is walked and the index rebuilt. */
  registeredHandles(): FileHandle[] {
    const expected = Atomics.load(this.cells, REGISTERED_SLOTS);
    const indexed = this.indexedHandles();
    if (indexed?.length === expected) return indexed;
    const handles: FileHandle[] = [];
    const index = new Set<number>();
    for (let slot = 1; slot < MAX_FILES; slot++) {
      const handle = Atomics.load(this.slots, slotWord(slot, HANDLE)) - 1;
      if (handle < 0) continue;
      handles.push(handle);
      index.add(slot);
    }
    this.registeredIndex = index;
    this.registeredOrder = undefined;
    return handles;
  }
  private indexedHandles(): FileHandle[] | undefined {
    const index = this.registeredIndex;
    if (!index) return undefined;
    const order = (this.registeredOrder ??= Array.from(index).sort((a, b) => a - b));
    const handles: FileHandle[] = [];
    for (const slot of order) {
      const handle = Atomics.load(this.slots, slotWord(slot, HANDLE)) - 1;
      if (handle >= 0) handles.push(handle);
      else {
        index.delete(slot);
        this.registeredOrder = undefined;
      }
    }
    return handles;
  }
  revision(
    handle: FileHandle,
    nonblocking = false,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): number | undefined {
    return this.current(nonblocking, revoked, owner, () =>
      this.revisionLocked(handle, nonblocking, revoked, owner),
    );
  }
  private revisionLocked(
    handle: FileHandle,
    nonblocking: boolean,
    revoked: (() => boolean) | undefined,
    owner: number,
  ): number | undefined {
    const slot = this.findSlot(handle);
    if (!slot) return undefined;
    const lock = slotWord(slot, FILE_LOCK);
    this.section?.enter();
    try {
      if (Atomics.compareExchange(this.slots, lock, 0, owner) !== 0) {
        if (nonblocking) throw new FilesystemError(6);
        this.contend(this.slots, lock, revoked, owner);
      }
    } catch (error) {
      this.section?.exit();
      throw error;
    }
    try {
      if (revoked?.()) throw new FilesystemError(11);
      return this.slots[slotWord(slot, HANDLE)] === handle + 1 && this.slots[slotWord(slot, 0)]
        ? readSlotRevision(this.slots, slot)
        : undefined;
    } finally {
      this.unlock(slotWord(slot, FILE_LOCK), owner);
    }
  }
  /** One file lock covers the bytes, stat and revision; the returned bytes are an owned copy. */
  snapshot(handle: FileHandle): SharedFileSnapshot | undefined {
    const slot = this.findSlot(handle);
    if (!slot) return undefined;
    this.lock(slotWord(slot, FILE_LOCK));
    try {
      const base = slot * SLOT_WORDS;
      if (
        this.slots[base + HANDLE] !== handle + 1 ||
        this.slots[base] !== 1 ||
        !(this.slots[base + REVISION_STATE]! & RESIDENT)
      )
        return undefined;
      const stat = readSnapshotStat(this.slots, this.times, slot);
      const data = this.backing.snapshot(slot, stat.size);
      return { stat, data, revision: readSlotRevision(this.slots, slot) };
    } finally {
      this.unlock(slotWord(slot, FILE_LOCK));
    }
  }
  /** Eviction may discard a linked file only after its exact revision has been persisted.
   * Service-owned references include transient client cache entries, not just open descriptors. */
  evict(handle: FileHandle, revision: number): boolean {
    this.globalLock();
    try {
      const slot = this.findSlot(handle);
      if (!slot) return false;
      this.lock(slotWord(slot, FILE_LOCK));
      try {
        if (
          this.slots[slotWord(slot, HANDLE)] !== handle + 1 ||
          !this.slots[slotWord(slot, 0)] ||
          this.slots[slotWord(slot, REFS)] !== 0 ||
          readSlotRevision(this.slots, slot) !== revision
        )
          return false;
        this.freeLocked(slot);
        return true;
      } finally {
        this.unlock(slotWord(slot, FILE_LOCK));
      }
    } finally {
      this.globalUnlock();
    }
  }
  /** Drop a persisted payload without revoking open or transient cached identities. */
  unload(handle: FileHandle, revision: number): boolean {
    this.globalLock();
    try {
      const slot = this.findSlot(handle);
      if (!slot) return false;
      this.lock(slotWord(slot, FILE_LOCK));
      try {
        if (
          this.slots[slotWord(slot, HANDLE)] !== handle + 1 ||
          this.slots[slotWord(slot, 0)] !== 1 ||
          readSlotRevision(this.slots, slot) !== revision
        )
          return false;
        this.backing.freePagesLocked(slot);
        if (this.slots[slotWord(slot, FILE_SIZE)])
          this.slots[slotWord(slot, REVISION_STATE)]! &= ~RESIDENT;
        return true;
      } finally {
        this.unlock(slotWord(slot, FILE_LOCK));
      }
    } finally {
      this.globalUnlock();
    }
  }
  info(
    handle: FileHandle,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): SharedFileInfo | undefined {
    return this.current(false, revoked, owner, () => this.infoLocked(handle, revoked, owner));
  }
  private infoLocked(
    handle: FileHandle,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): SharedFileInfo | undefined {
    const slot = this.findSlot(handle);
    if (!slot) return undefined;
    this.lock(slotWord(slot, FILE_LOCK), revoked, owner);
    try {
      if (
        Atomics.load(this.slots, slotWord(slot, HANDLE)) !== handle + 1 ||
        Atomics.load(this.slots, slotWord(slot, 0)) !== 1
      )
        return undefined;
      return {
        ...readSlotStat(this.slots, this.times, slot, 1),
        capacity: Atomics.load(this.slots, slotWord(slot, CAPACITY)) * DATA_PAGE_BYTES,
      };
    } finally {
      this.unlock(slotWord(slot, FILE_LOCK), owner);
    }
  }
  stat(handle: FileHandle, revoked?: () => boolean, owner = this.lockOwner): FileStat | undefined {
    return this.current(false, revoked, owner, () => this.statLocked(handle, revoked, owner));
  }
  private statLocked(
    handle: FileHandle,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): FileStat | undefined {
    const slot = this.findSlot(handle);
    if (!slot) return undefined;
    this.lock(slotWord(slot, FILE_LOCK), revoked, owner);
    try {
      const kind = Atomics.load(this.slots, slotWord(slot, 0));
      if (!kind || Atomics.load(this.slots, slotWord(slot, HANDLE)) !== handle + 1)
        return undefined;
      return readSlotStat(this.slots, this.times, slot, kind);
    } finally {
      this.unlock(slotWord(slot, FILE_LOCK), owner);
    }
  }
  /** A name change of the inode. The tree records the same ctime for persistence, so the
   * revision, and with it the persisted payload, stays unchanged. */
  setNlink(handle: FileHandle, nlink: number, ctime: FileTime): void {
    const slot = this.findSlot(handle);
    if (!slot) return;
    this.lock(slotWord(slot, FILE_LOCK));
    try {
      if (this.slots[slotWord(slot, HANDLE)] !== handle + 1) return;
      Atomics.store(this.slots, slotWord(slot, NLINK), nlink);
      this.setTime(slot, CTIME, ctime);
    } finally {
      this.unlock(slotWord(slot, FILE_LOCK));
    }
  }
  private checkAccess(slot: number, access: number): void {
    const mode = this.slots[slotWord(slot, MODE)]!;
    if (mode >= 0 && ((mode >>> 6) & access) !== access) throw new FilesystemError(2);
  }
  setMode(handle: FileHandle, mode: number, ctime = fileTimeNow()): void {
    const slot = this.slot(handle);
    this.lock(slotWord(slot, FILE_LOCK));
    try {
      if (this.slots[slotWord(slot, HANDLE)] !== handle + 1) throw new FilesystemError(8);
      const changed = this.slots[slotWord(slot, MODE)] !== mode;
      const version = this.prepareIdentityVersion(slot, changed);
      if (!changed) return;
      this.dirty(slot);
      this.slots[slotWord(slot, MODE)] = mode;
      this.setTime(slot, CTIME, ctime);
      this.changed(slot);
      this.commitIdentityVersion(slot, version);
    } finally {
      this.unlock(slotWord(slot, FILE_LOCK));
    }
  }
  read(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): number {
    const slot = this.slot(handle);
    this.lock(slotWord(slot, FILE_LOCK), revoked, owner);
    try {
      this.checkFile(slot, handle);
      this.checkAccess(slot, 4);
      if (!(this.slots[slotWord(slot, REVISION_STATE)]! & RESIDENT))
        throw new MissingDataError("shared filesystem file has not been loaded");
      return this.fileData.read(slot, chunks, offset);
    } finally {
      this.unlock(slotWord(slot, FILE_LOCK), owner);
    }
  }
  /* Direct client paths. A live file's size, timestamp and page entries below its size change only
   * under its file lock; capacity and the page entries above it change only under the global lock.
   * Each direct path holds the lock covering every field it touches, so it uses plain Int32 reads
   * and writes (aligned, never torn) ordered by the lock's acquiring and releasing atomics. Lock
   * words, the epoch and revocation stay atomic. */
  /** Client read of an open file from its cached slot: one file lock, one revocation check after
   * locking, then a coherent copy straight into the guest iovecs. Every size change holds the
   * same lock, so the copy is the file's content at one instant. */
  current<T>(
    nonblocking: boolean,
    revoked: (() => boolean) | undefined,
    owner: number,
    read: () => T,
  ): T {
    if (!this.publication) return read();
    if ((this.serviceMutation && owner === SERVICE_OWNER) || this.currentOwner === owner) {
      this.publication?.assertLive();
      this.publication?.assertAccess();
      return read();
    }
    this.globalLock(revoked, owner, nonblocking);
    try {
      this.publication?.assertCurrent();
      return read();
    } finally {
      this.globalUnlock(owner);
    }
  }

  directRead(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    revoked: () => boolean,
    owner: number,
    nonblocking = false,
  ): number {
    return this.current(nonblocking, revoked, owner, () =>
      this.directReadLocked(slot, handle, chunks, offset, revoked, owner, nonblocking),
    );
  }
  private directReadLocked(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    revoked: () => boolean,
    owner: number,
    nonblocking = false,
  ): number {
    const slots = this.slots,
      base = slot * SLOT_WORDS,
      lock = base + FILE_LOCK;
    this.section?.enter();
    try {
      if (Atomics.compareExchange(slots, lock, 0, owner) !== 0) {
        if (nonblocking) throw new FilesystemError(6);
        this.contend(slots, lock, revoked, owner);
      }
    } catch (error) {
      this.section?.exit();
      throw error;
    }
    try {
      if (revoked()) throw new FilesystemError(11);
      if (slots[base + HANDLE] !== handle + 1) throw new FilesystemError(8);
      this.checkAccess(slot, 4);
      if (!(slots[base + REVISION_STATE]! & RESIDENT))
        throw new MissingDataError("shared filesystem file has not been loaded");
      return this.fileData.directRead(slot, chunks, offset);
    } finally {
      Atomics.compareExchange(slots, lock, owner, 0);
      this.section?.exit();
    }
  }
  private readyGlobal(revoked: () => boolean, owner: number): boolean {
    try {
      this.globalLock(revoked, owner, true);
      return true;
    } catch (error) {
      if (error instanceof FilesystemError && error.errno === 6) return false;
      throw error;
    }
  }
  /** Probe without spinning or changing file data. True means ready, false means lock contention,
   * and undefined requests hydration. The same locks gate a successful retry. */
  directReadiness(
    slot: number,
    handle: FileHandle,
    writing: boolean,
    revoked: () => boolean,
    owner: number,
  ): boolean | undefined {
    this.section?.enter();
    const lock = slot * SLOT_WORDS + FILE_LOCK;
    let global = false,
      file = false;
    try {
      if (revoked()) throw new FilesystemError(11);
      if (writing || this.publication) {
        global = this.readyGlobal(revoked, owner);
        if (!global) return false;
      }
      file = Atomics.compareExchange(this.slots, lock, 0, owner) === 0;
      if (!file) return false;
      if (this.slots[slot * SLOT_WORDS + HANDLE] !== handle + 1) throw new FilesystemError(8);
      return this.slots[slot * SLOT_WORDS + REVISION_STATE]! & RESIDENT ? true : undefined;
    } finally {
      if (file) Atomics.compareExchange(this.slots, lock, owner, 0);
      if (global) this.globalUnlock(owner);
      this.section?.exit();
    }
  }
  /** Client in-capacity write at offset, or append at EOF, under one global mutation (odd epoch)
   * and one file lock, with one revocation check once both are held. Returns the end offset, or
   * the negated size the service must grow to after both locks exit. Sources must be fixed-length
   * views; callers reject negative offsets. */
  private direct(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    append: boolean,
    offset: number,
    total: number,
    epoch: Int32Array,
    revoked: () => boolean,
    owner: number,
    nonblocking = false,
    admission?: PublicationAdmission,
  ): number {
    const slots = this.slots,
      base = slot * SLOT_WORDS,
      lock = base + FILE_LOCK;
    this.globalLock(revoked, owner, nonblocking, "data", "file");
    Atomics.add(epoch, 0, 1);
    try {
      if (Atomics.compareExchange(slots, lock, 0, owner) !== 0) {
        if (nonblocking) throw new FilesystemError(6);
        this.contend(slots, lock, revoked, owner);
      }
      try {
        if (revoked()) throw new FilesystemError(11);
        if (slots[base + HANDLE] !== handle + 1) throw new FilesystemError(8);
        this.checkAccess(slot, 2);
        return this.fileData.directWrite(slot, handle, chunks, append, offset, total, admission);
      } finally {
        Atomics.compareExchange(slots, lock, owner, 0);
      }
    } finally {
      Atomics.add(epoch, 0, 1);
      this.globalUnlock(owner);
    }
  }
  private assertDirectPublication(admission: PublicationAdmission | undefined): void {
    this.publication?.assertCurrent();
    if (this.publication && !admission)
      throw new FilesystemError(28, "publication admission required");
  }
  directWrite(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    total: number,
    epoch: Int32Array,
    revoked: () => boolean,
    owner: number,
    nonblocking = false,
    admission?: PublicationAdmission,
  ): number | undefined {
    return this.direct(
      slot,
      handle,
      chunks,
      false,
      offset,
      total,
      epoch,
      revoked,
      owner,
      nonblocking,
      admission,
    ) < 0
      ? undefined
      : total;
  }
  directAppend(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    total: number,
    epoch: Int32Array,
    revoked: () => boolean,
    owner: number,
    nonblocking = false,
    admission?: PublicationAdmission,
  ): { written: number; offset: number } | number {
    const end = this.direct(
      slot,
      handle,
      chunks,
      true,
      0,
      total,
      epoch,
      revoked,
      owner,
      nonblocking,
      admission,
    );
    return end < 0 ? -end : { written: total, offset: end };
  }
  /** Client commit of a write the owner has staged, for target pages in a segment this agent
   * lacks. It runs under the same nonblocking locks, odd epoch and data section as a direct
   * write and touches only attached metadata: the commit point hands the stage to the owner by
   * exchanging its state from Complete to Committed, then clears the file's resident bit. That
   * bit already sends every direct read, write and readiness probe to the owner, and the owner
   * copies the staged bytes into the file's existing pages before it serves anything. So the
   * write is visible from the call that returns its count, needs no free page, and does not
   * depend on what the file held when it was staged.
   *
   * Returns the end offset, or undefined when nothing was committed and the stage has to be
   * prepared again: the owner withdrew it, the file is not resident (another agent's commit is
   * waiting for the owner, or the file is not loaded), the end no longer fits the capacity, or
   * a target page became reader-pinned. Lock contention throws errno 6 and keeps the stage. */
  commitStagedWrite(
    slot: number,
    handle: FileHandle,
    cells: Int32Array,
    bytes: Uint8Array,
    append: boolean,
    offset: number,
    epoch: Int32Array,
    revoked: () => boolean,
    owner: number,
    admission?: PublicationAdmission,
  ): number | undefined {
    const slots = this.slots,
      base = slot * SLOT_WORDS,
      lock = base + FILE_LOCK;
    this.globalLock(revoked, owner, true, "data", "file");
    Atomics.add(epoch, 0, 1);
    try {
      if (Atomics.compareExchange(slots, lock, 0, owner) !== 0) throw new FilesystemError(6);
      try {
        if (revoked()) throw new FilesystemError(11);
        if (slots[base + HANDLE] !== handle + 1) throw new FilesystemError(8);
        this.checkAccess(slot, 2);
        return this.fileData.commitStagedWrite(slot, cells, bytes, append, offset, admission);
      } finally {
        Atomics.compareExchange(slots, lock, owner, 0);
      }
    } finally {
      Atomics.add(epoch, 0, 1);
      this.globalUnlock(owner);
    }
  }
  /** Owner only. Records a write for a client that cannot reach the target pages itself, and
   * leaves the file so that client can commit without the owner: capacity covers the end and,
   * with page retention on, no target page is reader-pinned. The file's bytes, size, timestamp
   * and revision do not change, and the staged bytes take no filesystem page: they stay in this
   * private record until that client commits and the owner applies them. */
  stageWrite(
    handle: FileHandle,
    offset: number,
    append: boolean,
    bytes: Uint8Array,
    cells: Int32Array,
  ): StagedWrite {
    if (this.lockOwner !== SERVICE_OWNER)
      throw new FilesystemError(58, "only the filesystem owner stages writes");
    if (!Number.isSafeInteger(offset) || offset < 0 || !bytes.length) throw new FilesystemError(28);
    this.globalLock();
    try {
      const slot = this.slot(handle);
      this.checkFile(slot, handle);
      this.checkAccess(slot, 2);
      const at = append ? this.slots[slotWord(slot, FILE_SIZE)]! : offset;
      const end = at + bytes.length;
      this.growLocked(handle, end);
      this.prepareVersionWrite(handle, at, bytes.length, end).commit();
      const stage: StagedWrite = { slot, handle, cells, bytes };
      this.fileData.enqueueStage(stage);
      return stage;
    } finally {
      this.globalUnlock();
    }
  }
  /** Owner only. Ends one staged write, exactly once: applies it when its client committed it,
   * and otherwise withdraws it so that no later commit can succeed. The record remembers that it
   * settled, so a repeated or late call does nothing: it cannot replay bytes over newer content,
   * lift the gate of a newer stage on the same file, or read a request block that was reused. */
  settleStagedWrite(stage: StagedWrite): void {
    if (!stage.bytes) return;
    const lock = slotWord(stage.slot, FILE_LOCK);
    // Taking the file lock applies every committed stage of this file, this one included.
    this.lock(lock, undefined, this.lockOwner, "release");
    try {
      if (!stage.bytes) return;
      this.fileData.settleStagedWrite(stage);
    } finally {
      this.unlock(lock);
    }
  }
  /** For owner paths that read or reshape a file's pages without taking its file lock. Taking
   * the lock is what applies the file's committed stages. */
  private settleUnderLock(slot: number): void {
    if (!this.fileData.hasStages) return;
    this.lock(slotWord(slot, FILE_LOCK), undefined, this.lockOwner, "release");
    this.unlock(slotWord(slot, FILE_LOCK));
  }
  /** Caller owns the global mutation lock. Undefined asks for service growth after unlock. */
  tryWrite(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    total: number,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): number | undefined {
    const slot = this.slot(handle);
    if (Atomics.load(this.slots, slotWord(slot, 0)) !== 1) throw new FilesystemError(31);
    if (!total) return 0;
    this.lock(slotWord(slot, FILE_LOCK), revoked, owner);
    try {
      if (revoked?.()) throw new FilesystemError(11);
      this.checkFile(slot, handle);
      this.checkAccess(slot, 2);
      return this.fileData.tryWrite(slot, chunks, offset, total);
    } finally {
      this.unlock(slotWord(slot, FILE_LOCK), owner);
    }
  }
  write(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): number {
    chunks = fixedWriteSources(chunks);
    const total = chunks.reduce((size, chunk) => size + chunk.length, 0);
    const written = this.tryWrite(handle, chunks, offset, total, revoked, owner);
    if (written === undefined) throw new RangeError("file needs growth");
    return written;
  }
  /** Caller owns the global mutation lock. A number asks for service growth after unlock. */
  tryAppend(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    total: number,
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): { written: number; offset: number } | number {
    const slot = this.slot(handle);
    if (Atomics.load(this.slots, slotWord(slot, 0)) !== 1) throw new FilesystemError(31);
    this.lock(slotWord(slot, FILE_LOCK), revoked, owner);
    try {
      this.checkFile(slot, handle);
      this.checkAccess(slot, 2);
      return this.fileData.tryAppend(slot, chunks, total);
    } finally {
      this.unlock(slotWord(slot, FILE_LOCK), owner);
    }
  }
  append(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    revoked?: () => boolean,
    owner = this.lockOwner,
  ): { written: number; offset: number } {
    chunks = fixedWriteSources(chunks);
    const total = chunks.reduce((size, chunk) => size + chunk.length, 0);
    const result = this.tryAppend(handle, chunks, total, revoked, owner);
    if (typeof result === "number") throw new RangeError("file needs growth");
    return result;
  }
  growLocked(handle: FileHandle, size: number): void {
    const slot = this.slot(handle);
    // A client waiting on a file whose staged write is committed asks for growth to become
    // ready, so that write is applied here.
    this.settleUnderLock(slot);
    this.backing.grow(slot, size);
  }
  grow(handle: FileHandle, size: number): void {
    this.globalLock();
    try {
      this.growLocked(handle, size);
    } finally {
      this.globalUnlock();
    }
  }
  resize(
    handle: FileHandle,
    size: number,
    truncate: boolean,
    revoked?: () => boolean,
    owner = this.lockOwner,
    admission?: PublicationAdmission,
  ): number {
    const slot = this.slot(handle);
    this.lock(slotWord(slot, FILE_LOCK), revoked, owner);
    try {
      this.checkFile(slot, handle);
      this.checkAccess(slot, 2);
      return this.fileData.resize(slot, handle, size, truncate, owner, admission);
    } finally {
      this.unlock(slotWord(slot, FILE_LOCK), owner);
    }
  }
  /** Service-only: caller holds the global allocator/mutation lock. */
  reclaimLocked(handle: FileHandle): void {
    const slot = this.slot(handle);
    this.lock(slotWord(slot, FILE_LOCK));
    try {
      this.backing.reclaim(slot);
    } finally {
      this.unlock(slotWord(slot, FILE_LOCK));
    }
  }
  /** Null leaves a time alone; ctime is the caller's single clock reading for this change. */
  setTimes(
    handle: FileHandle,
    atime: FileTime | null,
    mtime: FileTime | null,
    ctime: FileTime,
    revoked?: () => boolean,
    owner = this.lockOwner,
    admission?: PublicationAdmission,
  ): number {
    const slot = this.slot(handle);
    this.lock(slotWord(slot, FILE_LOCK), revoked, owner);
    try {
      if (this.slots[slotWord(slot, HANDLE)] !== handle + 1) throw new FilesystemError(8);
      // The owner may set times on a read-only file, as on Linux; see MemFS.setTimes.
      this.checkDirty(slot, this.slots[slotWord(slot, FILE_SIZE)]!);
      const next = {
        atime: atime ?? this.time(slot, ATIME),
        mtime: mtime ?? this.time(slot, MTIME),
        ctime,
      };
      // Setting the times a file already has is no new version, though ctime still moves.
      const identity = this.prepareIdentityVersion(
        slot,
        next.atime !== this.time(slot, ATIME) || next.mtime !== this.time(slot, MTIME),
      );
      const publication = admission
        ? this.fileData.prepareTimes(slot, handle, atime, mtime, identity, admission)
        : undefined;
      this.dirty(slot);
      storeSlotTimes(this.times, slot, next);
      this.changed(slot);
      this.commitIdentityVersion(slot, identity);
      if (publication) this.publication!.commit(publication);
      return 0;
    } finally {
      this.unlock(slotWord(slot, FILE_LOCK), owner);
    }
  }
  retain(handle: FileHandle): void {
    this.section?.enter();
    try {
      const slot = this.slot(handle);
      this.lock(slotWord(slot, FILE_LOCK));
      try {
        if (this.slots[slotWord(slot, HANDLE)] !== handle + 1) throw new FilesystemError(8);
        Atomics.add(this.slots, slotWord(slot, REFS), 1);
      } finally {
        this.unlock(slotWord(slot, FILE_LOCK));
      }
    } finally {
      this.section?.exit();
    }
  }
  release(handle: FileHandle): void {
    this.section?.enter();
    try {
      const slot = this.slot(handle);
      let free = false;
      this.lock(slotWord(slot, FILE_LOCK), undefined, this.lockOwner, "release");
      try {
        if (this.slots[slotWord(slot, HANDLE)] !== handle + 1) throw new FilesystemError(8);
        const refs = Atomics.sub(this.slots, slotWord(slot, REFS), 1) - 1;
        free = refs === 0 && this.slots[slotWord(slot, UNLINKED)] !== 0;
      } finally {
        this.unlock(slotWord(slot, FILE_LOCK));
      }
      if (free) this.free(handle, "release");
    } finally {
      this.section?.exit();
    }
  }
  /** Moves on every unlink() of this table, the only place a slot becomes unlinked. It lives in
   * the table's header, so every state attached to the same backing reads one count.
   * Capability trimming compares it to skip rescans while nothing was unlinked. */
  unlinkGeneration(): number {
    return Atomics.load(this.cells, UNLINK_GENERATION);
  }
  posixLockCount(): number {
    return atomicsLoad(this.cells, POSIX_LOCK_COUNT);
  }
  /** A table that replaces another starts past its count, so the generation never repeats. */
  continueUnlinks(previous: SharedFilesystemState): void {
    const floor = previous.unlinkGeneration() + 1;
    for (;;) {
      const current = Atomics.load(this.cells, UNLINK_GENERATION);
      if (current >= floor) return;
      if (Atomics.compareExchange(this.cells, UNLINK_GENERATION, current, floor) === current)
        return;
    }
  }
  unlink(handle: FileHandle): void {
    Atomics.add(this.cells, UNLINK_GENERATION, 1);
    this.section?.enter();
    try {
      const slot = this.findSlot(handle);
      if (!slot) return;
      // Namespace mutation owns the global lock. A revocation callback may mark a pinned
      // file while its writer still holds the file lock, so only actual reclamation takes it.
      Atomics.store(this.slots, slotWord(slot, UNLINKED), 1);
      if (Atomics.load(this.slots, slotWord(slot, REFS)) === 0) this.free(handle);
    } finally {
      this.section?.exit();
    }
  }
  /** Service namespace mutation owns the global lock, as for unlink. Relinking does not
   * change the persisted payload or its revision; it cancels last-close reclamation. */
  relink(handle: FileHandle): void {
    this.section?.enter();
    try {
      const slot = this.findSlot(handle);
      if (slot) Atomics.store(this.slots, slotWord(slot, UNLINKED), 0);
    } finally {
      this.section?.exit();
    }
  }
  /** Both global and file locks are held. Keep the lock and generation until after publication. */
  private freeLocked(slot: number): void {
    if (this.slots[slotWord(slot, UNLINKED)])
      this.publication?.forgetContent(this.slots[slotWord(slot, INO)]!);
    this.backing.freePagesLocked(slot);
    const dirtySize = this.slots[slotWord(slot, DIRTY_SIZE)]!;
    const dirtyMark = this.slots[slotWord(slot, DIRTY_MARK)]!;
    this.dirtyAdmission.pin(-1, this.backing.residentBytes());
    this.slots[slotWord(slot, DIRTY_SIZE)] = 0;
    this.slots[slotWord(slot, DIRTY_MARK)] = 0;
    if (dirtySize || dirtyMark) {
      this.dirtyAdmission.releaseSlot(dirtySize * 2, dirtyMark ? DIRTY_NODE_UNITS : 0);
      Atomics.add(this.cells, CHANGE_SEQUENCE, 1);
    }
    clearRegisteredSlot(this.cells, this.slots, slot);
  }
  private free(handle: FileHandle, access: "data" | "release" = "data"): void {
    this.globalLock(undefined, this.lockOwner, false, access);
    try {
      const slot = this.findSlot(handle);
      if (!slot) return;
      this.lock(slotWord(slot, FILE_LOCK), undefined, this.lockOwner, access);
      try {
        if (
          this.slots[slotWord(slot, HANDLE)] !== handle + 1 ||
          !this.slots[slotWord(slot, UNLINKED)] ||
          this.slots[slotWord(slot, REFS)]
        )
          return;
        this.freeLocked(slot);
      } finally {
        this.unlock(slotWord(slot, FILE_LOCK));
      }
    } finally {
      this.globalUnlock();
    }
  }
  ownerActive(owner: number): boolean {
    if (Atomics.load(this.cells, GLOBAL_LOCK) === owner) return true;
    for (let slot = 1; slot < MAX_FILES; slot++)
      if (Atomics.load(this.slots, slotWord(slot, FILE_LOCK)) === owner) return true;
    return false;
  }
  revokeOwner(owner: number, epoch?: Int32Array): void {
    if (!owner || owner === SERVICE_OWNER) return;
    this.publication?.revokeOwner(owner);
    // Keep the global lock held while repairing its epoch: another writer must not enter
    // between releasing the dead owner and publishing the matching even epoch.
    const ownsGlobal =
      Atomics.compareExchange(this.cells, GLOBAL_LOCK, owner, SERVICE_OWNER) === owner;
    for (let slot = 1; slot < MAX_FILES; slot++)
      Atomics.compareExchange(this.slots, slotWord(slot, FILE_LOCK), owner, 0);
    if (ownsGlobal) {
      if (epoch && Atomics.load(epoch, 0) & 1) Atomics.add(epoch, 0, 1);
      Atomics.compareExchange(this.cells, GLOBAL_LOCK, SERVICE_OWNER, 0);
    }
  }
  resources(): {
    bytes: number;
    poolBytes: number;
    metadataBytes: number;
    usedBytes: number;
    freeBytes: number;
    maxBytes: number;
    files: number;
  } {
    const files = Atomics.load(this.cells, REGISTERED_SLOTS);
    return this.backing.resources(files);
  }
}

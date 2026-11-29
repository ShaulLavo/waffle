import type { FileHandle, FileStat, FileTime } from "../../core/index.js";
import { fileTimeMs, fileTimeNow, msFileTime } from "../../core/filesystem.js";
import { typedArraySet } from "../../proc/intrinsics/host.js";
import { FilesystemError, State } from "../protocol.js";
import { DATA_PAGE_BYTES, SLOT_WORDS } from "../storage/storage-geometry.js";
import { truncateBoundaryEnd } from "./shared-version-pages.js";
import type { FileIdentity, IdentityAllocator } from "../storage/file-identity.js";
import type {
  PreparedPublication,
  PublicationAdmission,
  PublicationDomain,
  PublicationEffect,
  PublicationFile,
} from "../publication.js";
import type { SharedFilesystemPages } from "./pages.js";
import {
  CAPACITY,
  FILE_SIZE,
  HANDLE,
  MODE,
  RESIDENT,
  REVISION_STATE,
  SERVICE_OWNER,
  slotWord,
} from "./layout.js";

export class MissingDataError extends Error {}

/** The owner's private record of one write staged for a client that lacks the target segment.
 * `cells` is that stage request's own header: word 0 is its state and word 1 the position the
 * client committed at. `bytes` is the owner's private copy, dropped once the stage settles. */
export interface StagedWrite {
  readonly slot: number;
  readonly handle: FileHandle;
  readonly cells: Int32Array;
  bytes: Uint8Array | undefined;
}
const STAGE_STATE = 0;
const STAGE_POSITION = 1;

/** Fix only growable shared sources; ordinary/fixed WASM sources keep their original iovec.
 * A source can grow while waiting for a lock or copying another iovec. Capacity checks,
 * byte counts and the copy must all use the same bounds, including a nonzero byteOffset.
 */
export function fixedWriteSources(chunks: readonly Uint8Array[]): readonly Uint8Array[] {
  let fixed: Uint8Array[] | undefined;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const buffer = chunk.buffer;
    if (buffer instanceof SharedArrayBuffer && "growable" in buffer && buffer.growable) {
      fixed ??= chunks.slice();
      fixed[i] = new Uint8Array(buffer, chunk.byteOffset, chunk.byteLength);
    }
  }
  return fixed ?? chunks;
}

export interface PlannedIdentityRevision {
  readonly identity: FileIdentity;
  readonly allocation: IdentityAllocator;
}

// The intrinsic copy, so a guest iovec subclass's set() cannot reenter under a file lock. WASI
// iovecs are plain views; a subclass's overridden length/buffer/byteOffset getters still run there.
const copyBytes = Uint8Array.prototype.set;

interface FileDataEffects {
  assertDirectPublication(admission: PublicationAdmission | undefined): void;
  checkDirty(slot: number, size: number): void;
  dirty(slot: number, size: number): void;
  prepareIdentityVersion(slot: number, changed: boolean): PlannedIdentityRevision | undefined;
  commitIdentityVersion(slot: number, identity: PlannedIdentityRevision | undefined): void;
  publicationFile(slot: number, identity: PlannedIdentityRevision | undefined): PublicationFile;
  mtime(slot: number): FileTime;
  setModified(slot: number, time: FileTime): void;
  changed(slot: number): void;
  wakeChange(): void;
}

/** Owns byte I/O and the owner's pending stage queue. Operations run under the caller's fence. */
export class SharedFilesystemFileData {
  /** Scratch for one direct read's resolved source pages. */
  private readonly readViews: Uint8Array[] = [];
  private readViewsBusy = false;
  private readonly staged = new Map<number, StagedWrite[]>();

  constructor(
    private readonly slots: Int32Array,
    private readonly backing: SharedFilesystemPages,
    private readonly publication: PublicationDomain | undefined,
    private readonly effects: FileDataEffects,
  ) {}

  initializeRegisteredFile(slot: number, stat: FileStat, data?: Uint8Array): void {
    this.backing.allocate(
      slot,
      Math.ceil(Math.max(data?.length ?? 0, stat.size) / DATA_PAGE_BYTES),
    );
    if (data?.length) this.copyInto(slot, data, 0);
  }
  hydrate(slot: number, data: Uint8Array): void {
    if (this.slots[slotWord(slot, REVISION_STATE)]! & RESIDENT) return;
    if (data.length !== this.slots[slotWord(slot, FILE_SIZE)])
      throw new RangeError("persisted file size does not match shared metadata");
    this.backing.allocate(slot, Math.ceil(data.length / DATA_PAGE_BYTES));
    this.copyInto(slot, data, 0);
    this.slots[slotWord(slot, REVISION_STATE)]! |= RESIDENT;
  }
  private copyInto(slot: number, source: Uint8Array, offset: number): void {
    let at = offset;
    for (let sourceAt = 0; sourceAt < source.length;) {
      const logical = Math.floor(at / DATA_PAGE_BYTES);
      const physical = this.backing.loadPhysical(slot, logical);
      const inPage = at % DATA_PAGE_BYTES;
      const count = Math.min(source.length - sourceAt, DATA_PAGE_BYTES - inPage);
      this.backing.pageView(physical).set(source.subarray(sourceAt, sourceAt + count), inPage);
      at += count;
      sourceAt += count;
    }
  }

  read(slot: number, chunks: readonly Uint8Array[], offset: number): number {
    const size = Atomics.load(this.slots, slotWord(slot, FILE_SIZE));
    let total = 0;
    for (const chunk of chunks) {
      let at = 0;
      while (at < chunk.length && offset + total < size) {
        const position = offset + total;
        const physical = this.backing.loadPhysical(slot, Math.floor(position / DATA_PAGE_BYTES));
        const inPage = position % DATA_PAGE_BYTES;
        const count = Math.min(chunk.length - at, size - position, DATA_PAGE_BYTES - inPage);
        chunk.set(this.backing.pageView(physical).subarray(inPage, inPage + count), at);
        at += count;
        total += count;
      }
      if (at < chunk.length) break;
    }
    return total;
  }
  directRead(slot: number, chunks: readonly Uint8Array[], offset: number): number {
    const base = slot * SLOT_WORDS;
    let requested = 0;
    for (let i = 0; i < chunks.length; i++) requested += chunks[i]!.length;
    // Resolve every source page before the first destination byte changes: a range can start
    // in a segment this agent holds and end in one it lacks. Bytes at or past the end of the
    // file need no backing, so an empty read and a read at EOF never ask for a segment.
    const size = Math.min(this.slots[base + FILE_SIZE]!, offset + requested);
    if (size <= offset) return 0;
    const first = Math.floor(offset / DATA_PAGE_BYTES);
    const scratch = !this.readViewsBusy;
    const views = scratch ? this.readViews : [];
    this.backing.sourcePages(slot, first, Math.ceil(size / DATA_PAGE_BYTES), views);
    if (scratch) this.readViewsBusy = true;
    try {
      return this.copyPages(views, first, chunks, offset, size);
    } finally {
      if (scratch) this.readViewsBusy = false;
    }
  }
  /** Copies file bytes [offset, size) from resolved page views into the iovecs. */
  private copyPages(
    views: readonly Uint8Array[],
    first: number,
    chunks: readonly Uint8Array[],
    offset: number,
    size: number,
  ): number {
    let position = offset;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!,
        length = chunk.length;
      let at = 0;
      while (at < length && position < size) {
        const inPage = position % DATA_PAGE_BYTES;
        const count = Math.min(length - at, size - position, DATA_PAGE_BYTES - inPage);
        const page = views[(position - inPage) / DATA_PAGE_BYTES - first]!;
        copyBytes.call(
          chunk,
          count === DATA_PAGE_BYTES ? page : page.subarray(inPage, inPage + count),
          at,
        );
        at += count;
        position += count;
      }
      if (at < length) break;
    }
    return position - offset;
  }
  private copyChunks(slot: number, chunks: readonly Uint8Array[], offset: number): void {
    let position = offset;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!,
        length = chunk.length;
      for (let at = 0; at < length;) {
        const inPage = position % DATA_PAGE_BYTES;
        const count = Math.min(length - at, DATA_PAGE_BYTES - inPage);
        const page = this.backing.mappedPage(slot, (position - inPage) / DATA_PAGE_BYTES);
        // A fixed-length source view never changes length; build sub-views without species lookup.
        page.set(
          count === length ? chunk : new Uint8Array(chunk.buffer, chunk.byteOffset + at, count),
          inPage,
        );
        at += count;
        position += count;
      }
    }
  }

  directWrite(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    append: boolean,
    offset: number,
    total: number,
    admission?: PublicationAdmission,
  ): number {
    const slots = this.slots,
      base = slot * SLOT_WORDS;
    const size = slots[base + FILE_SIZE]!;
    const at = append ? size : offset;
    this.effects.assertDirectPublication(admission);
    if (!total) {
      this.commitEmptyDirectWrite(handle, append, offset, at, admission);
      return at;
    }
    const end = at + total;
    if (
      !(slots[base + REVISION_STATE]! & RESIDENT) ||
      end > slots[base + CAPACITY]! * DATA_PAGE_BYTES
    )
      return -Math.max(1, end);
    // Resolve every target page, and every page a reader-pinned target would be copied to,
    // before dirty admission, identity or publication preparation and the first byte. A
    // miss then means nothing happened, and the caller takes the write to the owner.
    const first = Math.floor(at / DATA_PAGE_BYTES),
      last = Math.ceil(end / DATA_PAGE_BYTES);
    this.backing.requireBacking(slot, first, last);
    this.backing.requireCopyBacking(slot, first, last);
    this.effects.checkDirty(slot, Math.max(size, end));
    const mtime = Date.now();
    const identity = this.effects.prepareIdentityVersion(slot, true);
    const prepared = this.prepareDirectPublication(
      slot,
      chunks,
      append,
      at,
      end,
      size,
      mtime,
      identity,
      admission,
    );
    this.backing.prepareVersionPages(slot, at, end, Math.max(size, end));
    this.effects.dirty(slot, Math.max(size, end));
    this.commitDirectBytes(
      slot,
      prepared ? [prepared.bytes] : chunks,
      at,
      end,
      size,
      mtime,
      prepared?.publication,
      identity,
    );
    return end;
  }
  private commitEmptyDirectWrite(
    handle: FileHandle,
    append: boolean,
    offset: number,
    at: number,
    admission?: PublicationAdmission,
  ): void {
    if (!this.publication || !admission) return;
    this.publication.verifyAdmission(
      admission,
      append ? { kind: "append", handle } : { kind: "write", handle, offset },
      new Uint8Array(),
    );
    this.publication.commit(
      this.publication.prepare(
        admission,
        append ? { kind: "append", written: 0, offset: at } : { kind: "number", value: 0 },
        [],
      ),
    );
  }
  private commitDirectBytes(
    slot: number,
    chunks: readonly Uint8Array[],
    at: number,
    end: number,
    size: number,
    mtime: number,
    publication?: PreparedPublication,
    identity?: PlannedIdentityRevision,
  ): void {
    const base = slot * SLOT_WORDS;
    try {
      this.copyChunks(slot, chunks, at);
      if (end > size) this.slots[base + FILE_SIZE] = end;
      this.effects.setModified(slot, msFileTime(mtime));
      this.effects.changed(slot);
      this.effects.commitIdentityVersion(slot, identity);
      if (publication) this.publication!.commit(publication);
    } catch (error) {
      // Once a byte may have changed, failure is unknown, never a no-effect retry.
      this.publication?.stop();
      throw error;
    }
  }
  private prepareDirectPublication(
    slot: number,
    chunks: readonly Uint8Array[],
    append: boolean,
    at: number,
    end: number,
    oldSize: number,
    mtime: number,
    identity: PlannedIdentityRevision | undefined,
    admission?: PublicationAdmission,
  ): { publication: PreparedPublication; bytes: Uint8Array } | undefined {
    const domain = this.publication;
    if (!domain) return;
    if (!admission) throw new FilesystemError(28, "publication admission required");
    if (end - at > domain.limits.inputBytes)
      throw new FilesystemError(6, "publication input bound exceeded");
    const bytes = new Uint8Array(end - at);
    let offset = 0;
    for (const chunk of chunks) {
      typedArraySet(bytes, chunk, offset);
      offset += chunk.length;
    }
    domain.verifyAdmission(
      admission,
      append
        ? { kind: "append", handle: this.slots[slot * SLOT_WORDS + HANDLE]! - 1 }
        : { kind: "write", handle: this.slots[slot * SLOT_WORDS + HANDLE]! - 1, offset: at },
      bytes,
    );
    const file = this.effects.publicationFile(slot, identity);
    const publication = domain.prepare(
      admission,
      append
        ? { kind: "append", written: bytes.length, offset: end }
        : { kind: "number", value: bytes.length },
      [
        {
          kind: "bytes",
          file,
          offset: at,
          bytes,
          size: Math.max(oldSize, end),
          version: domain.nextContentVersion(file.ino),
        },
        { kind: "metadata", file, mode: this.slots[slot * SLOT_WORDS + MODE]!, mtime },
      ],
    );
    return { publication, bytes };
  }

  commitStagedWrite(
    slot: number,
    cells: Int32Array,
    bytes: Uint8Array,
    append: boolean,
    offset: number,
    admission?: PublicationAdmission,
  ): number | undefined {
    const slots = this.slots,
      base = slot * SLOT_WORDS;
    this.effects.assertDirectPublication(admission);
    if (Atomics.load(cells, STAGE_STATE) !== State.Complete) return undefined;
    const size = slots[base + FILE_SIZE]!;
    const at = append ? size : offset;
    const end = at + bytes.length;
    if (
      !(slots[base + REVISION_STATE]! & RESIDENT) ||
      end > slots[base + CAPACITY]! * DATA_PAGE_BYTES
    )
      return undefined;
    const first = Math.floor(at / DATA_PAGE_BYTES),
      last = Math.ceil(end / DATA_PAGE_BYTES);
    // The owner applies in place, so a pinned page has to be relocated by a new stage.
    if (this.backing.hasPinnedPage(slot, first, last)) return undefined;
    this.effects.checkDirty(slot, Math.max(size, end));
    const mtime = Date.now();
    const identity = this.effects.prepareIdentityVersion(slot, true);
    const prepared = this.prepareDirectPublication(
      slot,
      [bytes],
      append,
      at,
      end,
      size,
      mtime,
      identity,
      admission,
    );
    this.effects.dirty(slot, Math.max(size, end));
    // Commit point. The owner's withdrawal is the opposing exchange from the same value,
    // so exactly one of them wins and a lost race here has changed no file state.
    Atomics.store(cells, STAGE_POSITION, at);
    if (
      Atomics.compareExchange(cells, STAGE_STATE, State.Complete, State.Committed) !==
      State.Complete
    )
      return undefined;
    this.finishStagedCommit(slot, size, end, mtime, identity, prepared);
    return end;
  }
  private finishStagedCommit(
    slot: number,
    size: number,
    end: number,
    mtime: number,
    identity: PlannedIdentityRevision | undefined,
    prepared: ReturnType<SharedFilesystemFileData["prepareDirectPublication"]>,
  ): void {
    const slots = this.slots,
      base = slot * SLOT_WORDS;
    try {
      // The revision moves before the gate closes. If this agent dies between the two, the
      // owner finds a committed stage on a resident file and finishes the write itself; at
      // every later point the revision has already moved. Applied bytes are never left
      // under an old revision.
      this.effects.changed(slot);
      slots[base + REVISION_STATE] = slots[base + REVISION_STATE]! & ~RESIDENT;
      if (end > size) slots[base + FILE_SIZE] = end;
      this.effects.setModified(slot, msFileTime(mtime));
      this.effects.commitIdentityVersion(slot, identity);
      if (prepared) this.publication!.commit(prepared.publication);
    } catch (error) {
      // The write is committed; a failure after that point is unknown, never a retry.
      this.publication?.stop();
      throw error;
    }
  }

  enqueueStage(stage: StagedWrite): void {
    const stages = this.staged.get(stage.slot);
    if (stages) stages.push(stage);
    else this.staged.set(stage.slot, [stage]);
  }
  get hasStages(): boolean {
    return this.staged.size !== 0;
  }
  hasStage(slot: number): boolean {
    return this.staged.has(slot);
  }
  clearStages(): void {
    this.staged.clear();
  }
  settleStagedWrite(stage: StagedWrite): void {
    this.forgetStaged(stage);
    Atomics.compareExchange(stage.cells, STAGE_STATE, State.Complete, State.Cancelled);
    // No commit can be in flight under this file lock, except from an agent that was reaped
    // while it was still running. Its exchange is then the one that won.
    if (Atomics.load(stage.cells, STAGE_STATE) === State.Committed) this.applyStaged(stage);
    else stage.bytes = undefined;
  }
  private forgetStaged(stage: StagedWrite): void {
    const stages = this.staged.get(stage.slot);
    const index = stages ? stages.indexOf(stage) : -1;
    if (index < 0) return;
    stages!.splice(index, 1);
    if (!stages!.length) this.staged.delete(stage.slot);
  }
  /** Owner only, with this slot's file lock held. Commit needs that lock too, so each stage
   * here is either wholly committed or not committed at all. */
  settleStaged(slot: number): void {
    const stages = this.staged.get(slot);
    if (!stages) return;
    const committed = stages.filter(
      (stage) => Atomics.load(stage.cells, STAGE_STATE) === State.Committed,
    );
    for (const stage of committed) {
      this.forgetStaged(stage);
      this.applyStaged(stage);
    }
  }
  /** Copies a committed stage into the file's own pages and makes the file resident again. The
   * committing client already published the size, timestamp and revision. One that died right
   * after its commit point changed none of them, so the owner finishes that write here. */
  private applyStaged(stage: StagedWrite): void {
    const bytes = stage.bytes;
    stage.bytes = undefined;
    if (!bytes) return;
    const slots = this.slots,
      base = stage.slot * SLOT_WORDS;
    // A handle never names another file, and a freed slot holds no pages to write into.
    if (slots[base + HANDLE] !== stage.handle + 1 || slots[base] !== 1) return;
    const at = Atomics.load(stage.cells, STAGE_POSITION);
    const end = at + bytes.length;
    if (!slots[base + CAPACITY]) return;
    if (at >= 0 && end <= slots[base + CAPACITY]! * DATA_PAGE_BYTES) {
      this.copyInto(stage.slot, bytes, at);
      if (slots[base + FILE_SIZE]! < end) slots[base + FILE_SIZE] = end;
      if (slots[base + REVISION_STATE]! & RESIDENT) this.effects.changed(stage.slot);
    }
    slots[base + REVISION_STATE] = slots[base + REVISION_STATE]! | RESIDENT;
    this.effects.wakeChange();
  }

  tryWrite(
    slot: number,
    chunks: readonly Uint8Array[],
    offset: number,
    total: number,
  ): number | undefined {
    const end = offset + total;
    if (
      !(this.slots[slotWord(slot, REVISION_STATE)]! & RESIDENT) ||
      end > Atomics.load(this.slots, slotWord(slot, CAPACITY)) * DATA_PAGE_BYTES
    )
      return undefined;
    const identity = this.effects.prepareIdentityVersion(slot, true);
    this.backing.prepareVersionPages(
      slot,
      offset,
      end,
      Math.max(this.slots[slotWord(slot, FILE_SIZE)]!, end),
    );
    this.effects.dirty(slot, Math.max(this.slots[slotWord(slot, FILE_SIZE)]!, end));
    let at = offset;
    for (const chunk of chunks) {
      this.copyInto(slot, chunk, at);
      at += chunk.length;
    }
    if (end > Atomics.load(this.slots, slotWord(slot, FILE_SIZE)))
      Atomics.store(this.slots, slotWord(slot, FILE_SIZE), end);
    this.effects.setModified(slot, fileTimeNow());
    this.effects.changed(slot);
    this.effects.commitIdentityVersion(slot, identity);
    return total;
  }
  tryAppend(
    slot: number,
    chunks: readonly Uint8Array[],
    total: number,
  ): { written: number; offset: number } | number {
    const offset = Atomics.load(this.slots, slotWord(slot, FILE_SIZE));
    if (!total) return { written: 0, offset };
    if (
      !(this.slots[slotWord(slot, REVISION_STATE)]! & RESIDENT) ||
      offset + total > Atomics.load(this.slots, slotWord(slot, CAPACITY)) * DATA_PAGE_BYTES
    )
      return offset + total;
    const identity = this.effects.prepareIdentityVersion(slot, true);
    this.backing.prepareVersionPages(slot, offset, offset + total, offset + total);
    this.effects.dirty(slot, offset + total);
    let at = offset;
    for (const chunk of chunks) {
      this.copyInto(slot, chunk, at);
      at += chunk.length;
    }
    Atomics.store(this.slots, slotWord(slot, FILE_SIZE), at);
    this.effects.setModified(slot, fileTimeNow());
    this.effects.changed(slot);
    this.effects.commitIdentityVersion(slot, identity);
    return { written: total, offset: at };
  }
  resize(
    slot: number,
    handle: FileHandle,
    size: number,
    truncate: boolean,
    owner: number,
    admission?: PublicationAdmission,
  ): number {
    const old = Atomics.load(this.slots, slotWord(slot, FILE_SIZE));
    const resident = (this.slots[slotWord(slot, REVISION_STATE)]! & RESIDENT) !== 0;
    const capacity = Atomics.load(this.slots, slotWord(slot, CAPACITY));
    // A file that is not resident but still maps pages can be waiting for the owner to apply
    // a committed staged write. Only the owner may replace it, after that apply.
    if (!resident && (!(truncate && size === 0) || (capacity && owner !== SERVICE_OWNER)))
      throw new MissingDataError("shared filesystem file has not been loaded");
    if (size > capacity * DATA_PAGE_BYTES) throw new RangeError("file needs growth");
    // Truncation zeroes the removed range and copies a reader-pinned boundary page. Resolve
    // both before dirty admission, identity or publication preparation.
    if (resident && truncate && size < old) {
      const first = Math.floor(size / DATA_PAGE_BYTES);
      this.backing.requireBacking(slot, first, Math.ceil(old / DATA_PAGE_BYTES));
      this.backing.requireCopyBacking(
        slot,
        first,
        Math.ceil(truncateBoundaryEnd(size, old) / DATA_PAGE_BYTES),
      );
    }
    const next = truncate ? size : Math.max(old, size);
    const time = truncate ? fileTimeNow() : this.effects.mtime(slot);
    const identity = this.effects.prepareIdentityVersion(
      slot,
      next !== old || time !== this.effects.mtime(slot),
    );
    if (truncate || next !== old) this.effects.checkDirty(slot, next);
    const publication = admission
      ? this.prepareResize(slot, handle, size, truncate, next, time, identity, admission)
      : undefined;
    if (resident && truncate && size < old)
      this.backing.prepareVersionPages(slot, size, truncateBoundaryEnd(size, old), next);
    if (truncate || next !== old) this.effects.dirty(slot, next);
    if (resident && truncate && size < old) this.backing.zeroTruncatedPages(slot, size, old);
    Atomics.store(this.slots, slotWord(slot, FILE_SIZE), next);
    this.slots[slotWord(slot, REVISION_STATE)]! |= RESIDENT;
    if (truncate) this.effects.setModified(slot, time);
    if (truncate || next !== old) this.effects.changed(slot);
    this.effects.commitIdentityVersion(slot, identity);
    if (publication) this.publication!.commit(publication);
    return 0;
  }
  private prepareResize(
    slot: number,
    handle: FileHandle,
    size: number,
    truncate: boolean,
    next: number,
    time: FileTime,
    identity: PlannedIdentityRevision | undefined,
    admission: PublicationAdmission,
  ): PreparedPublication {
    const domain = this.publication!;
    domain.verifyAdmission(admission, { kind: "resize", handle, size, truncate }, new Uint8Array());
    const file = this.effects.publicationFile(slot, identity);
    const changes: PublicationEffect[] = [];
    if (next !== this.slots[slotWord(slot, FILE_SIZE)])
      changes.push({
        kind: "resize",
        file,
        size: next,
        version: domain.nextContentVersion(file.ino),
      });
    this.pushMtimeEffect(changes, slot, file, time);
    return domain.prepare(admission, { kind: "number", value: 0 }, changes);
  }

  prepareTimes(
    slot: number,
    handle: FileHandle,
    atime: FileTime | null,
    mtime: FileTime | null,
    identity: PlannedIdentityRevision | undefined,
    admission: PublicationAdmission,
  ): PreparedPublication {
    const domain = this.publication!;
    domain.verifyAdmission(admission, { kind: "setTimes", handle, atime, mtime }, new Uint8Array());
    const file = this.effects.publicationFile(slot, identity);
    const changes: PublicationEffect[] = [];
    this.pushMtimeEffect(changes, slot, file, mtime);
    return domain.prepare(admission, { kind: "number", value: 0 }, changes);
  }

  /** The workspace sees whole-millisecond mtimes; a change below that, or of atime alone,
   * is not a workspace effect. */
  private pushMtimeEffect(
    changes: PublicationEffect[],
    slot: number,
    file: PublicationFile,
    time: FileTime | null,
  ): void {
    if (time === null) return;
    const mtime = fileTimeMs(time);
    if (mtime !== fileTimeMs(this.effects.mtime(slot)))
      changes.push({ kind: "metadata", file, mode: this.slots[slotWord(slot, MODE)]!, mtime });
  }
}

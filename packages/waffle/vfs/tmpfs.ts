import { RetainedDirCursorTable, bytesToKey, validateEntryName } from "./bytes.js";
import { Errno, VfsErrnoError } from "./errno.js";
import { assertUnsealedDirectory, assertUnsealedForContent } from "./permissions.js";
import {
  TmpfsBudget,
  assertValidRange,
  insertSortedEntry,
  nowNs,
  parentLinkKey,
  readSparsePages,
  removeSortedEntry,
  type CowPage,
} from "./tmpfs-budget.js";
import {
  BLOCK_SIZE,
  MAX_FILE_SIZE,
  type AppliedMutation,
  type CallerContext,
  type ContentRoot,
  type DirectoryCursor,
  type DirectoryEntry,
  type DirectoryPage,
  type EntryVersion,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type LookupResult,
  type NodeKind,
  type ParentLink,
  type PreparedMutation,
  type ReadlinkResult,
  type SharedMemoryBacking,
  type SharedMemoryPromotionRequest,
  type SyncResult,
  type VolumeId,
} from "./types.js";

const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE);
const INODE_OVERHEAD_BYTES = 128;
const ENTRY_OVERHEAD_BYTES = 64;
const DEFAULT_MAX_PARENT_LINKS = 1024;

let nextTmpfsDevId = 0x1000n;

export { TmpfsBudget };

interface TmpDirEntry {
  readonly name: Uint8Array;
  readonly key: string;
  readonly inode: TmpInode;
  readonly entryVersion: bigint;
}

interface CowDirSnapshot {
  readonly entries: readonly DirectoryEntry[];
  refs: number;
  chargedBytes: number;
}

interface TmpInode {
  readonly ino: InodeId;
  readonly kind: NodeKind;
  readonly fileIdentity: string;
  mode: number;
  uid: number;
  gid: number;
  nlink: bigint;
  size: bigint;
  atimeNs: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  contentSeq: bigint;
  metadataSeq: bigint;
  dirRevision: bigint;
  inodeSealed: boolean;
  treeSealed: boolean;
  openRefs: number;
  revisionRefs: number;
  pages: Map<number, CowPage>;
  readonly entries: Map<string, TmpDirEntry>;
  readonly sortedEntries: TmpDirEntry[];
  sharedSnapshot: CowDirSnapshot | undefined;
  dirParent: ParentLink | undefined;
  /** The parent a removed directory had; the inode keeps it until reclaimed. */
  removedFrom?: InodeId;
  readonly parentLinks: Map<string, ParentLink>;
  symlinkTarget: Uint8Array | undefined;
  sharedBacking?: SharedMemoryBacking;
}

interface PinnedRevision {
  readonly inode: InodeId;
  readonly contentVersion: string;
  readonly size: bigint;
  readonly pages: Map<number, CowPage>;
}

export interface TmpfsDriverOptions {
  readonly volumeId?: VolumeId;
  readonly devId?: bigint;
  readonly budget?: TmpfsBudget;
  readonly rootMode?: number;
  readonly uid?: number;
  readonly gid?: number;
  readonly allowSharedMapping?: boolean;
}

/**
 * Memory-only POSIX tmpfs driver (Spec Section 4.3).
 * Uses CoW page references for revisions, maintained byte-sorted directory indices
 * for O(log N) key-based paging, and strict aggregate RAM accounting.
 */
export class TmpfsDriver implements FilesystemDriver {
  readonly kind = "tmpfs" as const;
  readonly volumeId: VolumeId;
  readonly devId: bigint;
  readonly rootInode: InodeId = 1n;
  readonly readOnlyDriver = false;

  private readonly budget: TmpfsBudget;
  private readonly inodes = new Map<InodeId, TmpInode>();
  private readonly revisions = new Map<bigint, PinnedRevision>();
  private readonly dirCursors = new RetainedDirCursorTable();
  private readonly incarnationPrefix: string;
  private nextIno = 2n;
  private mutationSeq = 0n;
  private readonly allowSharedMapping: boolean;
  private nextEntrySeq = 1n;
  private nextRevisionToken = 1n;
  private released = false;

  constructor(options: TmpfsDriverOptions = {}) {
    this.volumeId = options.volumeId ?? `tmpfs-${crypto.randomUUID()}`;
    this.devId = options.devId ?? nextTmpfsDevId++;
    this.budget = options.budget ?? new TmpfsBudget();
    this.allowSharedMapping = Boolean(options.allowSharedMapping);
    this.incarnationPrefix = crypto.randomUUID().slice(0, 8);

    const now = nowNs();
    this.budget.reserve(INODE_OVERHEAD_BYTES);
    const root: TmpInode = {
      ino: 1n,
      kind: "directory",
      fileIdentity: `${this.volumeId}:1`,
      mode: (options.rootMode ?? 0o755) & 0o7777,
      uid: options.uid ?? 0,
      gid: options.gid ?? 0,
      nlink: 2n,
      size: 0n,
      atimeNs: now,
      mtimeNs: now,
      ctimeNs: now,
      contentSeq: 1n,
      metadataSeq: 1n,
      dirRevision: 1n,
      inodeSealed: false,
      treeSealed: false,
      openRefs: 0,
      revisionRefs: 0,
      pages: new Map(),
      entries: new Map(),
      sortedEntries: [],
      sharedSnapshot: undefined,
      dirParent: undefined,
      parentLinks: new Map(),
      symlinkTarget: undefined,
    };
    this.inodes.set(1n, root);
  }

  async lookup(
    _context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined> {
    const dir = this.requireDirectory(directory);
    const entry = dir.entries.get(bytesToKey(name));
    if (!entry) return undefined;
    return {
      inode: this.toRecord(entry.inode),
      entryVersion: this.formatEntryVersion(directory, entry.entryVersion),
    };
  }

  async getattr(_context: CallerContext, inode: InodeId): Promise<InodeRecord> {
    return this.toRecord(this.requireInode(inode));
  }

  async readlink(_context: CallerContext, inode: InodeId): Promise<ReadlinkResult> {
    const node = this.requireInode(inode);
    if (node.kind !== "symlink" || !node.symlinkTarget) {
      throw new VfsErrnoError(Errno.EINVAL, "Not a symlink");
    }
    return { target: new Uint8Array(node.symlinkTarget), magicLink: false };
  }

  async readPages(
    revision: ContentRoot,
    startPage: bigint,
    pageCount: number,
  ): Promise<readonly Uint8Array[]> {
    const pinned = this.revisions.get(revision.revisionToken);
    if (!pinned || pinned.inode !== revision.inode) {
      throw new VfsErrnoError(Errno.ESTALE, "Revision lease is not active");
    }
    if (startPage < 0n || pageCount < 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid page range");
    }
    const maxPage = MAX_FILE_SIZE / BLOCK_SIZE_BIG;
    if (startPage + BigInt(pageCount) > maxPage + 1n) {
      throw new VfsErrnoError(Errno.EFBIG, "Page range exceeds maximum file size");
    }
    const out: Uint8Array[] = [];
    for (let i = 0; i < pageCount; i++) {
      const pageIdx = Number(startPage + BigInt(i));
      const stored = pinned.pages.get(pageIdx);
      out.push(stored ? stored.bytes : new Uint8Array(BLOCK_SIZE));
    }
    return out;
  }

  async readRange(
    _context: CallerContext,
    inode: InodeId,
    offset: bigint,
    into: Uint8Array,
  ): Promise<number> {
    const node = this.requireInode(inode);
    if (node.kind === "directory") throw new VfsErrnoError(Errno.EISDIR, "Is a directory");
    if (offset < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative read offset");
    if (node.sharedBacking) return node.sharedBacking.read(into, offset);
    if (into.byteLength === 0 || offset >= node.size) return 0;
    const available = node.size - offset;
    const toRead = available < BigInt(into.byteLength) ? Number(available) : into.byteLength;
    assertValidRange(offset, BigInt(toRead));
    readSparsePages(node.pages, offset, into, toRead);
    return toRead;
  }

  async readDirectory(
    _context: CallerContext,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage> {
    const dir = this.requireDirectory(inode);
    return this.dirCursors.readPage(inode, cursor, limit, () => this.acquireDirSnapshot(dir));
  }

  private acquireDirSnapshot(dir: TmpInode): {
    readonly entries: readonly DirectoryEntry[];
    readonly onRelease: () => void;
  } {
    let snap = dir.sharedSnapshot;
    if (!snap) {
      // Share one immutable view per dirRevision without copying entry name bytes;
      // charge TmpfsBudget for the snapshot table and release when all cursors drop it.
      let chargedBytes = 0;
      const entries: DirectoryEntry[] = dir.sortedEntries.map((item) => {
        chargedBytes += 32 + item.name.byteLength;
        return {
          name: item.name,
          ino: item.inode.ino,
          kind: item.inode.kind,
        };
      });
      this.budget.reserve(chargedBytes);
      snap = { entries, refs: 0, chargedBytes };
      dir.sharedSnapshot = snap;
    }
    snap.refs++;
    const held = snap;
    return {
      entries: held.entries,
      onRelease: () => {
        held.refs--;
        if (held.refs > 0) return;
        if (dir.sharedSnapshot === held) dir.sharedSnapshot = undefined;
        if (held.chargedBytes > 0) {
          this.budget.release(held.chargedBytes);
          held.chargedBytes = 0;
        }
      },
    };
  }

  readDirectoryHead(inode: InodeId, limit: number): readonly DirectoryEntry[] {
    const head = this.requireDirectory(inode).sortedEntries.slice(0, limit);
    return head.map((item) => ({ name: item.name, ino: item.inode.ino, kind: item.inode.kind }));
  }

  closeDirectoryCursor(cursor: DirectoryCursor): void {
    this.dirCursors.close(cursor);
  }

  async apply(_context: CallerContext, tx: PreparedMutation): Promise<AppliedMutation> {
    if (this.released) throw new VfsErrnoError(Errno.EIO, "Filesystem released");
    switch (tx.kind) {
      case "create":
        return this.applyCreate(tx);
      case "symlink":
        return this.applySymlink(tx);
      case "link":
        return this.applyLink(tx);
      case "unlink":
        return this.applyUnlink(tx);
      case "rmdir":
        return this.applyRmdir(tx);
      case "rename":
        return this.applyRename(tx);
      case "write":
        return this.applyWrite(tx);
      case "truncate":
        return this.applyTruncate(tx);
      case "chmod":
        return this.applyChmod(tx);
      case "setTimes":
        return this.applySetTimes(tx);
      case "replaceSymlink":
        return this.applyReplaceSymlink(tx);
    }
  }

  async sync(throughMutation: bigint): Promise<SyncResult> {
    return {
      kind: "volatile",
      throughMutation: throughMutation > this.mutationSeq ? this.mutationSeq : throughMutation,
    };
  }

  async captureRevision(_context: CallerContext, inode: InodeId): Promise<ContentRoot> {
    const node = this.requireInode(inode);
    if (node.kind !== "file") throw new VfsErrnoError(Errno.EISDIR, "Not a regular file");
    if (node.sharedBacking) {
      throw new VfsErrnoError(
        Errno.ENOTSUP,
        "Cannot capture immutable revision of shared-memory-promoted file",
      );
    }
    const pages = new Map<number, CowPage>();
    for (const [pageIdx, cow] of node.pages) {
      cow.refs++;
      pages.set(pageIdx, cow);
    }
    const token = this.nextRevisionToken++;
    const contentVersion = this.formatContentVersion(node.contentSeq);
    const metadataVersion = this.formatMetadataVersion(node.metadataSeq);
    node.revisionRefs++;
    this.revisions.set(token, {
      inode: node.ino,
      contentVersion,
      size: node.size,
      pages,
    });
    return {
      inode: node.ino,
      contentVersion,
      metadataVersion,
      size: node.size,
      revisionToken: token,
    };
  }

  releaseRevision(revision: ContentRoot): void {
    const pinned = this.revisions.get(revision.revisionToken);
    if (!pinned) return;
    this.revisions.delete(revision.revisionToken);
    for (const cow of pinned.pages.values()) {
      this.releaseCowPage(cow);
    }
    pinned.pages.clear();
    const node = this.inodes.get(pinned.inode);
    if (!node) return;
    node.revisionRefs = Math.max(0, node.revisionRefs - 1);
    this.reclaimIfOrphanUnreferenced(node);
  }

  retainOpen(inode: InodeId): void {
    const node = this.inodes.get(inode);
    if (node) node.openRefs++;
  }

  releaseOpen(inode: InodeId): void {
    const node = this.inodes.get(inode);
    if (!node) return;
    node.openRefs = Math.max(0, node.openRefs - 1);
    this.reclaimIfOrphanUnreferenced(node);
  }

  async getDirectoryParent(inode: InodeId): Promise<ParentLink | undefined> {
    const node = this.inodes.get(inode);
    if (!node?.dirParent) return undefined;
    return { parent: node.dirParent.parent, name: new Uint8Array(node.dirParent.name) };
  }

  getRemovedDirectoryParent(inode: InodeId): InodeId | undefined {
    return this.inodes.get(inode)?.removedFrom;
  }

  async getParentLinks(
    inode: InodeId,
    limit: number = DEFAULT_MAX_PARENT_LINKS,
  ): Promise<{ readonly links: readonly ParentLink[]; readonly truncated: boolean }> {
    const node = this.inodes.get(inode);
    if (!node) return { links: [], truncated: false };
    const cap = Math.max(1, limit);
    const links: ParentLink[] = [];
    for (const link of node.parentLinks.values()) {
      if (links.length >= cap) return { links, truncated: true };
      links.push({ parent: link.parent, name: new Uint8Array(link.name) });
    }
    return { links, truncated: false };
  }

  /** Seal an inode against payload, size, mode, uid/gid, and mtime mutations (Spec Section 11.1). */
  sealInode(inode: InodeId): void {
    const node = this.requireInode(inode);
    if (node.sharedBacking) {
      throw new VfsErrnoError(Errno.EBUSY, "Cannot seal shared-memory-promoted tmpfs inode");
    }
    node.inodeSealed = true;
    node.metadataSeq++;
    node.ctimeNs = nowNs();
  }

  /** Atomically promote an eligible `/run` tmpfs file to canonical shared memory (Spec §11.4). */
  promoteToSharedBacking<T extends SharedMemoryBacking, R>(
    inode: InodeId,
    request: SharedMemoryPromotionRequest<T, R>,
  ): R {
    if (!this.allowSharedMapping) {
      throw new VfsErrnoError(
        Errno.ENOTSUP,
        "MAP_SHARED on ordinary tmpfs files is unsupported; use /run or memfd",
      );
    }
    const node = this.requireInode(inode);
    if (node.kind !== "file") throw new VfsErrnoError(Errno.ENODEV, "Not a regular file");
    if (node.inodeSealed || node.revisionRefs > 0) {
      throw new VfsErrnoError(Errno.EPERM, "Cannot promote sealed or revision-pinned tmpfs file");
    }
    if (node.sharedBacking) {
      request.validateRange(node.sharedBacking.size);
      return request.onReady(node.sharedBacking as T);
    }
    if (node.size > BigInt(request.maxBytes)) {
      throw new VfsErrnoError(Errno.EFBIG, "Shared-memory promotion exceeds memfd maxBytes");
    }
    request.validateRange(node.size);
    const sizeNum = Number(node.size);
    this.budget.reserve(sizeNum);
    let tempReserved = sizeNum;
    let backing: T | undefined;
    let committed = false;
    try {
      const initial = new Uint8Array(sizeNum);
      if (sizeNum > 0) readSparsePages(node.pages, 0n, initial, sizeNum);
      backing = request.createBacking(initial, this.budget);
      this.budget.release(tempReserved);
      tempReserved = 0;
      const result = request.onReady(backing);
      for (const cow of node.pages.values()) this.releaseCowPage(cow);
      node.pages.clear();
      node.sharedBacking = backing;
      committed = true;
      return result;
    } finally {
      if (tempReserved > 0) this.budget.release(tempReserved);
      if (!committed && backing) void backing.close();
    }
  }

  /** Internal owner-authorized metadata/seal restore for archive import & sealed publish (§16.2). */
  restoreArchiveMetadata(
    inode: InodeId,
    meta: {
      readonly mode: number;
      readonly uid: number;
      readonly gid: number;
      readonly atimeNs: bigint;
      readonly mtimeNs: bigint;
      readonly ctimeNs: bigint;
      readonly inodeSeal: boolean;
      readonly treeSeal: boolean;
    },
  ): void {
    const node = this.requireInode(inode);
    if (meta.treeSeal && node.kind !== "directory") {
      throw new VfsErrnoError(Errno.EINVAL, "treeSeal is only valid on directories");
    }
    node.mode = meta.mode & 0o7777;
    node.uid = meta.uid >>> 0;
    node.gid = meta.gid >>> 0;
    node.atimeNs = meta.atimeNs;
    node.mtimeNs = meta.mtimeNs;
    node.ctimeNs = meta.ctimeNs;
    node.inodeSealed = meta.inodeSeal;
    node.treeSealed = meta.treeSeal;
    node.metadataSeq++;
  }

  /** Seal every inode and directory in this driver (used by TreeStage.seal()). */
  sealAllInodes(): void {
    for (const node of this.inodes.values()) {
      node.inodeSealed = true;
      if (node.kind === "directory") node.treeSealed = true;
      node.metadataSeq++;
    }
  }

  /**
   * Atomically publish a fresh regular file inode at `(parentIno, name)` with zero visible temp
   * files, atomic precondition verification, hardlink preservation, and optional inode sealing.
   */
  publishStagedFile(
    parentIno: InodeId,
    name: Uint8Array,
    bytes: Uint8Array,
    options: {
      readonly mode: number;
      readonly uid?: number;
      readonly gid?: number;
      readonly exclusive?: boolean;
      readonly expectEntry?: EntryVersion;
      readonly ifSize?: bigint;
      readonly ifSingleLink?: boolean;
      readonly sealed?: boolean;
    },
  ): {
    readonly mutationSeq: bigint;
    readonly inode: InodeRecord;
    readonly entryVersion: EntryVersion;
  } {
    validateEntryName(name);
    const parent = this.requireDirectory(parentIno);
    this.assertLinkedDirectory(parent);
    assertUnsealedDirectory(this.toRecord(parent));
    const key = bytesToKey(name);
    const existing = parent.entries.get(key);
    this.assertPublishPreconditions(parentIno, existing, options);
    if (existing && existing.inode.kind === "directory") {
      throw new VfsErrnoError(Errno.EISDIR, "Cannot replace a directory with a regular file");
    }

    const nameCopy = new Uint8Array(name);
    const pages = this.buildFreshPages(bytes);
    const entryCharge = ENTRY_OVERHEAD_BYTES + nameCopy.byteLength;
    try {
      this.budget.reserve(INODE_OVERHEAD_BYTES + entryCharge);
    } catch (err) {
      for (const cow of pages.values()) this.releaseCowPage(cow);
      throw err;
    }

    const child = this.createInode("file", options.mode, options.uid ?? 0, options.gid ?? 0);
    child.pages = pages;
    child.size = BigInt(bytes.byteLength);
    child.inodeSealed = Boolean(options.sealed);
    if (existing) this.detachEntry(parent, existing);
    const seq = this.attachEntry(parent, key, nameCopy, child);
    this.mutationSeq++;
    const rec = this.toRecord(child);
    return {
      mutationSeq: this.mutationSeq,
      inode: rec,
      entryVersion: {
        file: rec.fileIdentity,
        content: rec.contentVersion,
        metadata: rec.metadataVersion,
        entry: this.formatEntryVersion(parentIno, seq),
      },
    };
  }

  /**
   * Atomically replace an existing unsealed regular file's contents in place without exposing
   * intermediate truncated state to concurrent readers (Spec §12).
   */
  replaceFileContent(
    parentIno: InodeId,
    name: Uint8Array,
    bytes: Uint8Array,
    options: {
      readonly expectEntry?: EntryVersion;
      readonly ifSize?: bigint;
      readonly ifSingleLink?: boolean;
    },
  ): {
    readonly mutationSeq: bigint;
    readonly inode: InodeRecord;
    readonly entryVersion: EntryVersion;
  } {
    validateEntryName(name);
    const parent = this.requireDirectory(parentIno);
    const existing = parent.entries.get(bytesToKey(name));
    if (!existing) throw new VfsErrnoError(Errno.ENOENT, "replaceContent target does not exist");
    if (existing.inode.kind !== "file") {
      throw new VfsErrnoError(Errno.EISDIR, "replaceContent requires a regular file");
    }
    this.assertPublishPreconditions(parentIno, existing, options);
    assertUnsealedForContent(this.toRecord(existing.inode));

    const freshPages = this.buildFreshPages(bytes);
    const target = existing.inode;
    const oldPages = target.pages;
    target.pages = freshPages;
    target.size = BigInt(bytes.byteLength);
    const now = nowNs();
    target.mtimeNs = now;
    target.ctimeNs = now;
    target.contentSeq++;
    target.metadataSeq++;
    for (const cow of oldPages.values()) this.releaseCowPage(cow);
    this.mutationSeq++;
    const rec = this.toRecord(target);
    return {
      mutationSeq: this.mutationSeq,
      inode: rec,
      entryVersion: {
        file: rec.fileIdentity,
        content: rec.contentVersion,
        metadata: rec.metadataVersion,
        entry: this.formatEntryVersion(parentIno, existing.entryVersion),
      },
    };
  }

  /**
   * Atomically clone and attach a sealed directory tree at `(parentIno, name)` (exclusive only).
   * Every cloned node is sealed (`inodeSealed = true`, directories `treeSealed = true`) BEFORE
   * attaching to `parent`, so failures leave zero partial entries visible.
   */
  publishSealedTree(
    parentIno: InodeId,
    name: Uint8Array,
    source: TmpfsDriver,
    exclusive: boolean,
    externalLinks?: ReadonlyMap<
      InodeId,
      { readonly targetIno: InodeId; readonly fileIdentity: string }
    >,
  ): {
    readonly mutationSeq: bigint;
    readonly inode: InodeRecord;
    readonly entryVersion: EntryVersion;
  } {
    validateEntryName(name);
    if (!exclusive) throw new VfsErrnoError(Errno.EINVAL, "publishTree requires exclusive: true");
    const parent = this.requireDirectory(parentIno);
    this.assertLinkedDirectory(parent);
    assertUnsealedDirectory(this.toRecord(parent));
    const key = bytesToKey(name);
    if (parent.entries.has(key)) {
      throw new VfsErrnoError(Errno.EEXIST, "publishTree destination already exists");
    }

    const allocated: TmpInode[] = [];
    const attachedExternal: {
      readonly parent: TmpInode;
      readonly key: string;
      readonly target: TmpInode;
    }[] = [];
    const nameCopy = new Uint8Array(name);
    const rootEntryCharge = ENTRY_OVERHEAD_BYTES + nameCopy.byteLength;
    let reservedRootEntry = false;
    try {
      this.budget.reserve(rootEntryCharge);
      reservedRootEntry = true;
      const clonedRoot = this.cloneSealedSubtreeFrom(
        source,
        source.rootInode,
        allocated,
        new Map(),
        externalLinks,
        attachedExternal,
      );
      const seq = this.attachEntry(parent, key, nameCopy, clonedRoot);
      const extNow = nowNs();
      for (const link of attachedExternal) {
        link.target.metadataSeq++;
        link.target.ctimeNs = extNow;
      }
      this.mutationSeq++;
      const rec = this.toRecord(clonedRoot);
      return {
        mutationSeq: this.mutationSeq,
        inode: rec,
        entryVersion: {
          file: rec.fileIdentity,
          content: rec.contentVersion,
          metadata: rec.metadataVersion,
          entry: this.formatEntryVersion(parentIno, seq),
        },
      };
    } catch (err) {
      if (reservedRootEntry) this.budget.release(rootEntryCharge);
      for (const link of attachedExternal) {
        link.target.nlink = link.target.nlink > 0n ? link.target.nlink - 1n : 0n;
        link.target.parentLinks.delete(parentLinkKey(link.parent.ino, link.key));
      }
      for (const node of allocated) {
        this.inodes.delete(node.ino);
        this.releaseNodeMemory(node);
      }
      throw err;
    }
  }

  private assertPublishPreconditions(
    parentIno: InodeId,
    existing: TmpDirEntry | undefined,
    options: {
      readonly exclusive?: boolean;
      readonly expectEntry?: EntryVersion;
      readonly ifSize?: bigint;
      readonly ifSingleLink?: boolean;
    },
  ): void {
    if (options.exclusive && existing) {
      throw new VfsErrnoError(Errno.EEXIST, "Target already exists (exclusive: true)");
    }
    if (options.expectEntry) {
      this.assertFullEntryVersion(parentIno, existing, options.expectEntry);
    }
    if (options.ifSize !== undefined && (!existing || existing.inode.size !== options.ifSize)) {
      throw new VfsErrnoError(Errno.EAGAIN, "Target file size mismatch (ifSize)");
    }
    if (options.ifSingleLink && existing && existing.inode.nlink > 1n) {
      throw new VfsErrnoError(Errno.EAGAIN, "Target has multiple hardlinks (ifSingleLink)");
    }
  }

  private buildFreshPages(bytes: Uint8Array): Map<number, CowPage> {
    const pages = new Map<number, CowPage>();
    const totalPages = Math.ceil(bytes.byteLength / BLOCK_SIZE);
    try {
      for (let p = 0; p < totalPages; p++) {
        this.budget.reserve(BLOCK_SIZE);
        const pageBytes = new Uint8Array(BLOCK_SIZE);
        const start = p * BLOCK_SIZE;
        pageBytes.set(bytes.subarray(start, Math.min(bytes.byteLength, start + BLOCK_SIZE)), 0);
        pages.set(p, { bytes: pageBytes, refs: 1 });
      }
      return pages;
    } catch (err) {
      for (const cow of pages.values()) this.releaseCowPage(cow);
      throw err;
    }
  }

  private cloneSealedSubtreeFrom(
    source: TmpfsDriver,
    srcDirIno: InodeId,
    allocated: TmpInode[],
    clonedBySrcIno: Map<InodeId, TmpInode> = new Map(),
    externalLinks?: ReadonlyMap<
      InodeId,
      { readonly targetIno: InodeId; readonly fileIdentity: string }
    >,
    attachedExternal?: {
      readonly parent: TmpInode;
      readonly key: string;
      readonly target: TmpInode;
    }[],
  ): TmpInode {
    const srcDir = source.requireInode(srcDirIno);
    this.budget.reserve(INODE_OVERHEAD_BYTES);
    const dstDir = this.createInode("directory", srcDir.mode, srcDir.uid, srcDir.gid);
    dstDir.inodeSealed = true;
    dstDir.treeSealed = true;
    allocated.push(dstDir);
    for (const entry of srcDir.sortedEntries) {
      const childCopy = this.cloneSealedNodeFrom(
        source,
        entry.inode,
        allocated,
        clonedBySrcIno,
        externalLinks,
        attachedExternal,
      );
      const nameCopy = new Uint8Array(entry.name);
      const key = bytesToKey(nameCopy);
      this.budget.reserve(ENTRY_OVERHEAD_BYTES + nameCopy.byteLength);
      this.attachEntry(dstDir, key, nameCopy, childCopy);
      if (externalLinks?.has(entry.inode.ino)) {
        attachedExternal?.push({ parent: dstDir, key, target: childCopy });
      }
    }
    return dstDir;
  }

  private cloneSealedNodeFrom(
    source: TmpfsDriver,
    srcNode: TmpInode,
    allocated: TmpInode[],
    clonedBySrcIno: Map<InodeId, TmpInode>,
    externalLinks?: ReadonlyMap<
      InodeId,
      { readonly targetIno: InodeId; readonly fileIdentity: string }
    >,
    attachedExternal?: {
      readonly parent: TmpInode;
      readonly key: string;
      readonly target: TmpInode;
    }[],
  ): TmpInode {
    if (srcNode.kind === "directory") {
      return this.cloneSealedSubtreeFrom(
        source,
        srcNode.ino,
        allocated,
        clonedBySrcIno,
        externalLinks,
        attachedExternal,
      );
    }
    const existing = clonedBySrcIno.get(srcNode.ino);
    if (existing) return existing;
    const ext = externalLinks?.get(srcNode.ino);
    if (ext) {
      const target = this.inodes.get(ext.targetIno);
      if (!target || this.toRecord(target).fileIdentity !== ext.fileIdentity) {
        throw new VfsErrnoError(Errno.ESTALE, "Linked sealed store inode no longer exists");
      }
      if (target.kind === "directory" || !target.inodeSealed) {
        throw new VfsErrnoError(Errno.EPERM, "TreeStage linkFrom requires an inode-sealed file");
      }
      clonedBySrcIno.set(srcNode.ino, target);
      return target;
    }
    if (srcNode.kind === "symlink") {
      const targetCopy = new Uint8Array(srcNode.symlinkTarget ?? new Uint8Array(0));
      this.budget.reserve(INODE_OVERHEAD_BYTES + targetCopy.byteLength);
      const dst = this.createInode("symlink", srcNode.mode, srcNode.uid, srcNode.gid);
      dst.symlinkTarget = targetCopy;
      dst.size = BigInt(targetCopy.byteLength);
      dst.inodeSealed = true;
      allocated.push(dst);
      clonedBySrcIno.set(srcNode.ino, dst);
      return dst;
    }
    this.budget.reserve(INODE_OVERHEAD_BYTES);
    const dst = this.createInode(srcNode.kind, srcNode.mode, srcNode.uid, srcNode.gid);
    allocated.push(dst);
    if (srcNode.kind === "file") {
      // Clone ONLY allocated sparse pages so sparse holes stay unallocated within tmpfs budget!
      const pages = new Map<number, CowPage>();
      try {
        for (const [pageIdx, cow] of srcNode.pages) {
          this.budget.reserve(BLOCK_SIZE);
          pages.set(pageIdx, { bytes: new Uint8Array(cow.bytes), refs: 1 });
        }
      } catch (err) {
        for (const cow of pages.values()) this.releaseCowPage(cow);
        throw err;
      }
      dst.pages = pages;
      dst.size = srcNode.size;
    }
    dst.inodeSealed = true;
    clonedBySrcIno.set(srcNode.ino, dst);
    return dst;
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    this.dirCursors.clear();
    for (const pinned of this.revisions.values()) {
      for (const cow of pinned.pages.values()) {
        this.releaseCowPage(cow);
      }
      pinned.pages.clear();
    }
    this.revisions.clear();
    for (const node of this.inodes.values()) {
      this.releaseNodeMemory(node);
    }
    this.inodes.clear();
  }

  private assertLinkedDirectory(dir: TmpInode): void {
    if (dir.nlink === 0n) {
      throw new VfsErrnoError(Errno.ENOENT, "Cannot modify an unlinked directory");
    }
  }

  private assertFullEntryVersion(
    parentIno: InodeId,
    entry: TmpDirEntry | undefined,
    expected: EntryVersion,
  ): void {
    if (!entry) throw new VfsErrnoError(Errno.ESTALE, "Expected entry missing");
    const rec = this.toRecord(entry.inode);
    const currentEntryVer = this.formatEntryVersion(parentIno, entry.entryVersion);
    if (
      rec.fileIdentity !== expected.file ||
      currentEntryVer !== expected.entry ||
      rec.contentVersion !== expected.content ||
      rec.metadataVersion !== expected.metadata
    ) {
      throw new VfsErrnoError(Errno.ESTALE, "Entry version mismatch");
    }
  }

  private applyCreate(tx: Extract<PreparedMutation, { kind: "create" }>): AppliedMutation {
    validateEntryName(tx.name);
    const parent = this.requireDirectory(tx.parent);
    this.assertLinkedDirectory(parent);
    assertUnsealedDirectory(this.toRecord(parent));
    if (tx.expectParentRevision !== undefined && parent.dirRevision !== tx.expectParentRevision) {
      throw new VfsErrnoError(Errno.ESTALE, "Parent directory changed concurrently");
    }
    const key = bytesToKey(tx.name);
    const existing = parent.entries.get(key);
    if (existing) {
      if (tx.exclusive) throw new VfsErrnoError(Errno.EEXIST, "Entry already exists");
      return {
        mutationSeq: this.mutationSeq,
        inode: this.toRecord(existing.inode),
        entryVersion: this.formatEntryVersion(tx.parent, existing.entryVersion),
        noMutation: true,
      };
    }
    const nameCopy = new Uint8Array(tx.name);
    const charge = INODE_OVERHEAD_BYTES + ENTRY_OVERHEAD_BYTES + nameCopy.byteLength;
    this.budget.reserve(charge);
    const node = this.createInode(tx.nodeKind, tx.mode, tx.uid, tx.gid);
    const entrySeq = this.attachEntry(parent, key, nameCopy, node);
    this.mutationSeq++;
    return {
      mutationSeq: this.mutationSeq,
      inode: this.toRecord(node),
      entryVersion: this.formatEntryVersion(tx.parent, entrySeq),
    };
  }

  private applySymlink(tx: Extract<PreparedMutation, { kind: "symlink" }>): AppliedMutation {
    validateEntryName(tx.name);
    const parent = this.requireDirectory(tx.parent);
    this.assertLinkedDirectory(parent);
    assertUnsealedDirectory(this.toRecord(parent));
    if (tx.expectParentRevision !== undefined && parent.dirRevision !== tx.expectParentRevision) {
      throw new VfsErrnoError(Errno.ESTALE, "Parent directory changed concurrently");
    }
    const key = bytesToKey(tx.name);
    if (parent.entries.has(key)) throw new VfsErrnoError(Errno.EEXIST, "Entry already exists");
    const nameCopy = new Uint8Array(tx.name);
    const targetCopy = new Uint8Array(tx.target);
    const charge =
      INODE_OVERHEAD_BYTES + ENTRY_OVERHEAD_BYTES + nameCopy.byteLength + targetCopy.byteLength;
    this.budget.reserve(charge);
    const node = this.createInode("symlink", 0o777, tx.uid, tx.gid);
    node.symlinkTarget = targetCopy;
    node.size = BigInt(targetCopy.byteLength);
    const entrySeq = this.attachEntry(parent, key, nameCopy, node);
    this.mutationSeq++;
    return {
      mutationSeq: this.mutationSeq,
      inode: this.toRecord(node),
      entryVersion: this.formatEntryVersion(tx.parent, entrySeq),
    };
  }

  private applyReplaceSymlink(
    tx: Extract<PreparedMutation, { kind: "replaceSymlink" }>,
  ): AppliedMutation {
    validateEntryName(tx.name);
    const parent = this.requireDirectory(tx.parent);
    this.assertLinkedDirectory(parent);
    assertUnsealedDirectory(this.toRecord(parent));
    const key = bytesToKey(tx.name);
    const existing = parent.entries.get(key);
    if (tx.expectTargetIno !== undefined) {
      const actualIno = existing ? existing.inode.ino : null;
      if (actualIno !== tx.expectTargetIno) {
        throw new VfsErrnoError(Errno.ESTALE, "Target entry changed concurrently");
      }
    }
    if (tx.exclusive && existing) throw new VfsErrnoError(Errno.EEXIST, "Entry already exists");
    if (tx.expectEntry) this.assertFullEntryVersion(tx.parent, existing, tx.expectEntry);
    if (existing && existing.inode.kind === "directory") {
      throw new VfsErrnoError(Errno.EISDIR, "Cannot replace directory with symlink");
    }
    const nameCopy = new Uint8Array(tx.name);
    const targetCopy = new Uint8Array(tx.target);
    const charge =
      INODE_OVERHEAD_BYTES + ENTRY_OVERHEAD_BYTES + nameCopy.byteLength + targetCopy.byteLength;
    this.budget.reserve(charge);
    const replacedRecord = existing ? this.toRecord(existing.inode) : undefined;
    if (existing) this.detachEntry(parent, existing);
    const node = this.createInode("symlink", 0o777, tx.uid, tx.gid);
    node.symlinkTarget = targetCopy;
    node.size = BigInt(targetCopy.byteLength);
    const entrySeq = this.attachEntry(parent, key, nameCopy, node);
    this.mutationSeq++;
    return {
      mutationSeq: this.mutationSeq,
      inode: this.toRecord(node),
      entryVersion: this.formatEntryVersion(tx.parent, entrySeq),
      replacedInode: replacedRecord,
    };
  }

  private applyLink(tx: Extract<PreparedMutation, { kind: "link" }>): AppliedMutation {
    validateEntryName(tx.name);
    const parent = this.requireDirectory(tx.parent);
    this.assertLinkedDirectory(parent);
    assertUnsealedDirectory(this.toRecord(parent));
    if (tx.expectParentRevision !== undefined && parent.dirRevision !== tx.expectParentRevision) {
      throw new VfsErrnoError(Errno.ESTALE, "Parent directory changed concurrently");
    }
    const target = this.requireInode(tx.targetIno);
    if (target.kind === "directory") {
      throw new VfsErrnoError(Errno.EPERM, "Directory hardlinks are forbidden");
    }
    const key = bytesToKey(tx.name);
    if (parent.entries.has(key)) throw new VfsErrnoError(Errno.EEXIST, "Target already exists");
    const nameCopy = new Uint8Array(tx.name);
    this.budget.reserve(ENTRY_OVERHEAD_BYTES + nameCopy.byteLength);
    const entrySeq = this.attachEntry(parent, key, nameCopy, target);
    target.metadataSeq++;
    target.ctimeNs = nowNs();
    this.mutationSeq++;
    return {
      mutationSeq: this.mutationSeq,
      inode: this.toRecord(target),
      entryVersion: this.formatEntryVersion(tx.parent, entrySeq),
    };
  }

  private removeDirectoryEntry(
    parentIno: InodeId,
    name: Uint8Array,
    expectTargetIno: InodeId | undefined,
    onMissing: () => AppliedMutation,
    validate: (entry: TmpDirEntry) => void,
  ): AppliedMutation {
    validateEntryName(name);
    const parent = this.requireDirectory(parentIno);
    assertUnsealedDirectory(this.toRecord(parent));
    const entry = parent.entries.get(bytesToKey(name));
    if (!entry) return onMissing();
    if (expectTargetIno !== undefined && entry.inode.ino !== expectTargetIno) {
      throw new VfsErrnoError(Errno.ESTALE, "Target entry replaced concurrently");
    }
    validate(entry);
    const target = entry.inode;
    this.detachEntry(parent, entry);
    this.mutationSeq++;
    return { mutationSeq: this.mutationSeq, inode: this.toRecord(target), removed: true };
  }

  private applyUnlink(tx: Extract<PreparedMutation, { kind: "unlink" }>): AppliedMutation {
    return this.removeDirectoryEntry(
      tx.parent,
      tx.name,
      tx.expectTargetIno,
      () => {
        if (tx.expectEntry || tx.expectTargetIno !== undefined) {
          throw new VfsErrnoError(Errno.ESTALE, "Expected entry disappeared");
        }
        return { mutationSeq: this.mutationSeq, removed: false, noMutation: true };
      },
      (entry) => {
        if (entry.inode.kind === "directory") {
          throw new VfsErrnoError(Errno.EISDIR, "Cannot unlink a directory");
        }
        if (tx.expectEntry) this.assertFullEntryVersion(tx.parent, entry, tx.expectEntry);
      },
    );
  }

  private applyRmdir(tx: Extract<PreparedMutation, { kind: "rmdir" }>): AppliedMutation {
    return this.removeDirectoryEntry(
      tx.parent,
      tx.name,
      tx.expectTargetIno,
      () => {
        throw new VfsErrnoError(Errno.ENOENT, "Directory does not exist");
      },
      (entry) => {
        if (entry.inode.kind !== "directory")
          throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
        if (entry.inode.entries.size > 0) {
          throw new VfsErrnoError(Errno.ENOTEMPTY, "Directory not empty");
        }
      },
    );
  }

  private applyRename(tx: Extract<PreparedMutation, { kind: "rename" }>): AppliedMutation {
    validateEntryName(tx.fromName);
    validateEntryName(tx.toName);
    const fromParent = this.requireDirectory(tx.fromParent);
    const toParent = this.requireDirectory(tx.toParent);
    this.assertLinkedDirectory(toParent);
    assertUnsealedDirectory(this.toRecord(fromParent));
    assertUnsealedDirectory(this.toRecord(toParent));
    const fromKey = bytesToKey(tx.fromName);
    const toKey = bytesToKey(tx.toName);
    const srcEntry = fromParent.entries.get(fromKey);
    if (!srcEntry) throw new VfsErrnoError(Errno.ENOENT, "Source entry does not exist");
    const dstEntry = toParent.entries.get(toKey);
    if (tx.expectSrcIno !== undefined && srcEntry.inode.ino !== tx.expectSrcIno) {
      throw new VfsErrnoError(Errno.ESTALE, "Rename source changed concurrently");
    }
    if (tx.expectDstIno !== undefined) {
      const actualDst = dstEntry ? dstEntry.inode.ino : null;
      if (actualDst !== tx.expectDstIno) {
        throw new VfsErrnoError(Errno.ESTALE, "Rename destination changed concurrently");
      }
    }

    if (tx.exchange) return this.applyRenameExchange(fromParent, toParent, srcEntry, dstEntry);
    if (dstEntry && tx.noReplace) throw new VfsErrnoError(Errno.EEXIST, "Destination exists");
    if (fromParent === toParent && fromKey === toKey) {
      return {
        mutationSeq: this.mutationSeq,
        inode: this.toRecord(srcEntry.inode),
        noMutation: true,
      };
    }
    if (dstEntry && dstEntry.inode === srcEntry.inode) {
      return {
        mutationSeq: this.mutationSeq,
        inode: this.toRecord(srcEntry.inode),
        noMutation: true,
      };
    }
    this.validateRenameTargets(srcEntry.inode, toParent, dstEntry?.inode);
    const replacedRecord = dstEntry ? this.toRecord(dstEntry.inode) : undefined;
    const toNameCopy = new Uint8Array(tx.toName);
    const deltaBytes = toNameCopy.byteLength - srcEntry.name.byteLength;
    if (deltaBytes > 0) this.budget.reserve(deltaBytes);

    if (dstEntry) this.detachEntry(toParent, dstEntry);
    this.moveEntryWithoutDroppingLink(fromParent, srcEntry, toParent, toKey, toNameCopy);
    if (deltaBytes < 0) this.budget.release(-deltaBytes);
    this.mutationSeq++;
    return {
      mutationSeq: this.mutationSeq,
      inode: this.toRecord(srcEntry.inode),
      replacedInode: replacedRecord,
    };
  }

  private applyRenameExchange(
    fromParent: TmpInode,
    toParent: TmpInode,
    srcEntry: TmpDirEntry,
    dstEntry: TmpDirEntry | undefined,
  ): AppliedMutation {
    if (!dstEntry) throw new VfsErrnoError(Errno.ENOENT, "Exchange requires both entries to exist");
    if (fromParent === toParent && srcEntry.key === dstEntry.key) {
      return {
        mutationSeq: this.mutationSeq,
        inode: this.toRecord(srcEntry.inode),
        noMutation: true,
      };
    }
    const srcNode = srcEntry.inode;
    const dstNode = dstEntry.inode;
    if (srcNode.kind === "directory" && this.isAncestor(srcNode.ino, toParent.ino)) {
      throw new VfsErrnoError(Errno.EINVAL, "Cannot move directory into itself");
    }
    if (dstNode.kind === "directory" && this.isAncestor(dstNode.ino, fromParent.ino)) {
      throw new VfsErrnoError(Errno.EINVAL, "Cannot move directory into itself");
    }
    const now = nowNs();
    const srcKey = srcEntry.key;
    const dstKey = dstEntry.key;
    const srcName = srcEntry.name;
    const dstName = dstEntry.name;

    srcNode.parentLinks.delete(parentLinkKey(fromParent.ino, srcKey));
    dstNode.parentLinks.delete(parentLinkKey(toParent.ino, dstKey));
    removeSortedEntry(fromParent.sortedEntries, srcName);
    removeSortedEntry(toParent.sortedEntries, dstName);

    const newAtFrom: TmpDirEntry = {
      name: srcName,
      key: srcKey,
      inode: dstNode,
      entryVersion: this.nextEntrySeq++,
    };
    const newAtTo: TmpDirEntry = {
      name: dstName,
      key: dstKey,
      inode: srcNode,
      entryVersion: this.nextEntrySeq++,
    };
    fromParent.entries.set(srcKey, newAtFrom);
    toParent.entries.set(dstKey, newAtTo);
    insertSortedEntry(fromParent.sortedEntries, newAtFrom);
    insertSortedEntry(toParent.sortedEntries, newAtTo);

    dstNode.parentLinks.set(parentLinkKey(fromParent.ino, srcKey), {
      parent: fromParent.ino,
      name: srcName,
    });
    srcNode.parentLinks.set(parentLinkKey(toParent.ino, dstKey), {
      parent: toParent.ino,
      name: dstName,
    });

    if (fromParent !== toParent) {
      if (srcNode.kind === "directory") {
        fromParent.nlink--;
        toParent.nlink++;
      }
      if (dstNode.kind === "directory") {
        toParent.nlink--;
        fromParent.nlink++;
      }
    }
    if (srcNode.kind === "directory") srcNode.dirParent = { parent: toParent.ino, name: dstName };
    if (dstNode.kind === "directory") dstNode.dirParent = { parent: fromParent.ino, name: srcName };

    this.bumpDirectoryMeta(fromParent, now);
    if (toParent !== fromParent) this.bumpDirectoryMeta(toParent, now);
    srcNode.ctimeNs = now;
    srcNode.metadataSeq++;
    dstNode.ctimeNs = now;
    dstNode.metadataSeq++;
    this.mutationSeq++;
    return {
      mutationSeq: this.mutationSeq,
      inode: this.toRecord(srcNode),
      exchangedInode: this.toRecord(dstNode),
    };
  }

  private validateRenameTargets(
    srcNode: TmpInode,
    toParent: TmpInode,
    dstNode: TmpInode | undefined,
  ): void {
    if (srcNode.kind === "directory" && this.isAncestor(srcNode.ino, toParent.ino)) {
      throw new VfsErrnoError(Errno.EINVAL, "Cannot move directory into its own descendant");
    }
    if (!dstNode) return;
    if (srcNode.kind === "directory" && dstNode.kind !== "directory") {
      throw new VfsErrnoError(Errno.ENOTDIR, "Cannot replace non-directory with directory");
    }
    if (srcNode.kind !== "directory" && dstNode.kind === "directory") {
      throw new VfsErrnoError(Errno.EISDIR, "Cannot replace directory with non-directory");
    }
    if (dstNode.kind === "directory" && dstNode.entries.size > 0) {
      throw new VfsErrnoError(Errno.ENOTEMPTY, "Destination directory is not empty");
    }
  }

  private isAncestor(possibleAncestor: InodeId, candidateDescendant: InodeId): boolean {
    let cur: InodeId | undefined = candidateDescendant;
    const seen = new Set<InodeId>();
    while (cur !== undefined && !seen.has(cur)) {
      if (cur === possibleAncestor) return true;
      seen.add(cur);
      const node = this.inodes.get(cur);
      cur = node?.dirParent?.parent;
    }
    return false;
  }

  private moveEntryWithoutDroppingLink(
    fromParent: TmpInode,
    srcEntry: TmpDirEntry,
    toParent: TmpInode,
    toKey: string,
    toName: Uint8Array,
  ): void {
    const now = nowNs();
    const node = srcEntry.inode;
    fromParent.entries.delete(srcEntry.key);
    removeSortedEntry(fromParent.sortedEntries, srcEntry.name);
    node.parentLinks.delete(parentLinkKey(fromParent.ino, srcEntry.key));

    const movedEntry: TmpDirEntry = {
      name: toName,
      key: toKey,
      inode: node,
      entryVersion: this.nextEntrySeq++,
    };
    toParent.entries.set(toKey, movedEntry);
    insertSortedEntry(toParent.sortedEntries, movedEntry);
    node.parentLinks.set(parentLinkKey(toParent.ino, toKey), {
      parent: toParent.ino,
      name: toName,
    });

    if (node.kind === "directory") {
      node.dirParent = { parent: toParent.ino, name: toName };
      if (fromParent !== toParent) {
        fromParent.nlink--;
        toParent.nlink++;
      }
    }
    this.bumpDirectoryMeta(fromParent, now);
    if (toParent !== fromParent) this.bumpDirectoryMeta(toParent, now);
    node.ctimeNs = now;
    node.metadataSeq++;
  }

  private applyWrite(tx: Extract<PreparedMutation, { kind: "write" }>): AppliedMutation {
    const node = this.requireInode(tx.inode);
    if (node.kind === "directory") throw new VfsErrnoError(Errno.EISDIR, "Is a directory");
    assertUnsealedForContent(this.toRecord(node));
    const startOffset = tx.append ? node.size : tx.offset;
    const len = tx.bytes.byteLength;
    const endOffset = assertValidRange(startOffset, BigInt(len));
    if (len === 0) {
      return {
        mutationSeq: this.mutationSeq,
        inode: this.toRecord(node),
        bytesWritten: 0,
        newOffset: startOffset,
        noMutation: true,
      };
    }
    if (node.sharedBacking) {
      node.sharedBacking.write(tx.bytes, startOffset);
      node.size = node.sharedBacking.size;
    } else {
      const firstPage = Number(startOffset / BLOCK_SIZE_BIG);
      const lastPage = Number((endOffset - 1n) / BLOCK_SIZE_BIG);
      let pagesNeeded = 0;
      for (let p = firstPage; p <= lastPage; p++) {
        const existing = node.pages.get(p);
        if (!existing || existing.refs > 1) pagesNeeded++;
      }
      this.budget.reserve(pagesNeeded * BLOCK_SIZE);
      this.writeSparseCowPages(node.pages, startOffset, tx.bytes);
      if (endOffset > node.size) node.size = endOffset;
    }
    const now = nowNs();
    node.mtimeNs = now;
    node.ctimeNs = now;
    node.contentSeq++;
    node.metadataSeq++;
    this.mutationSeq++;
    return {
      mutationSeq: this.mutationSeq,
      inode: this.toRecord(node),
      bytesWritten: len,
      newOffset: endOffset,
    };
  }

  private applyTruncate(tx: Extract<PreparedMutation, { kind: "truncate" }>): AppliedMutation {
    const node = this.requireInode(tx.inode);
    if (node.kind !== "file") throw new VfsErrnoError(Errno.EINVAL, "Not a regular file");
    assertUnsealedForContent(this.toRecord(node));
    assertValidRange(tx.size, 0n);
    if (node.sharedBacking) {
      node.sharedBacking.truncate(tx.size);
      node.size = node.sharedBacking.size;
    } else if (tx.size < node.size) {
      this.shrinkSparsePages(node, tx.size);
      node.size = tx.size;
    } else {
      node.size = tx.size;
    }
    const now = nowNs();
    node.mtimeNs = now;
    node.ctimeNs = now;
    node.contentSeq++;
    node.metadataSeq++;
    this.mutationSeq++;
    return { mutationSeq: this.mutationSeq, inode: this.toRecord(node) };
  }

  private applyChmod(tx: Extract<PreparedMutation, { kind: "chmod" }>): AppliedMutation {
    const node = this.requireInode(tx.inode);
    assertUnsealedForContent(this.toRecord(node));
    if (tx.expectMetadata && this.formatMetadataVersion(node.metadataSeq) !== tx.expectMetadata) {
      throw new VfsErrnoError(Errno.ESTALE, "Metadata version mismatch");
    }
    if (tx.expectContent && this.formatContentVersion(node.contentSeq) !== tx.expectContent) {
      throw new VfsErrnoError(Errno.ESTALE, "Content version mismatch");
    }
    node.mode = tx.mode & 0o7777;
    node.ctimeNs = nowNs();
    node.metadataSeq++;
    this.mutationSeq++;
    return { mutationSeq: this.mutationSeq, inode: this.toRecord(node) };
  }

  private applySetTimes(tx: Extract<PreparedMutation, { kind: "setTimes" }>): AppliedMutation {
    const node = this.requireInode(tx.inode);
    assertUnsealedForContent(this.toRecord(node));
    if (tx.atimeNs !== undefined) node.atimeNs = tx.atimeNs;
    if (tx.mtimeNs !== undefined) node.mtimeNs = tx.mtimeNs;
    node.ctimeNs = nowNs();
    node.metadataSeq++;
    this.mutationSeq++;
    return { mutationSeq: this.mutationSeq, inode: this.toRecord(node) };
  }

  private writeSparseCowPages(pages: Map<number, CowPage>, offset: bigint, src: Uint8Array): void {
    let readPos = 0;
    let pos = offset;
    while (readPos < src.byteLength) {
      const pageIdx = Number(pos / BLOCK_SIZE_BIG);
      const pageOff = Number(pos % BLOCK_SIZE_BIG);
      const chunk = Math.min(src.byteLength - readPos, BLOCK_SIZE - pageOff);
      const existing = pages.get(pageIdx);
      const target = this.makeWritablePage(pages, pageIdx, existing);
      target.bytes.set(src.subarray(readPos, readPos + chunk), pageOff);
      readPos += chunk;
      pos += BigInt(chunk);
    }
  }

  private makeWritablePage(
    pages: Map<number, CowPage>,
    pageIdx: number,
    existing: CowPage | undefined,
  ): CowPage {
    if (!existing) {
      const fresh: CowPage = { bytes: new Uint8Array(BLOCK_SIZE), refs: 1 };
      pages.set(pageIdx, fresh);
      return fresh;
    }
    if (existing.refs === 1) return existing;
    const copy: CowPage = { bytes: new Uint8Array(existing.bytes), refs: 1 };
    pages.set(pageIdx, copy);
    this.releaseCowPage(existing);
    return copy;
  }

  private releaseCowPage(cow: CowPage): void {
    cow.refs--;
    if (cow.refs <= 0) this.budget.release(BLOCK_SIZE);
  }

  private bumpDirectoryMeta(dir: TmpInode, now: bigint): void {
    dir.dirRevision++;
    dir.metadataSeq++;
    dir.mtimeNs = now;
    dir.ctimeNs = now;
    // Detach cached directory snapshot so active cursors keep their immutable view while
    // new cursors observe the updated directory without cloning per cursor.
    if (dir.sharedSnapshot) {
      if (dir.sharedSnapshot.refs === 0 && dir.sharedSnapshot.chargedBytes > 0) {
        this.budget.release(dir.sharedSnapshot.chargedBytes);
        dir.sharedSnapshot.chargedBytes = 0;
      }
      dir.sharedSnapshot = undefined;
    }
  }

  private createInode(kind: NodeKind, mode: number, uid: number, gid: number): TmpInode {
    const ino = this.nextIno++;
    const now = nowNs();
    const node: TmpInode = {
      ino,
      kind,
      fileIdentity: `${this.volumeId}:${ino.toString(16)}`,
      mode: mode & 0o7777,
      uid,
      gid,
      nlink: kind === "directory" ? 1n : 0n,
      size: 0n,
      atimeNs: now,
      mtimeNs: now,
      ctimeNs: now,
      contentSeq: 1n,
      metadataSeq: 1n,
      dirRevision: 1n,
      inodeSealed: false,
      treeSealed: false,
      openRefs: 0,
      revisionRefs: 0,
      pages: new Map(),
      entries: new Map(),
      sortedEntries: [],
      sharedSnapshot: undefined,
      dirParent: undefined,
      parentLinks: new Map(),
      symlinkTarget: undefined,
    };
    this.inodes.set(ino, node);
    return node;
  }

  private attachEntry(parent: TmpInode, key: string, name: Uint8Array, child: TmpInode): bigint {
    const seq = this.nextEntrySeq++;
    const now = nowNs();
    const entry: TmpDirEntry = { name, key, inode: child, entryVersion: seq };
    parent.entries.set(key, entry);
    insertSortedEntry(parent.sortedEntries, entry);
    this.bumpDirectoryMeta(parent, now);
    child.nlink++;
    child.parentLinks.set(parentLinkKey(parent.ino, key), { parent: parent.ino, name });
    if (child.kind === "directory") {
      child.dirParent = { parent: parent.ino, name };
      parent.nlink++;
    }
    return seq;
  }

  private detachEntry(parent: TmpInode, entry: TmpDirEntry): void {
    const now = nowNs();
    const child = entry.inode;
    parent.entries.delete(entry.key);
    removeSortedEntry(parent.sortedEntries, entry.name);
    this.bumpDirectoryMeta(parent, now);
    this.budget.release(ENTRY_OVERHEAD_BYTES + entry.name.byteLength);
    child.parentLinks.delete(parentLinkKey(parent.ino, entry.key));
    if (child.kind === "directory") {
      child.dirParent = undefined;
      child.removedFrom = parent.ino;
      child.nlink = 0n;
      parent.nlink--;
    } else {
      child.nlink = child.nlink > 0n ? child.nlink - 1n : 0n;
    }
    child.ctimeNs = now;
    child.metadataSeq++;
    this.reclaimIfOrphanUnreferenced(child);
  }

  private reclaimIfOrphanUnreferenced(node: TmpInode): void {
    if (node.ino === this.rootInode) return;
    if (node.nlink > 0n || node.openRefs > 0 || node.revisionRefs > 0) return;
    this.inodes.delete(node.ino);
    this.releaseNodeMemory(node);
  }

  private shrinkSparsePages(node: TmpInode, nextSize: bigint): void {
    const keepPages = nextSize === 0n ? 0 : Number((nextSize - 1n) / BLOCK_SIZE_BIG) + 1;
    const tailOffset = Number(nextSize % BLOCK_SIZE_BIG);
    const lastPageCow = tailOffset > 0 ? node.pages.get(keepPages - 1) : undefined;
    if (lastPageCow && lastPageCow.refs > 1) {
      this.budget.reserve(BLOCK_SIZE);
    }
    for (const [pageIdx, cow] of Array.from(node.pages.entries())) {
      if (pageIdx < keepPages) continue;
      node.pages.delete(pageIdx);
      this.releaseCowPage(cow);
    }
    if (tailOffset > 0 && lastPageCow) {
      const writable = this.makeWritablePage(node.pages, keepPages - 1, lastPageCow);
      writable.bytes.fill(0, tailOffset);
    }
  }

  private releaseNodeMemory(node: TmpInode): void {
    if (node.sharedBacking) {
      node.sharedBacking.close();
      node.sharedBacking = undefined;
    }
    for (const cow of node.pages.values()) {
      this.releaseCowPage(cow);
    }
    node.pages.clear();
    const linkBytes = node.symlinkTarget ? node.symlinkTarget.byteLength : 0;
    let entryBytes = 0;
    for (const entry of node.entries.values()) {
      entryBytes += ENTRY_OVERHEAD_BYTES + entry.name.byteLength;
    }
    node.entries.clear();
    node.sortedEntries.length = 0;
    this.budget.release(INODE_OVERHEAD_BYTES + linkBytes + entryBytes);
  }

  private requireInode(inode: InodeId): TmpInode {
    const node = this.inodes.get(inode);
    if (!node) throw new VfsErrnoError(Errno.ENOENT, "Inode does not exist");
    return node;
  }

  private requireDirectory(inode: InodeId): TmpInode {
    const node = this.requireInode(inode);
    if (node.kind !== "directory") throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
    return node;
  }

  private formatContentVersion(seq: bigint): string {
    return `${this.incarnationPrefix}:c:${seq.toString(16)}`;
  }

  private formatMetadataVersion(seq: bigint): string {
    return `${this.incarnationPrefix}:m:${seq.toString(16)}`;
  }

  private formatEntryVersion(parent: InodeId, seq: bigint): string {
    return `${this.incarnationPrefix}:e:${parent.toString(16)}:${seq.toString(16)}`;
  }

  private toRecord(node: TmpInode): InodeRecord {
    return {
      ino: node.ino,
      dev: this.devId,
      kind: node.kind,
      mode: node.mode,
      uid: node.uid,
      gid: node.gid,
      nlink: node.nlink,
      size: node.size,
      blocks: BigInt(node.pages.size * (BLOCK_SIZE / 512)),
      atimeNs: node.atimeNs,
      mtimeNs: node.mtimeNs,
      ctimeNs: node.ctimeNs,
      fileIdentity: node.fileIdentity,
      contentVersion: this.formatContentVersion(node.contentSeq),
      metadataVersion: this.formatMetadataVersion(node.metadataSeq),
      dirRevision: node.dirRevision,
      inodeSealed: node.inodeSealed,
      treeSealed: node.treeSealed,
    };
  }
}

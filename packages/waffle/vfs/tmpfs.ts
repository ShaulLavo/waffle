import { bytesToKey, compareBytes, validateEntryName } from "./bytes.js";
import { Errno, VfsErrnoError } from "./errno.js";
import { assertUnsealedDirectory, assertUnsealedForContent } from "./permissions.js";
import {
  BLOCK_SIZE,
  DEFAULT_TMPFS_MAX_BYTES,
  type AppliedMutation,
  type CallerContext,
  type ContentRoot,
  type DirectoryCursor,
  type DirectoryEntry,
  type DirectoryPage,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type LookupResult,
  type NodeKind,
  type ParentLink,
  type PreparedMutation,
  type ReadlinkResult,
  type SyncResult,
  type VolumeId,
} from "./types.js";

const INODE_OVERHEAD_BYTES = 256;
const ENTRY_OVERHEAD_BYTES = 64;
const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE);

/** Aggregate memory budget shared across all tmpfs mounts in one runtime (Spec Section 10.3). */
export class TmpfsBudget {
  private used = 0;

  constructor(readonly maxBytes: number = DEFAULT_TMPFS_MAX_BYTES) {}

  get usedBytes(): number {
    return this.used;
  }

  reserve(bytes: number): void {
    if (bytes <= 0) return;
    if (this.used + bytes > this.maxBytes) {
      throw new VfsErrnoError(Errno.ENOSPC, "tmpfs memory budget exceeded");
    }
    this.used += bytes;
  }

  release(bytes: number): void {
    if (bytes <= 0) return;
    this.used = Math.max(0, this.used - bytes);
  }
}

interface TmpDirEntry {
  readonly name: Uint8Array;
  readonly key: string;
  inode: TmpInode;
  entryVersion: bigint;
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
  // Regular file sparse 4 KiB pages (keyed by page index)
  pages: Map<number, Uint8Array>;
  // Directory children keyed by bytesToKey(name)
  entries: Map<string, TmpDirEntry>;
  // Single parent link for directories (root has undefined)
  dirParent: ParentLink | undefined;
  // Reverse parent links for hardlink alias watch fanout: `${parent}:${nameKey}` -> ParentLink
  parentLinks: Map<string, ParentLink>;
  // Symlink target bytes
  symlinkTarget: Uint8Array | undefined;
}

interface PinnedRevision {
  readonly inode: InodeId;
  readonly size: bigint;
  readonly pages: Map<number, Uint8Array>;
  readonly chargedBytes: number;
}

function nowNs(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}

function parentLinkKey(parent: InodeId, nameKey: string): string {
  return `${parent.toString(16)}:${nameKey}`;
}

export interface TmpfsDriverOptions {
  readonly volumeId?: VolumeId;
  readonly devId?: bigint;
  readonly budget?: TmpfsBudget;
  readonly rootMode?: number;
  readonly uid?: number;
  readonly gid?: number;
}

export class TmpfsDriver implements FilesystemDriver {
  readonly kind = "tmpfs" as const;
  readonly volumeId: VolumeId;
  readonly devId: bigint;
  readonly rootInode: InodeId = 1n;
  readonly readOnlyDriver = false;

  private readonly budget: TmpfsBudget;
  private readonly inodes = new Map<InodeId, TmpInode>();
  private readonly revisions = new Map<bigint, PinnedRevision>();
  private readonly incarnationPrefix: string;
  private nextIno = 2n;
  private mutationSeq = 0n;
  private nextEntrySeq = 1n;
  private nextRevisionToken = 1n;
  private released = false;

  constructor(options: TmpfsDriverOptions = {}) {
    this.volumeId = options.volumeId ?? `tmpfs-${crypto.randomUUID()}`;
    this.devId = options.devId ?? 1n;
    this.budget = options.budget ?? new TmpfsBudget();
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
    const out: Uint8Array[] = [];
    for (let i = 0; i < pageCount; i++) {
      const pageIdx = Number(startPage + BigInt(i));
      const stored = pinned.pages.get(pageIdx);
      out.push(stored ? new Uint8Array(stored) : new Uint8Array(BLOCK_SIZE));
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
    if (into.byteLength === 0 || offset >= node.size) return 0;
    const available = node.size - offset;
    const toRead = available < BigInt(into.byteLength) ? Number(available) : into.byteLength;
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
    const maxItems = Math.max(1, limit);
    const sorted = Array.from(dir.entries.values()).sort((a, b) => compareBytes(a.name, b.name));
    const startIdx = Number(cursor.cookie);
    if (startIdx < 0 || startIdx >= sorted.length) {
      return { entries: [], nextCookie: undefined, done: true };
    }
    const slice = sorted.slice(startIdx, startIdx + maxItems);
    const entries: DirectoryEntry[] = slice.map((item) => ({
      name: new Uint8Array(item.name),
      ino: item.inode.ino,
      kind: item.inode.kind,
    }));
    const nextIdx = startIdx + slice.length;
    const done = nextIdx >= sorted.length;
    return {
      entries,
      nextCookie: done ? undefined : BigInt(nextIdx),
      done,
    };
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
    // Tmpfs sync provides ordering only, never a durable receipt (Spec Section 4).
    const watermark = throughMutation > this.mutationSeq ? this.mutationSeq : throughMutation;
    return { kind: "volatile", throughMutation: watermark };
  }

  async captureRevision(_context: CallerContext, inode: InodeId): Promise<ContentRoot> {
    const node = this.requireInode(inode);
    if (node.kind !== "file") throw new VfsErrnoError(Errno.EINVAL, "Not a regular file");
    const clonedPages = new Map<number, Uint8Array>();
    const charged = node.pages.size * BLOCK_SIZE;
    this.budget.reserve(charged);
    for (const [pageIdx, bytes] of node.pages) {
      clonedPages.set(pageIdx, new Uint8Array(bytes));
    }
    const token = this.nextRevisionToken++;
    node.revisionRefs++;
    this.revisions.set(token, {
      inode: node.ino,
      size: node.size,
      pages: clonedPages,
      chargedBytes: charged,
    });
    return {
      inode: node.ino,
      contentVersion: this.formatContentVersion(node.contentSeq),
      size: node.size,
      revisionToken: token,
    };
  }

  releaseRevision(revision: ContentRoot): void {
    const pinned = this.revisions.get(revision.revisionToken);
    if (!pinned) return;
    this.revisions.delete(revision.revisionToken);
    this.budget.release(pinned.chargedBytes);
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
    if (!node || !node.dirParent) return undefined;
    return { parent: node.dirParent.parent, name: new Uint8Array(node.dirParent.name) };
  }

  async getParentLinks(inode: InodeId): Promise<readonly ParentLink[]> {
    const node = this.inodes.get(inode);
    if (!node) return [];
    return Array.from(node.parentLinks.values(), (link) => ({
      parent: link.parent,
      name: new Uint8Array(link.name),
    }));
  }

  /** Seal an inode against payload, size, mode, uid/gid, and mtime mutations (Spec Section 11.1). */
  sealInode(inode: InodeId): void {
    const node = this.requireInode(inode);
    node.inodeSealed = true;
    node.metadataSeq++;
    node.ctimeNs = nowNs();
  }

  /** Seal a directory tree recursively against namespace edits (Spec Section 11.1). */
  sealTree(inode: InodeId): void {
    const dir = this.requireDirectory(inode);
    dir.treeSealed = true;
    dir.inodeSealed = true;
    for (const entry of dir.entries.values()) {
      if (entry.inode.kind === "directory") this.sealTree(entry.inode.ino);
      else entry.inode.inodeSealed = true;
    }
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    for (const pinned of this.revisions.values()) {
      this.budget.release(pinned.chargedBytes);
    }
    this.revisions.clear();
    for (const node of this.inodes.values()) {
      this.releaseNodeMemory(node);
    }
    this.inodes.clear();
  }

  private applyCreate(tx: Extract<PreparedMutation, { kind: "create" }>): AppliedMutation {
    validateEntryName(tx.name);
    const parent = this.requireDirectory(tx.parent);
    assertUnsealedDirectory(this.toRecord(parent));
    const key = bytesToKey(tx.name);
    const existing = parent.entries.get(key);
    if (existing) {
      if (tx.exclusive) throw new VfsErrnoError(Errno.EEXIST, "Entry already exists");
      return {
        mutationSeq: this.mutationSeq,
        inode: this.toRecord(existing.inode),
        entryVersion: this.formatEntryVersion(tx.parent, existing.entryVersion),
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
    assertUnsealedDirectory(this.toRecord(parent));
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
    assertUnsealedDirectory(this.toRecord(parent));
    const key = bytesToKey(tx.name);
    const existing = parent.entries.get(key);
    if (tx.exclusive && existing) throw new VfsErrnoError(Errno.EEXIST, "Entry already exists");
    if (tx.expectEntry) {
      if (!existing) throw new VfsErrnoError(Errno.ENOENT, "Expected entry missing");
      const currentEntryVer = this.formatEntryVersion(tx.parent, existing.entryVersion);
      if (
        existing.inode.fileIdentity !== tx.expectEntry.file ||
        currentEntryVer !== tx.expectEntry.entry
      ) {
        throw new VfsErrnoError(Errno.ESTALE, "Entry version mismatch");
      }
      if (existing.inode.kind === "directory") {
        throw new VfsErrnoError(Errno.EISDIR, "Cannot replace directory with symlink");
      }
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
    assertUnsealedDirectory(this.toRecord(parent));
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

  private applyUnlink(tx: Extract<PreparedMutation, { kind: "unlink" }>): AppliedMutation {
    validateEntryName(tx.name);
    const parent = this.requireDirectory(tx.parent);
    assertUnsealedDirectory(this.toRecord(parent));
    const entry = parent.entries.get(bytesToKey(tx.name));
    if (!entry) return { mutationSeq: this.mutationSeq, removed: false };
    if (entry.inode.kind === "directory") {
      throw new VfsErrnoError(Errno.EISDIR, "Cannot unlink a directory");
    }
    if (
      tx.expectEntry &&
      this.formatEntryVersion(tx.parent, entry.entryVersion) !== tx.expectEntry
    ) {
      throw new VfsErrnoError(Errno.ESTALE, "Entry version mismatch");
    }
    if (tx.expectFile && entry.inode.fileIdentity !== tx.expectFile) {
      throw new VfsErrnoError(Errno.ESTALE, "File identity mismatch");
    }
    const target = entry.inode;
    this.detachEntry(parent, entry);
    this.mutationSeq++;
    return { mutationSeq: this.mutationSeq, inode: this.toRecord(target), removed: true };
  }

  private applyRmdir(tx: Extract<PreparedMutation, { kind: "rmdir" }>): AppliedMutation {
    validateEntryName(tx.name);
    const parent = this.requireDirectory(tx.parent);
    assertUnsealedDirectory(this.toRecord(parent));
    const entry = parent.entries.get(bytesToKey(tx.name));
    if (!entry) throw new VfsErrnoError(Errno.ENOENT, "Directory does not exist");
    const target = entry.inode;
    if (target.kind !== "directory") throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
    if (target.entries.size > 0) throw new VfsErrnoError(Errno.ENOTEMPTY, "Directory not empty");
    this.detachEntry(parent, entry);
    this.mutationSeq++;
    return { mutationSeq: this.mutationSeq, inode: this.toRecord(target), removed: true };
  }

  private applyRename(tx: Extract<PreparedMutation, { kind: "rename" }>): AppliedMutation {
    validateEntryName(tx.fromName);
    validateEntryName(tx.toName);
    const fromParent = this.requireDirectory(tx.fromParent);
    const toParent = this.requireDirectory(tx.toParent);
    assertUnsealedDirectory(this.toRecord(fromParent));
    assertUnsealedDirectory(this.toRecord(toParent));
    const fromKey = bytesToKey(tx.fromName);
    const toKey = bytesToKey(tx.toName);
    const srcEntry = fromParent.entries.get(fromKey);
    if (!srcEntry) throw new VfsErrnoError(Errno.ENOENT, "Source entry does not exist");
    const dstEntry = toParent.entries.get(toKey);

    if (tx.exchange) return this.applyRenameExchange(fromParent, toParent, srcEntry, dstEntry);
    if (dstEntry && tx.noReplace) throw new VfsErrnoError(Errno.EEXIST, "Destination exists");
    if (fromParent === toParent && fromKey === toKey) {
      return { mutationSeq: this.mutationSeq, inode: this.toRecord(srcEntry.inode) };
    }
    if (dstEntry && dstEntry.inode === srcEntry.inode) {
      return { mutationSeq: this.mutationSeq, inode: this.toRecord(srcEntry.inode) };
    }
    this.validateRenameTargets(srcEntry.inode, toParent, dstEntry?.inode);
    const replacedRecord = dstEntry ? this.toRecord(dstEntry.inode) : undefined;
    const toNameCopy = new Uint8Array(tx.toName);
    const extraNameBytes = Math.max(0, toNameCopy.byteLength - srcEntry.name.byteLength);
    if (extraNameBytes > 0) this.budget.reserve(extraNameBytes);

    if (dstEntry) this.detachEntry(toParent, dstEntry);
    this.moveEntry(fromParent, srcEntry, toParent, toKey, toNameCopy);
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
    if (!dstEntry) throw new VfsErrnoError(Errno.ENOENT, "Exchange destination does not exist");
    if (srcEntry === dstEntry) {
      return { mutationSeq: this.mutationSeq, inode: this.toRecord(srcEntry.inode) };
    }
    if (srcEntry.inode.kind === "directory" && this.isAncestor(srcEntry.inode, toParent)) {
      throw new VfsErrnoError(Errno.EINVAL, "Cannot move directory inside itself");
    }
    if (dstEntry.inode.kind === "directory" && this.isAncestor(dstEntry.inode, fromParent)) {
      throw new VfsErrnoError(Errno.EINVAL, "Cannot move directory inside itself");
    }
    const srcNode = srcEntry.inode;
    const dstNode = dstEntry.inode;
    const now = nowNs();
    srcNode.parentLinks.delete(parentLinkKey(fromParent.ino, srcEntry.key));
    dstNode.parentLinks.delete(parentLinkKey(toParent.ino, dstEntry.key));
    srcEntry.inode = dstNode;
    srcEntry.entryVersion = this.nextEntrySeq++;
    dstEntry.inode = srcNode;
    dstEntry.entryVersion = this.nextEntrySeq++;
    dstNode.parentLinks.set(parentLinkKey(fromParent.ino, srcEntry.key), {
      parent: fromParent.ino,
      name: srcEntry.name,
    });
    srcNode.parentLinks.set(parentLinkKey(toParent.ino, dstEntry.key), {
      parent: toParent.ino,
      name: dstEntry.name,
    });
    if (srcNode.kind === "directory")
      srcNode.dirParent = { parent: toParent.ino, name: dstEntry.name };
    if (dstNode.kind === "directory")
      dstNode.dirParent = { parent: fromParent.ino, name: srcEntry.name };
    this.adjustExchangeDirNlinks(fromParent, toParent, srcNode.kind, dstNode.kind);
    fromParent.dirRevision++;
    toParent.dirRevision++;
    fromParent.mtimeNs = now;
    toParent.mtimeNs = now;
    srcNode.ctimeNs = now;
    dstNode.ctimeNs = now;
    this.mutationSeq++;
    return {
      mutationSeq: this.mutationSeq,
      inode: this.toRecord(srcNode),
      replacedInode: this.toRecord(dstNode),
    };
  }

  private adjustExchangeDirNlinks(
    fromParent: TmpInode,
    toParent: TmpInode,
    srcKind: NodeKind,
    dstKind: NodeKind,
  ): void {
    if (fromParent === toParent) return;
    if (srcKind === "directory" && dstKind !== "directory") {
      fromParent.nlink--;
      toParent.nlink++;
    } else if (srcKind !== "directory" && dstKind === "directory") {
      fromParent.nlink++;
      toParent.nlink--;
    }
  }

  private validateRenameTargets(
    srcNode: TmpInode,
    toParent: TmpInode,
    dstNode: TmpInode | undefined,
  ): void {
    if (srcNode.kind === "directory" && this.isAncestor(srcNode, toParent)) {
      throw new VfsErrnoError(Errno.EINVAL, "Cannot move directory into its own subtree");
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

  private isAncestor(candidate: TmpInode, desc: TmpInode): boolean {
    let cur: TmpInode | undefined = desc;
    while (cur) {
      if (cur === candidate) return true;
      cur = cur.dirParent ? this.inodes.get(cur.dirParent.parent) : undefined;
    }
    return false;
  }

  private moveEntry(
    fromParent: TmpInode,
    srcEntry: TmpDirEntry,
    toParent: TmpInode,
    toKey: string,
    toName: Uint8Array,
  ): void {
    const node = srcEntry.inode;
    const now = nowNs();
    fromParent.entries.delete(srcEntry.key);
    node.parentLinks.delete(parentLinkKey(fromParent.ino, srcEntry.key));
    if (srcEntry.name.byteLength > toName.byteLength) {
      this.budget.release(srcEntry.name.byteLength - toName.byteLength);
    }
    const nextEntry: TmpDirEntry = {
      name: toName,
      key: toKey,
      inode: node,
      entryVersion: this.nextEntrySeq++,
    };
    toParent.entries.set(toKey, nextEntry);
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
    fromParent.dirRevision++;
    toParent.dirRevision++;
    fromParent.mtimeNs = now;
    fromParent.ctimeNs = now;
    toParent.mtimeNs = now;
    toParent.ctimeNs = now;
    node.ctimeNs = now;
    node.metadataSeq++;
  }

  private applyWrite(tx: Extract<PreparedMutation, { kind: "write" }>): AppliedMutation {
    const node = this.requireInode(tx.inode);
    if (node.kind === "directory") throw new VfsErrnoError(Errno.EISDIR, "Is a directory");
    assertUnsealedForContent(this.toRecord(node));
    const startOffset = tx.append ? node.size : tx.offset;
    if (startOffset < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative write offset");
    const len = tx.bytes.byteLength;
    if (len === 0) {
      return {
        mutationSeq: this.mutationSeq,
        inode: this.toRecord(node),
        bytesWritten: 0,
        newOffset: startOffset,
      };
    }
    const endOffset = startOffset + BigInt(len);
    const firstPage = Number(startOffset / BLOCK_SIZE_BIG);
    const lastPage = Number((endOffset - 1n) / BLOCK_SIZE_BIG);
    let newPages = 0;
    for (let p = firstPage; p <= lastPage; p++) {
      if (!node.pages.has(p)) newPages++;
    }
    this.budget.reserve(newPages * BLOCK_SIZE);
    writeSparsePages(node.pages, startOffset, tx.bytes);
    if (endOffset > node.size) node.size = endOffset;
    const now = nowNs();
    node.mtimeNs = now;
    node.ctimeNs = now;
    node.contentSeq++;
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
    if (tx.size < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative truncate size");
    if (tx.size < node.size) {
      const keepPages = tx.size === 0n ? 0 : Number((tx.size - 1n) / BLOCK_SIZE_BIG) + 1;
      for (const pageIdx of Array.from(node.pages.keys())) {
        if (pageIdx < keepPages) continue;
        node.pages.delete(pageIdx);
        this.budget.release(BLOCK_SIZE);
      }
      const tailOffset = Number(tx.size % BLOCK_SIZE_BIG);
      if (tailOffset > 0) {
        const lastPage = node.pages.get(keepPages - 1);
        if (lastPage) lastPage.fill(0, tailOffset);
      }
    }
    node.size = tx.size;
    const now = nowNs();
    node.mtimeNs = now;
    node.ctimeNs = now;
    node.contentSeq++;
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
      nlink: kind === "directory" ? 1n : 0n, // attachEntry adds +1 link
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
    parent.entries.set(key, { name, key, inode: child, entryVersion: seq });
    parent.dirRevision++;
    parent.mtimeNs = now;
    parent.ctimeNs = now;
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
    parent.dirRevision++;
    parent.mtimeNs = now;
    parent.ctimeNs = now;
    this.budget.release(ENTRY_OVERHEAD_BYTES + entry.name.byteLength);
    child.parentLinks.delete(parentLinkKey(parent.ino, entry.key));
    if (child.kind === "directory") {
      child.dirParent = undefined;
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

  private releaseNodeMemory(node: TmpInode): void {
    const dataBytes = node.pages.size * BLOCK_SIZE;
    const linkBytes = node.symlinkTarget ? node.symlinkTarget.byteLength : 0;
    let entryBytes = 0;
    for (const entry of node.entries.values()) {
      entryBytes += ENTRY_OVERHEAD_BYTES + entry.name.byteLength;
    }
    node.pages.clear();
    node.entries.clear();
    this.budget.release(INODE_OVERHEAD_BYTES + dataBytes + linkBytes + entryBytes);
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

function readSparsePages(
  pages: ReadonlyMap<number, Uint8Array>,
  offset: bigint,
  into: Uint8Array,
  length: number,
): void {
  let written = 0;
  let pos = offset;
  while (written < length) {
    const pageIdx = Number(pos / BLOCK_SIZE_BIG);
    const pageOff = Number(pos % BLOCK_SIZE_BIG);
    const chunk = Math.min(length - written, BLOCK_SIZE - pageOff);
    const page = pages.get(pageIdx);
    if (page) into.set(page.subarray(pageOff, pageOff + chunk), written);
    else into.fill(0, written, written + chunk);
    written += chunk;
    pos += BigInt(chunk);
  }
}

function writeSparsePages(pages: Map<number, Uint8Array>, offset: bigint, src: Uint8Array): void {
  let readPos = 0;
  let pos = offset;
  while (readPos < src.byteLength) {
    const pageIdx = Number(pos / BLOCK_SIZE_BIG);
    const pageOff = Number(pos % BLOCK_SIZE_BIG);
    const chunk = Math.min(src.byteLength - readPos, BLOCK_SIZE - pageOff);
    let page = pages.get(pageIdx);
    if (!page) {
      page = new Uint8Array(BLOCK_SIZE);
      pages.set(pageIdx, page);
    }
    page.set(src.subarray(readPos, readPos + chunk), pageOff);
    readPos += chunk;
    pos += BigInt(chunk);
  }
}

import { bytesEqual, validateEntryName } from "../bytes.js";
import { Errno, VfsErrnoError } from "../errno.js";
import { isDirectoryAncestor } from "../parent-chain.js";
import { assertUnsealedDirectory, assertUnsealedForContent } from "../permissions.js";
import {
  MutationKind,
  BLOCK_SIZE,
  MAX_FILE_SIZE,
  type AppliedMutation,
  type CommitReceipt,
  type EntryVersion,
  type InodeId,
  type InodeRecord,
  type ParentLink,
  type PreparedMutation,
} from "../types.js";
import type { BTreeEntry, CowBTree } from "./btree.js";
import {
  INLINE_DATA_MAX_BYTES,
  assertSymlinkTargetFits,
  decodeDirEntry,
  decodeFileBlock,
  encodeDirEntry,
  encodeFileBlock,
  type DiskInode,
} from "./codec.js";
import type { PhysicalRef } from "./format.js";
import {
  decodeFileBlockPage,
  encodeDirEntryKey,
  encodeDirEntryPrefix,
  encodeFileBlockKey,
  encodeFileBlockPrefix,
  encodeReverseLinkKey,
} from "./keys.js";
import type { DiskDirEntryOps } from "./read-helpers.js";
import type { DiskfsRoots } from "./root-record.js";
import { NodeKinds } from "../../core/node-kinds.js";

const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE);

export interface DiskfsMutationHost extends DiskDirEntryOps {
  readonly btree: CowBTree;
  readonly roots: DiskfsRoots;
  allocIno(): bigint;
  allocIncarnation(): bigint;
  allocEntrySeq(): bigint;
  nextContentVersion(current?: bigint): bigint;
  nextMetadataVersion(current?: bigint): bigint;
  nextMutationSeq(): bigint;
  currentMutationSeq(): bigint;
  readonly writeWatermark: Promise<CommitReceipt>;
  markDirty(): void;
  requireInode(ino: InodeId): Promise<DiskInode>;
  requireDirectory(ino: InodeId): Promise<DiskInode>;
  putInode(node: DiskInode): Promise<void>;
  /** Drop the link a repointed entry gave `ino`; reclaim or orphan it at zero links. */
  releaseEntryTarget(parent: InodeId, ino: InodeId): Promise<DiskInode>;
  allocateDataBlock(bytes: Uint8Array, owned?: boolean): Promise<PhysicalRef>;
  readDataBlock(ref: PhysicalRef): Promise<Uint8Array>;
  getDirectoryParent(ino: InodeId): Promise<ParentLink | undefined>;
  assertFullEntryVersion(
    parentIno: InodeId,
    existingRaw: Uint8Array | undefined,
    expected: EntryVersion,
  ): Promise<void>;
  formatContentVersion(seq: bigint): string;
  formatMetadataVersion(seq: bigint): string;
  formatEntryVersion(parent: InodeId, seq: bigint): string;
  toRecord(node: DiskInode): InodeRecord;
}

function nowNs(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}

function assertValidRange(offset: bigint, length: bigint): bigint {
  if (offset < 0n || length < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative file offset");
  const end = offset + length;
  if (end > MAX_FILE_SIZE) throw new VfsErrnoError(Errno.EFBIG, "File offset exceeds maximum size");
  return end;
}

export async function applyDiskfsMutation(
  host: DiskfsMutationHost,
  tx: PreparedMutation,
): Promise<AppliedMutation> {
  switch (tx.kind) {
    case MutationKind.CREATE:
      return applyCreate(host, tx);
    case MutationKind.SYMLINK:
      return applySymlink(host, tx);
    case MutationKind.LINK:
      return applyLink(host, tx);
    case MutationKind.UNLINK:
      return applyUnlink(host, tx);
    case MutationKind.RMDIR:
      return applyRmdir(host, tx);
    case MutationKind.RENAME:
      return applyRename(host, tx);
    case MutationKind.WRITE:
      return applyWrite(host, tx);
    case MutationKind.TRUNCATE:
      return applyTruncate(host, tx);
    case MutationKind.CHMOD:
      return applyChmod(host, tx);
    case MutationKind.SET_TIMES:
      return applySetTimes(host, tx);
    case MutationKind.REPLACE_SYMLINK:
      return applyReplaceSymlink(host, tx);
  }
}

async function applyCreate(
  host: DiskfsMutationHost,
  tx: Extract<PreparedMutation, { kind: typeof MutationKind.CREATE }>,
): Promise<AppliedMutation> {
  validateEntryName(tx.name);
  const parent = await host.requireDirectory(tx.parent);
  if (parent.nlink === 0n) throw new VfsErrnoError(Errno.ENOENT, "Unlinked directory");
  assertUnsealedDirectory(host.toRecord(parent));
  if (tx.expectParentRevision !== undefined && parent.dirRevision !== tx.expectParentRevision) {
    throw new VfsErrnoError(Errno.ESTALE, "Parent directory changed concurrently");
  }
  const existingRaw = await host.btree.get(
    host.roots.dirEntries,
    encodeDirEntryKey(tx.parent, tx.name),
  );
  if (existingRaw) {
    if (tx.exclusive) throw new VfsErrnoError(Errno.EEXIST, "Entry already exists");
    const entry = decodeDirEntry(existingRaw);
    const node = await host.requireInode(entry.targetIno);
    return {
      mutationSeq: host.currentMutationSeq(),
      inode: host.toRecord(node),
      entryVersion: host.formatEntryVersion(tx.parent, entry.entryVersion),
      noMutation: true,
    };
  }
  const now = nowNs();
  const node: DiskInode = {
    ino: host.allocIno(),
    generation: host.allocIncarnation(),
    kind: tx.nodeKind,
    mode: tx.mode & 0o7777,
    uid: tx.uid,
    gid: tx.gid,
    nlink: tx.nodeKind === NodeKinds.DIRECTORY ? 2n : 1n,
    size: 0n,
    blocks: 0n,
    atimeNs: now,
    mtimeNs: now,
    ctimeNs: now,
    contentVersion: host.nextContentVersion(),
    metadataVersion: host.nextMetadataVersion(),
    dirRevision: 1n,
    inodeSealed: false,
    treeSealed: false,
    ...(tx.nodeKind === NodeKinds.FILE ? { inlineData: new Uint8Array(0) } : {}),
  };
  await host.putInode(node);
  const entrySeq = await host.attachEntry(parent, tx.name, node);
  const seq = host.nextMutationSeq();
  host.markDirty();
  return {
    mutationSeq: seq,
    inode: host.toRecord(node),
    entryVersion: host.formatEntryVersion(tx.parent, entrySeq),
  };
}

function makeSymlinkInode(
  host: DiskfsMutationHost,
  target: Uint8Array,
  uid: number,
  gid: number,
): DiskInode {
  const now = nowNs();
  const copy = new Uint8Array(target);
  return {
    ino: host.allocIno(),
    generation: host.allocIncarnation(),
    kind: NodeKinds.SYMLINK,
    mode: 0o777,
    uid,
    gid,
    nlink: 1n,
    size: BigInt(copy.byteLength),
    blocks: 0n,
    atimeNs: now,
    mtimeNs: now,
    ctimeNs: now,
    contentVersion: host.nextContentVersion(),
    metadataVersion: host.nextMetadataVersion(),
    dirRevision: 1n,
    inodeSealed: false,
    treeSealed: false,
    inlineData: copy,
  };
}

async function insertNewDirEntry(
  host: DiskfsMutationHost,
  parentIno: InodeId,
  name: Uint8Array,
  prepareNode: () => Promise<DiskInode>,
): Promise<AppliedMutation> {
  validateEntryName(name);
  const parent = await host.requireDirectory(parentIno);
  if (parent.nlink === 0n) throw new VfsErrnoError(Errno.ENOENT, "Unlinked directory");
  assertUnsealedDirectory(host.toRecord(parent));
  const existingRaw = await host.btree.get(
    host.roots.dirEntries,
    encodeDirEntryKey(parentIno, name),
  );
  if (existingRaw) throw new VfsErrnoError(Errno.EEXIST, "Entry already exists");
  const node = await prepareNode();
  await host.putInode(node);
  const entrySeq = await host.attachEntry(parent, name, node);
  const seq = host.nextMutationSeq();
  host.markDirty();
  return {
    mutationSeq: seq,
    inode: host.toRecord(node),
    entryVersion: host.formatEntryVersion(parentIno, entrySeq),
  };
}

async function applySymlink(
  host: DiskfsMutationHost,
  tx: Extract<PreparedMutation, { kind: typeof MutationKind.SYMLINK }>,
): Promise<AppliedMutation> {
  assertSymlinkTargetFits(tx.target);
  return insertNewDirEntry(host, tx.parent, tx.name, async () =>
    makeSymlinkInode(host, tx.target, tx.uid, tx.gid),
  );
}

async function applyReplaceSymlink(
  host: DiskfsMutationHost,
  tx: Extract<PreparedMutation, { kind: typeof MutationKind.REPLACE_SYMLINK }>,
): Promise<AppliedMutation> {
  validateEntryName(tx.name);
  assertSymlinkTargetFits(tx.target);
  const parent = await host.requireDirectory(tx.parent);
  if (parent.nlink === 0n) throw new VfsErrnoError(Errno.ENOENT, "Unlinked directory");
  assertUnsealedDirectory(host.toRecord(parent));
  const existingRaw = await host.btree.get(
    host.roots.dirEntries,
    encodeDirEntryKey(tx.parent, tx.name),
  );
  if (tx.exclusive && existingRaw) throw new VfsErrnoError(Errno.EEXIST, "Entry already exists");
  if (tx.expectEntry) await host.assertFullEntryVersion(tx.parent, existingRaw, tx.expectEntry);
  const existing = existingRaw ? decodeDirEntry(existingRaw) : undefined;
  if (existing?.kind === NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot replace directory with symlink");
  }
  const node = makeSymlinkInode(host, tx.target, tx.uid, tx.gid);
  await host.putInode(node);
  const installed = existing
    ? await host.replaceEntry(parent, tx.name, existing.targetIno, node)
    : { entrySeq: await host.attachEntry(parent, tx.name, node), replaced: undefined };
  const seq = host.nextMutationSeq();
  host.markDirty();
  return {
    mutationSeq: seq,
    inode: host.toRecord(node),
    entryVersion: host.formatEntryVersion(tx.parent, installed.entrySeq),
    replacedInode: installed.replaced && host.toRecord(installed.replaced),
  };
}

async function applyLink(
  host: DiskfsMutationHost,
  tx: Extract<PreparedMutation, { kind: typeof MutationKind.LINK }>,
): Promise<AppliedMutation> {
  return insertNewDirEntry(host, tx.parent, tx.name, async () => {
    const target = await host.requireInode(tx.targetIno);
    if (target.kind === NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.EPERM, "Directory hardlinks are forbidden");
    }
    target.nlink++;
    target.ctimeNs = nowNs();
    target.metadataVersion = host.nextMetadataVersion(target.metadataVersion);
    return target;
  });
}

async function applyUnlink(
  host: DiskfsMutationHost,
  tx: Extract<PreparedMutation, { kind: typeof MutationKind.UNLINK }>,
): Promise<AppliedMutation> {
  validateEntryName(tx.name);
  const parent = await host.requireDirectory(tx.parent);
  assertUnsealedDirectory(host.toRecord(parent));
  const existingRaw = await host.btree.get(
    host.roots.dirEntries,
    encodeDirEntryKey(tx.parent, tx.name),
  );
  if (!existingRaw) {
    if (tx.expectEntry || tx.expectTargetIno !== undefined) {
      throw new VfsErrnoError(Errno.ESTALE, "Expected entry missing");
    }
    return { mutationSeq: host.currentMutationSeq(), removed: false, noMutation: true };
  }
  const entry = decodeDirEntry(existingRaw);
  if (tx.expectTargetIno !== undefined && entry.targetIno !== tx.expectTargetIno) {
    throw new VfsErrnoError(Errno.ESTALE, "Target entry replaced concurrently");
  }
  if (entry.kind === NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot unlink a directory");
  }
  if (tx.expectEntry) await host.assertFullEntryVersion(tx.parent, existingRaw, tx.expectEntry);
  const child = await host.detachEntry(parent, tx.name, entry.targetIno);
  const seq = host.nextMutationSeq();
  host.markDirty();
  return { mutationSeq: seq, inode: host.toRecord(child), removed: true };
}

async function applyRmdir(
  host: DiskfsMutationHost,
  tx: Extract<PreparedMutation, { kind: typeof MutationKind.RMDIR }>,
): Promise<AppliedMutation> {
  validateEntryName(tx.name);
  const parent = await host.requireDirectory(tx.parent);
  assertUnsealedDirectory(host.toRecord(parent));
  const existingRaw = await host.btree.get(
    host.roots.dirEntries,
    encodeDirEntryKey(tx.parent, tx.name),
  );
  if (!existingRaw) throw new VfsErrnoError(Errno.ENOENT, "Directory does not exist");
  const entry = decodeDirEntry(existingRaw);
  if (tx.expectTargetIno !== undefined && entry.targetIno !== tx.expectTargetIno) {
    throw new VfsErrnoError(Errno.ESTALE, "Target directory replaced concurrently");
  }
  if (entry.kind !== NodeKinds.DIRECTORY) throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
  const childEntries = await host.btree.scanPrefix(
    host.roots.dirEntries,
    encodeDirEntryPrefix(entry.targetIno),
    undefined,
    1,
  );
  if (childEntries.length > 0) {
    throw new VfsErrnoError(Errno.ENOTEMPTY, "Directory not empty");
  }
  const child = await host.detachEntry(parent, tx.name, entry.targetIno);
  const seq = host.nextMutationSeq();
  host.markDirty();
  return { mutationSeq: seq, inode: host.toRecord(child), removed: true };
}

async function applyRename(
  host: DiskfsMutationHost,
  tx: Extract<PreparedMutation, { kind: typeof MutationKind.RENAME }>,
): Promise<AppliedMutation> {
  validateEntryName(tx.fromName);
  validateEntryName(tx.toName);
  const fromParent = await host.requireDirectory(tx.fromParent);
  const toParent =
    tx.toParent === tx.fromParent ? fromParent : await host.requireDirectory(tx.toParent);
  if (toParent.nlink === 0n) throw new VfsErrnoError(Errno.ENOENT, "Destination dir unlinked");
  assertUnsealedDirectory(host.toRecord(fromParent));
  assertUnsealedDirectory(host.toRecord(toParent));

  const srcRaw = await host.btree.get(
    host.roots.dirEntries,
    encodeDirEntryKey(tx.fromParent, tx.fromName),
  );
  if (!srcRaw) throw new VfsErrnoError(Errno.ENOENT, "Source entry does not exist");
  const srcEntry = decodeDirEntry(srcRaw);
  const dstRaw = await host.btree.get(
    host.roots.dirEntries,
    encodeDirEntryKey(tx.toParent, tx.toName),
  );
  const dstEntry = dstRaw ? decodeDirEntry(dstRaw) : undefined;
  if (tx.noReplace && dstEntry) throw new VfsErrnoError(Errno.EEXIST, "Destination exists");
  if (tx.exchange) {
    if (!dstEntry) throw new VfsErrnoError(Errno.ENOENT, "Exchange requires both entries");
    if (fromParent.ino === toParent.ino && bytesEqual(tx.fromName, tx.toName)) {
      const node = await host.requireInode(srcEntry.targetIno);
      return {
        mutationSeq: host.currentMutationSeq(),
        inode: host.toRecord(node),
        noMutation: true,
      };
    }
    return applyRenameExchange(
      host,
      fromParent,
      tx.fromName,
      srcEntry.targetIno,
      toParent,
      tx.toName,
      dstEntry.targetIno,
    );
  }
  if (dstEntry && dstEntry.targetIno === srcEntry.targetIno) {
    const node = await host.requireInode(srcEntry.targetIno);
    return { mutationSeq: host.currentMutationSeq(), inode: host.toRecord(node), noMutation: true };
  }
  const srcNode = await host.requireInode(srcEntry.targetIno);
  if (
    srcNode.kind === NodeKinds.DIRECTORY &&
    (await isDirectoryAncestor(host, srcNode.ino, toParent.ino))
  ) {
    throw new VfsErrnoError(Errno.EINVAL, "Cannot move directory into its own descendant");
  }
  if (dstEntry) await assertRenameDestReplaceable(host, srcNode, dstEntry);

  const now = nowNs();
  // Install the destination before removing the source. Over an existing entry that is one put, as
  // in Linux's `d_move`, so a concurrent lookup sees the old target or the new one, never ENOENT.
  host.roots.dirEntries = await host.btree.put(
    host.roots.dirEntries,
    encodeDirEntryKey(toParent.ino, tx.toName),
    encodeDirEntry({
      targetIno: srcNode.ino,
      entryVersion: host.allocEntrySeq(),
      kind: srcNode.kind,
    }),
  );
  if (dstEntry) {
    host.roots.reverseLinks = await host.btree.delete(
      host.roots.reverseLinks,
      encodeReverseLinkKey(dstEntry.targetIno, toParent.ino, tx.toName),
    );
  }
  host.roots.reverseLinks = await host.btree.put(
    host.roots.reverseLinks,
    encodeReverseLinkKey(srcNode.ino, toParent.ino, tx.toName),
    new Uint8Array(0),
  );
  host.roots.dirEntries = await host.btree.delete(
    host.roots.dirEntries,
    encodeDirEntryKey(fromParent.ino, tx.fromName),
  );
  host.roots.reverseLinks = await host.btree.delete(
    host.roots.reverseLinks,
    encodeReverseLinkKey(srcNode.ino, fromParent.ino, tx.fromName),
  );

  if (srcNode.kind === NodeKinds.DIRECTORY && fromParent.ino !== toParent.ino) {
    fromParent.nlink = fromParent.nlink > 0n ? fromParent.nlink - 1n : 0n;
    toParent.nlink++;
  }
  if (dstEntry?.kind === NodeKinds.DIRECTORY && toParent.nlink > 0n) toParent.nlink--;
  const replaced = dstEntry
    ? await host.releaseEntryTarget(toParent.ino, dstEntry.targetIno)
    : undefined;
  await touchParentsAndNode(host, fromParent, toParent, srcNode, now);
  const seq = host.nextMutationSeq();
  host.markDirty();
  return {
    mutationSeq: seq,
    inode: host.toRecord(srcNode),
    replacedInode: replaced && host.toRecord(replaced),
  };
}

async function assertRenameDestReplaceable(
  host: DiskfsMutationHost,
  srcNode: DiskInode,
  dstEntry: { readonly targetIno: bigint; readonly kind: DiskInode["kind"] },
): Promise<void> {
  if (srcNode.kind === NodeKinds.DIRECTORY && dstEntry.kind !== NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Cannot replace non-directory with directory");
  }
  if (srcNode.kind !== NodeKinds.DIRECTORY && dstEntry.kind === NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot replace directory with non-directory");
  }
  if (dstEntry.kind !== NodeKinds.DIRECTORY) return;
  const dstKids = await host.btree.scanPrefix(
    host.roots.dirEntries,
    encodeDirEntryPrefix(dstEntry.targetIno),
    undefined,
    1,
  );
  if (dstKids.length > 0) {
    throw new VfsErrnoError(Errno.ENOTEMPTY, "Destination directory not empty");
  }
}

async function applyRenameExchange(
  host: DiskfsMutationHost,
  fromParent: DiskInode,
  fromName: Uint8Array,
  srcIno: InodeId,
  toParent: DiskInode,
  toName: Uint8Array,
  dstIno: InodeId,
): Promise<AppliedMutation> {
  const srcNode = await host.requireInode(srcIno);
  const dstNode = await host.requireInode(dstIno);
  if (
    srcNode.kind === NodeKinds.DIRECTORY &&
    (await isDirectoryAncestor(host, srcNode.ino, toParent.ino))
  ) {
    throw new VfsErrnoError(Errno.EINVAL, "Cannot move directory into itself");
  }
  if (
    dstNode.kind === NodeKinds.DIRECTORY &&
    (await isDirectoryAncestor(host, dstNode.ino, fromParent.ino))
  ) {
    throw new VfsErrnoError(Errno.EINVAL, "Cannot move directory into itself");
  }
  const now = nowNs();
  host.roots.reverseLinks = await host.btree.delete(
    host.roots.reverseLinks,
    encodeReverseLinkKey(srcIno, fromParent.ino, fromName),
  );
  host.roots.reverseLinks = await host.btree.delete(
    host.roots.reverseLinks,
    encodeReverseLinkKey(dstIno, toParent.ino, toName),
  );
  host.roots.dirEntries = await host.btree.put(
    host.roots.dirEntries,
    encodeDirEntryKey(fromParent.ino, fromName),
    encodeDirEntry({
      targetIno: dstNode.ino,
      entryVersion: host.allocEntrySeq(),
      kind: dstNode.kind,
    }),
  );
  host.roots.dirEntries = await host.btree.put(
    host.roots.dirEntries,
    encodeDirEntryKey(toParent.ino, toName),
    encodeDirEntry({
      targetIno: srcNode.ino,
      entryVersion: host.allocEntrySeq(),
      kind: srcNode.kind,
    }),
  );
  host.roots.reverseLinks = await host.btree.put(
    host.roots.reverseLinks,
    encodeReverseLinkKey(dstIno, fromParent.ino, fromName),
    new Uint8Array(0),
  );
  host.roots.reverseLinks = await host.btree.put(
    host.roots.reverseLinks,
    encodeReverseLinkKey(srcIno, toParent.ino, toName),
    new Uint8Array(0),
  );
  if (fromParent.ino !== toParent.ino) {
    if (srcNode.kind === NodeKinds.DIRECTORY) {
      fromParent.nlink--;
      toParent.nlink++;
    }
    if (dstNode.kind === NodeKinds.DIRECTORY) {
      toParent.nlink--;
      fromParent.nlink++;
    }
  }
  await touchParentsAndNode(host, fromParent, toParent, srcNode, now);
  dstNode.ctimeNs = now;
  dstNode.metadataVersion = host.nextMetadataVersion(dstNode.metadataVersion);
  await host.putInode(dstNode);
  const seq = host.nextMutationSeq();
  host.markDirty();
  return {
    mutationSeq: seq,
    inode: host.toRecord(srcNode),
    exchangedInode: host.toRecord(dstNode),
  };
}

async function touchParentsAndNode(
  host: DiskfsMutationHost,
  fromParent: DiskInode,
  toParent: DiskInode,
  node: DiskInode,
  now: bigint,
): Promise<void> {
  fromParent.dirRevision++;
  fromParent.metadataVersion = host.nextMetadataVersion(fromParent.metadataVersion);
  fromParent.mtimeNs = now;
  fromParent.ctimeNs = now;
  await host.putInode(fromParent);
  if (toParent.ino !== fromParent.ino) {
    toParent.dirRevision++;
    toParent.metadataVersion = host.nextMetadataVersion(toParent.metadataVersion);
    toParent.mtimeNs = now;
    toParent.ctimeNs = now;
    await host.putInode(toParent);
  }
  node.ctimeNs = now;
  node.metadataVersion = host.nextMetadataVersion(node.metadataVersion);
  await host.putInode(node);
}

async function applyWrite(
  host: DiskfsMutationHost,
  tx: Extract<PreparedMutation, { kind: typeof MutationKind.WRITE }>,
): Promise<AppliedMutation> {
  const node = await host.requireInode(tx.inode);
  if (node.kind === NodeKinds.DIRECTORY) throw new VfsErrnoError(Errno.EISDIR, "Is a directory");
  assertUnsealedForContent(host.toRecord(node));
  const startOffset = tx.append ? node.size : tx.offset;
  const len = tx.bytes.byteLength;
  const endOffset = assertValidRange(startOffset, BigInt(len));
  if (len === 0) {
    return {
      mutationSeq: host.currentMutationSeq(),
      inode: host.toRecord(node),
      bytesWritten: 0,
      newOffset: startOffset,
      noMutation: true,
    };
  }
  const newSize = endOffset > node.size ? endOffset : node.size;
  if (node.inlineData !== undefined && newSize <= BigInt(INLINE_DATA_MAX_BYTES)) {
    const buf = new Uint8Array(Number(newSize));
    buf.set(node.inlineData, 0);
    buf.set(tx.bytes, Number(startOffset));
    node.inlineData = buf;
  } else {
    if (node.inlineData !== undefined) await promoteInlineToBlock(host, node);
    await writeBlocksForRange(host, node, startOffset, tx.bytes);
  }
  node.size = newSize;
  const now = nowNs();
  node.mtimeNs = now;
  node.ctimeNs = now;
  node.contentVersion = host.nextContentVersion(node.contentVersion);
  node.metadataVersion = host.nextMetadataVersion(node.metadataVersion);
  delete node.verifiedDigest;
  await host.putInode(node);
  const seq = host.nextMutationSeq();
  host.markDirty();
  return {
    mutationSeq: seq,
    writeWatermark: host.writeWatermark,
    inode: host.toRecord(node),
    bytesWritten: len,
    newOffset: endOffset,
  };
}

async function promoteInlineToBlock(host: DiskfsMutationHost, node: DiskInode): Promise<void> {
  const inline = node.inlineData;
  node.inlineData = undefined;
  if (!inline || inline.byteLength === 0) return;
  const page = new Uint8Array(BLOCK_SIZE);
  page.set(inline, 0);
  const ref = await host.allocateDataBlock(page, true);
  host.roots.fileBlocks = await host.btree.put(
    host.roots.fileBlocks,
    encodeFileBlockKey(node.ino, 0n),
    encodeFileBlock({ ref }),
  );
  node.blocks += BigInt(BLOCK_SIZE / 512);
}

async function writeBlocksForRange(
  host: DiskfsMutationHost,
  node: DiskInode,
  offset: bigint,
  src: Uint8Array,
): Promise<void> {
  const batch: BTreeEntry[] = [];
  let readPos = 0;
  let pos = offset;
  while (readPos < src.byteLength) {
    const pageIdx = pos / BLOCK_SIZE_BIG;
    const pageOff = Number(pos % BLOCK_SIZE_BIG);
    const chunk = Math.min(src.byteLength - readPos, BLOCK_SIZE - pageOff);
    const key = encodeFileBlockKey(node.ino, pageIdx);
    const mayExist = pageIdx * BLOCK_SIZE_BIG < node.size;
    const existingRaw = mayExist ? await host.btree.get(host.roots.fileBlocks, key) : undefined;
    const block = new Uint8Array(BLOCK_SIZE);
    if (existingRaw && (pageOff > 0 || chunk < BLOCK_SIZE)) {
      const oldBlock = await host.readDataBlock(decodeFileBlock(existingRaw).ref);
      block.set(oldBlock, 0);
    }
    block.set(src.subarray(readPos, readPos + chunk), pageOff);
    const newRef = await host.allocateDataBlock(block, true);
    batch.push({ key, value: encodeFileBlock({ ref: newRef }) });
    if (!existingRaw) node.blocks += BigInt(BLOCK_SIZE / 512);
    readPos += chunk;
    pos += BigInt(chunk);
  }
  if (batch.length > 0) {
    host.roots.fileBlocks = await host.btree.putSortedBatch(host.roots.fileBlocks, batch);
  }
}

async function shrinkFileBlocks(
  host: DiskfsMutationHost,
  node: DiskInode,
  newSize: bigint,
): Promise<void> {
  const keepPages = newSize === 0n ? 0n : (newSize - 1n) / BLOCK_SIZE_BIG + 1n;
  const prefix = encodeFileBlockPrefix(node.ino);
  let afterKey: Uint8Array | undefined =
    keepPages > 0n ? encodeFileBlockKey(node.ino, keepPages - 1n) : undefined;
  while (true) {
    const entries = await host.btree.scanPrefix(host.roots.fileBlocks, prefix, afterKey, 64);
    for (const entry of entries) {
      if (decodeFileBlockPage(entry.key) < keepPages) continue;
      host.roots.fileBlocks = await host.btree.delete(host.roots.fileBlocks, entry.key);
      node.blocks =
        node.blocks >= BigInt(BLOCK_SIZE / 512) ? node.blocks - BigInt(BLOCK_SIZE / 512) : 0n;
    }
    if (entries.length < 64) break;
    afterKey = entries[entries.length - 1]!.key;
  }
  const tailOffset = Number(newSize % BLOCK_SIZE_BIG);
  if (tailOffset === 0 || keepPages === 0n) return;
  const lastKey = encodeFileBlockKey(node.ino, keepPages - 1n);
  const lastRaw = await host.btree.get(host.roots.fileBlocks, lastKey);
  if (!lastRaw) return;
  const block = new Uint8Array(await host.readDataBlock(decodeFileBlock(lastRaw).ref));
  block.fill(0, tailOffset);
  const newRef = await host.allocateDataBlock(block, true);
  host.roots.fileBlocks = await host.btree.put(
    host.roots.fileBlocks,
    lastKey,
    encodeFileBlock({ ref: newRef }),
  );
}

async function applyTruncate(
  host: DiskfsMutationHost,
  tx: Extract<PreparedMutation, { kind: typeof MutationKind.TRUNCATE }>,
): Promise<AppliedMutation> {
  const node = await host.requireInode(tx.inode);
  if (node.kind !== NodeKinds.FILE) throw new VfsErrnoError(Errno.EINVAL, "Not a regular file");
  assertUnsealedForContent(host.toRecord(node));
  assertValidRange(tx.size, 0n);

  if (node.inlineData !== undefined) {
    if (tx.size <= BigInt(INLINE_DATA_MAX_BYTES)) {
      const next = new Uint8Array(Number(tx.size));
      const copyLen = Math.min(node.inlineData.byteLength, next.byteLength);
      next.set(node.inlineData.subarray(0, copyLen), 0);
      node.inlineData = next;
    } else {
      await promoteInlineToBlock(host, node);
    }
  } else if (tx.size < node.size) {
    await shrinkFileBlocks(host, node, tx.size);
  }
  node.size = tx.size;
  const now = nowNs();
  node.mtimeNs = now;
  node.ctimeNs = now;
  node.contentVersion = host.nextContentVersion(node.contentVersion);
  node.metadataVersion = host.nextMetadataVersion(node.metadataVersion);
  delete node.verifiedDigest;
  await host.putInode(node);
  const seq = host.nextMutationSeq();
  host.markDirty();
  return { mutationSeq: seq, inode: host.toRecord(node) };
}

async function applyChmod(
  host: DiskfsMutationHost,
  tx: Extract<PreparedMutation, { kind: typeof MutationKind.CHMOD }>,
): Promise<AppliedMutation> {
  const node = await host.requireInode(tx.inode);
  assertUnsealedForContent(host.toRecord(node));
  if (tx.expectMetadata && host.formatMetadataVersion(node.metadataVersion) !== tx.expectMetadata) {
    throw new VfsErrnoError(Errno.ESTALE, "Metadata version mismatch");
  }
  if (tx.expectContent && host.formatContentVersion(node.contentVersion) !== tx.expectContent) {
    throw new VfsErrnoError(Errno.ESTALE, "Content version mismatch");
  }
  node.mode = tx.mode & 0o7777;
  node.ctimeNs = nowNs();
  node.metadataVersion = host.nextMetadataVersion(node.metadataVersion);
  await host.putInode(node);
  const seq = host.nextMutationSeq();
  host.markDirty();
  return { mutationSeq: seq, inode: host.toRecord(node) };
}

async function applySetTimes(
  host: DiskfsMutationHost,
  tx: Extract<PreparedMutation, { kind: typeof MutationKind.SET_TIMES }>,
): Promise<AppliedMutation> {
  const node = await host.requireInode(tx.inode);
  assertUnsealedForContent(host.toRecord(node));
  if (tx.atimeNs !== undefined) node.atimeNs = tx.atimeNs;
  if (tx.mtimeNs !== undefined) node.mtimeNs = tx.mtimeNs;
  node.ctimeNs = nowNs();
  node.metadataVersion = host.nextMetadataVersion(node.metadataVersion);
  await host.putInode(node);
  const seq = host.nextMutationSeq();
  host.markDirty();
  return { mutationSeq: seq, inode: host.toRecord(node) };
}

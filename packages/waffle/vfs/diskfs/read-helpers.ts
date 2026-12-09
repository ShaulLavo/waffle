import { Errno, VfsErrnoError } from "../errno.js";
import { clampDirPageLimit } from "../bytes.js";
import {
  BLOCK_SIZE,
  type DirectoryCursor,
  type DirectoryEntry,
  type DirectoryPage,
  type EntryVersion,
  type InodeId,
  type InodeRecord,
  type ParentLink,
} from "../types.js";
import type { CowBTree } from "./btree.js";
import {
  decodeDirEntry,
  decodeFileBlock,
  encodeDirEntry,
  encodeOrphan,
  verifyDataBlock,
  type DiskInode,
} from "./codec.js";
import type { ExtentDisk, ExtentWriteBatchItem } from "./disk.js";
import { NULL_PHYSICAL_REF, packPbn, unpackPbn, type PhysicalRef } from "./format.js";
import {
  KeyTag,
  decodeDirEntryName,
  decodeFileBlockPage,
  decodeReverseLinkKey,
  encodeDirEntryKey,
  encodeDirEntryPrefix,
  encodeFileBlockKey,
  encodeFileBlockPrefix,
  encodeReverseLinkKey,
  encodeReverseLinkPrefix,
  encodeU64Key,
} from "./keys.js";
import { assertValidFileRange, nowNs, reclaimDetachedSubtreeIfDir } from "./public-ops.js";
import type { DiskfsRoots } from "./root-record.js";
import type { DiskfsStageHost } from "./stages.js";
import { NodeKinds } from "../../core/node-kinds.js";

const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE);
const WARM_METADATA_PREFETCH_LIMIT = 96;

export interface DiskReadHelperHost {
  readonly disk: ExtentDisk;
  readonly btree: CowBTree;
  readonly pendingBlocks: ReadonlyMap<bigint, Uint8Array>;
  readonly dataCache: Map<bigint, Uint8Array>;
  readonly dataCacheLimit: number;
  syncDiskFault(): void;
}

export function mergeNestedUndoLog(
  prevUndoNew: bigint[] | undefined,
  prevUndoReplaced: Map<bigint, Uint8Array> | undefined,
  undoNew: readonly bigint[],
  undoReplaced: ReadonlyMap<bigint, Uint8Array>,
): void {
  if (!prevUndoNew || !prevUndoReplaced) return;
  for (const pbn of undoNew) prevUndoNew.push(pbn);
  for (const [pbn, bytes] of undoReplaced) {
    if (!prevUndoReplaced.has(pbn)) prevUndoReplaced.set(pbn, bytes);
  }
}

/** Undo one failed operation's pending-block writes and drop stale B+tree page cache entries. */
export function revertPendingBlockUndo(
  pendingBlocks: Map<bigint, Uint8Array>,
  btree: CowBTree,
  undoNew: readonly bigint[],
  undoReplaced: ReadonlyMap<bigint, Uint8Array>,
): void {
  for (const pbn of undoNew) {
    pendingBlocks.delete(pbn);
    btree.evictCachedPage(pbn);
  }
  for (const [pbn, prevBytes] of undoReplaced) {
    pendingBlocks.set(pbn, prevBytes);
    btree.evictCachedPage(pbn);
  }
}

export function cacheDiskDataBlock(host: DiskReadHelperHost, pbn: bigint, bytes: Uint8Array): void {
  if (host.dataCache.has(pbn)) host.dataCache.delete(pbn);
  else if (host.dataCache.size >= host.dataCacheLimit) {
    const oldest = host.dataCache.keys().next().value;
    if (oldest !== undefined) host.dataCache.delete(oldest);
  }
  host.dataCache.set(pbn, bytes);
}

export async function readDiskRawBlock(
  host: DiskReadHelperHost,
  pbn: bigint,
  pinnedPending?: ReadonlyMap<bigint, Uint8Array>,
): Promise<Uint8Array> {
  const pinned = pinnedPending?.get(pbn);
  if (pinned) return pinned;
  const pending = host.pendingBlocks.get(pbn);
  if (pending) return pending;
  const cached = host.dataCache.get(pbn);
  if (cached) {
    host.dataCache.delete(pbn);
    host.dataCache.set(pbn, cached);
    return cached;
  }
  const buf = new Uint8Array(BLOCK_SIZE);
  try {
    await host.disk.read(unpackPbn(pbn), buf);
  } catch (err) {
    host.syncDiskFault();
    throw err;
  }
  cacheDiskDataBlock(host, pbn, buf);
  return buf;
}

export async function readDiskDataBlock(
  host: DiskReadHelperHost,
  ref: PhysicalRef,
  pinnedPending?: ReadonlyMap<bigint, Uint8Array>,
): Promise<Uint8Array> {
  const pinned = pinnedPending?.get(ref.pbn);
  if (pinned) {
    verifyDataBlock(pinned, ref);
    return pinned;
  }
  const pending = host.pendingBlocks.get(ref.pbn);
  if (pending) {
    verifyDataBlock(pending, ref);
    return pending;
  }
  const cached = host.dataCache.get(ref.pbn);
  if (cached) {
    host.dataCache.delete(ref.pbn);
    host.dataCache.set(ref.pbn, cached);
    verifyDataBlock(cached, ref);
    return cached;
  }
  if (host.disk.readAhead) {
    const addr = unpackPbn(ref.pbn);
    let entries: readonly { readonly block: number; readonly bytes: Uint8Array }[];
    try {
      entries = await host.disk.readAhead(addr, 32);
    } catch (err) {
      host.syncDiskFault();
      throw err;
    }
    let target: Uint8Array | undefined;
    for (const entry of entries) {
      const pbn = packPbn({ extent: addr.extent, block: entry.block });
      if (entry.block === addr.block) target = entry.bytes;
      if (!host.pendingBlocks.has(pbn)) cacheDiskDataBlock(host, pbn, entry.bytes);
    }
    if (target) {
      verifyDataBlock(target, ref);
      return target;
    }
  }
  const raw = await readDiskRawBlock(host, ref.pbn, pinnedPending);
  verifyDataBlock(raw, ref);
  return raw;
}

async function prefetchDiskBlocks(
  host: DiskReadHelperHost,
  pbns: readonly bigint[],
): Promise<Map<bigint, Uint8Array> | undefined> {
  if (!host.disk.readBatch || pbns.length < 2) return undefined;
  const missingPbns: bigint[] = [];
  const seen = new Set<bigint>();
  for (const pbn of pbns) {
    if (seen.has(pbn)) continue;
    seen.add(pbn);
    if (host.pendingBlocks.has(pbn) || host.dataCache.has(pbn)) continue;
    missingPbns.push(pbn);
  }
  if (missingPbns.length < 2) return undefined;
  const addresses = missingPbns.map((pbn) => unpackPbn(pbn));
  let fetched: readonly Uint8Array[];
  try {
    fetched = await host.disk.readBatch(addresses);
  } catch (err) {
    host.syncDiskFault();
    throw err;
  }
  const local = new Map<bigint, Uint8Array>();
  for (let i = 0; i < missingPbns.length; i++) {
    const pbn = missingPbns[i]!;
    const block = fetched[i]!;
    local.set(pbn, block);
    cacheDiskDataBlock(host, pbn, block);
  }
  return local;
}

/** Read `[offset, offset + into.length)` of a regular file, clipped to its size. */
export async function readDiskFileRange(
  host: DiskReadHelperHost,
  node: DiskInode,
  fileBlocksRoot: PhysicalRef,
  offset: bigint,
  into: Uint8Array,
): Promise<number> {
  if (node.kind === NodeKinds.DIRECTORY) throw new VfsErrnoError(Errno.EISDIR, "Is a directory");
  if (offset < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative read offset");
  if (into.byteLength === 0 || offset >= node.size) return 0;
  const available = node.size - offset;
  const toRead = available < BigInt(into.byteLength) ? Number(available) : into.byteLength;
  assertValidFileRange(offset, BigInt(toRead));
  if (node.inlineData !== undefined) {
    const start = Number(offset);
    into.set(node.inlineData.subarray(start, start + toRead), 0);
    return toRead;
  }
  await readDiskPagedRange(host, node.ino, fileBlocksRoot, offset, into, toRead);
  return toRead;
}

async function readDiskPagedRange(
  host: DiskReadHelperHost,
  ino: InodeId,
  fileBlocksRoot: PhysicalRef,
  offset: bigint,
  into: Uint8Array,
  length: number,
): Promise<void> {
  const startPage = offset / BLOCK_SIZE_BIG;
  const endPage = (offset + BigInt(length) - 1n) / BLOCK_SIZE_BIG;
  if (startPage === endPage) {
    const pageOff = Number(offset % BLOCK_SIZE_BIG);
    const rawRef = await host.btree.getRaw(fileBlocksRoot, encodeFileBlockKey(ino, startPage));
    if (rawRef) {
      const block = await readDiskDataBlock(host, decodeFileBlock(rawRef).ref);
      into.set(block.subarray(pageOff, pageOff + length), 0);
    } else {
      into.fill(0, 0, length);
    }
    return;
  }

  const pageCount = Number(endPage - startPage + 1n);
  const prefix = encodeFileBlockPrefix(ino);
  const afterKey = startPage > 0n ? encodeFileBlockKey(ino, startPage - 1n) : undefined;
  const scanned = await host.btree.scanPrefix(fileBlocksRoot, prefix, afterKey, pageCount);
  const pageRefs = new Map<bigint, PhysicalRef>();
  const pbnsToPrefetch: bigint[] = [];
  for (const entry of scanned) {
    const idx = decodeFileBlockPage(entry.key);
    if (idx > endPage) break;
    const ref = decodeFileBlock(entry.value).ref;
    pageRefs.set(idx, ref);
    pbnsToPrefetch.push(ref.pbn);
  }
  const prefetched = await prefetchDiskBlocks(host, pbnsToPrefetch);

  let written = 0;
  let pos = offset;
  while (written < length) {
    const pageIdx = pos / BLOCK_SIZE_BIG;
    const pageOff = Number(pos % BLOCK_SIZE_BIG);
    const chunk = Math.min(length - written, BLOCK_SIZE - pageOff);
    const ref = pageRefs.get(pageIdx);
    if (!ref) {
      into.fill(0, written, written + chunk);
      written += chunk;
      pos += BigInt(chunk);
      continue;
    }
    const fastBlock = prefetched?.get(ref.pbn);
    const block = fastBlock
      ? (verifyDataBlock(fastBlock, ref), fastBlock)
      : await readDiskDataBlock(host, ref);
    into.set(block.subarray(pageOff, pageOff + chunk), written);
    written += chunk;
    pos += BigInt(chunk);
  }
}

async function collectNextMetadataFrontier(
  btree: CowBTree,
  batchRefs: readonly PhysicalRef[],
  limit: number,
): Promise<PhysicalRef[]> {
  const nextFrontier: PhysicalRef[] = [];
  for (const ref of batchRefs) {
    const children = await btree.listDirectChildRefs(ref);
    for (const child of children) {
      nextFrontier.push(child);
      if (nextFrontier.length >= limit) return nextFrontier;
    }
  }
  return nextFrontier;
}

export async function warmDiskMetadataTrees(
  host: DiskReadHelperHost,
  roots: DiskfsRoots,
): Promise<void> {
  if (!host.disk.readBatch) return;
  let remaining = WARM_METADATA_PREFETCH_LIMIT;
  let frontier: PhysicalRef[] = [roots.inodes, roots.dirEntries, roots.fileBlocks].filter(
    (r) => r.pbn !== NULL_PHYSICAL_REF.pbn,
  );
  for (let level = 0; level < 3 && frontier.length > 0 && remaining > 0; level++) {
    const batchRefs = frontier.slice(0, remaining);
    remaining -= batchRefs.length;
    await prefetchDiskBlocks(
      host,
      batchRefs.map((r) => r.pbn),
    );
    if (remaining <= 0) break;
    frontier = await collectNextMetadataFrontier(host.btree, batchRefs, remaining);
  }
}

/** Directory entry edits that mutations and stage commits make on the working roots. */
export interface DiskDirEntryOps {
  attachEntry(parent: DiskInode, name: Uint8Array, child: DiskInode): Promise<bigint>;
  detachEntry(parent: DiskInode, name: Uint8Array, targetIno: InodeId): Promise<DiskInode>;
  replaceEntry(
    parent: DiskInode,
    name: Uint8Array,
    oldIno: InodeId,
    child: DiskInode,
  ): Promise<{ readonly entrySeq: bigint; readonly replaced: DiskInode }>;
}

export interface DiskDirEntryHost {
  readonly btree: CowBTree;
  readonly roots: DiskfsRoots;
  readonly rootInode: InodeId;
  readonly ownerEpoch: bigint;
  readonly openRefs: ReadonlyMap<InodeId, number>;
  allocIncarnation(): bigint;
  nextMetadataVersion(prev?: bigint): bigint;
  putInode(node: DiskInode): Promise<void>;
  requireInode(ino: InodeId): Promise<DiskInode>;
  hasActiveRevision(ino: InodeId): boolean;
  stageHost(): DiskfsStageHost;
  /** Count a newly recorded open orphan; reclaim it if its last pin went away meanwhile. */
  recordOpenOrphan(ino: InodeId): void;
  /** `parent` no longer names `child`, which may be an open directory that needs to know. */
  noteUnlinked(child: DiskInode, parent: InodeId): void;
}

async function attachDiskDirEntry(
  host: DiskDirEntryHost,
  parent: DiskInode,
  name: Uint8Array,
  child: DiskInode,
): Promise<bigint> {
  const seq = host.allocIncarnation();
  const now = nowNs();
  host.roots.dirEntries = await host.btree.put(
    host.roots.dirEntries,
    encodeDirEntryKey(parent.ino, name),
    encodeDirEntry({ targetIno: child.ino, entryVersion: seq, kind: child.kind }),
  );
  host.roots.reverseLinks = await host.btree.put(
    host.roots.reverseLinks,
    encodeReverseLinkKey(child.ino, parent.ino, name),
    new Uint8Array(0),
  );
  touchDiskParent(host, parent, now);
  if (child.kind === NodeKinds.DIRECTORY) parent.nlink++;
  await host.putInode(parent);
  return seq;
}

async function detachDiskDirEntry(
  host: DiskDirEntryHost,
  parent: DiskInode,
  name: Uint8Array,
  targetIno: InodeId,
): Promise<DiskInode> {
  const now = nowNs();
  const child = await host.requireInode(targetIno);
  host.roots.dirEntries = await host.btree.delete(
    host.roots.dirEntries,
    encodeDirEntryKey(parent.ino, name),
  );
  host.roots.reverseLinks = await host.btree.delete(
    host.roots.reverseLinks,
    encodeReverseLinkKey(child.ino, parent.ino, name),
  );
  touchDiskParent(host, parent, now);
  parent.nlink =
    child.kind === NodeKinds.DIRECTORY && parent.nlink > 0n ? parent.nlink - 1n : parent.nlink;
  await host.putInode(parent);
  return releaseDiskEntryTarget(host, child, parent.ino, now);
}

/**
 * Point the existing entry `parent/name` at `child` with one B-tree put, as Linux's `d_move` does
 * under the rename lock: a concurrent lookup sees the old target or the new one, never a gap.
 * Then drop the link the old target held, freeing it unless an open file or revision pins it.
 */
async function replaceDiskDirEntry(
  host: DiskDirEntryHost,
  parent: DiskInode,
  name: Uint8Array,
  oldIno: InodeId,
  child: DiskInode,
): Promise<{ readonly entrySeq: bigint; readonly replaced: DiskInode }> {
  const now = nowNs();
  const old = await host.requireInode(oldIno);
  const entrySeq = host.allocIncarnation();
  host.roots.dirEntries = await host.btree.put(
    host.roots.dirEntries,
    encodeDirEntryKey(parent.ino, name),
    encodeDirEntry({ targetIno: child.ino, entryVersion: entrySeq, kind: child.kind }),
  );
  host.roots.reverseLinks = await host.btree.delete(
    host.roots.reverseLinks,
    encodeReverseLinkKey(oldIno, parent.ino, name),
  );
  host.roots.reverseLinks = await host.btree.put(
    host.roots.reverseLinks,
    encodeReverseLinkKey(child.ino, parent.ino, name),
    new Uint8Array(0),
  );
  touchDiskParent(host, parent, now);
  if (old.kind === NodeKinds.DIRECTORY && parent.nlink > 0n) parent.nlink--;
  if (child.kind === NodeKinds.DIRECTORY) parent.nlink++;
  await host.putInode(parent);
  return { entrySeq, replaced: await releaseDiskEntryTarget(host, old, parent.ino, now) };
}

function touchDiskParent(host: DiskDirEntryHost, parent: DiskInode, now: bigint): void {
  parent.dirRevision++;
  parent.metadataVersion = host.nextMetadataVersion(parent.metadataVersion);
  parent.mtimeNs = now;
  parent.ctimeNs = now;
}

/** Drop the link `parent` gave `ino` after its entry was removed or repointed. */
async function releaseDiskDirEntryTarget(
  host: DiskDirEntryHost,
  parent: InodeId,
  ino: InodeId,
): Promise<DiskInode> {
  return releaseDiskEntryTarget(host, await host.requireInode(ino), parent, nowNs());
}

/** Drop one link from `child`; reclaim it at zero links, or orphan it while something pins it. */
async function releaseDiskEntryTarget(
  host: DiskDirEntryHost,
  child: DiskInode,
  parent: InodeId,
  now: bigint,
): Promise<DiskInode> {
  child.nlink = decrementedChildLinkCount(child);
  child.ctimeNs = now;
  child.metadataVersion = host.nextMetadataVersion(child.metadataVersion);
  await host.putInode(child);
  host.noteUnlinked(child, parent);
  if (child.nlink !== 0n || child.ino === host.rootInode) return child;
  const reclaimed =
    (host.openRefs.get(child.ino) ?? 0) === 0 &&
    !host.hasActiveRevision(child.ino) &&
    (await reclaimDetachedSubtreeIfDir(host.stageHost(), child.ino));
  if (reclaimed) return child;
  const orphanKey = encodeU64Key(KeyTag.ORPHAN, child.ino);
  const alreadyOrphan = await host.btree.get(host.roots.openOrphans, orphanKey);
  host.roots.openOrphans = await host.btree.put(
    host.roots.openOrphans,
    orphanKey,
    encodeOrphan({ ownerEpoch: host.ownerEpoch }),
  );
  if (!alreadyOrphan) host.recordOpenOrphan(child.ino);
  return child;
}

function decrementedChildLinkCount(child: DiskInode): bigint {
  if (child.kind === NodeKinds.DIRECTORY || child.nlink <= 0n) return 0n;
  return child.nlink - 1n;
}

export async function assertDiskFullEntryVersion(
  parentIno: InodeId,
  existingRaw: Uint8Array | undefined,
  expected: EntryVersion,
  requireInode: (ino: InodeId) => Promise<DiskInode>,
  toRecord: (node: DiskInode) => InodeRecord,
  formatEntryVersion: (parent: InodeId, seq: bigint) => string,
): Promise<void> {
  if (!existingRaw) throw new VfsErrnoError(Errno.ESTALE, "Expected entry missing");
  const entry = decodeDirEntry(existingRaw);
  const node = await requireInode(entry.targetIno);
  const rec = toRecord(node);
  const curEntryVer = formatEntryVersion(parentIno, entry.entryVersion);
  if (
    rec.fileIdentity !== expected.file ||
    curEntryVer !== expected.entry ||
    rec.contentVersion !== expected.content ||
    rec.metadataVersion !== expected.metadata
  ) {
    throw new VfsErrnoError(Errno.ESTALE, "Entry version mismatch");
  }
}

export function createDiskDirEntryOps(getHost: () => DiskDirEntryHost) {
  return {
    attachEntry: (parent: DiskInode, name: Uint8Array, child: DiskInode) =>
      attachDiskDirEntry(getHost(), parent, name, child),
    detachEntry: (parent: DiskInode, name: Uint8Array, ino: InodeId) =>
      detachDiskDirEntry(getHost(), parent, name, ino),
    replaceEntry: (parent: DiskInode, name: Uint8Array, ino: InodeId, child: DiskInode) =>
      replaceDiskDirEntry(getHost(), parent, name, ino, child),
    releaseEntryTarget: (parent: InodeId, ino: InodeId) =>
      releaseDiskDirEntryTarget(getHost(), parent, ino),
  };
}

export async function reclaimDiskOpenOrphanIfDead(
  btree: CowBTree,
  roots: DiskfsRoots,
  stageHost: () => DiskfsStageHost,
  ino: InodeId,
): Promise<boolean> {
  const key = encodeU64Key(KeyTag.ORPHAN, ino);
  const orphan = await btree.get(roots.openOrphans, key);
  if (!orphan) return false;
  if (!(await reclaimDetachedSubtreeIfDir(stageHost(), ino))) return false;
  roots.openOrphans = await btree.delete(roots.openOrphans, key);
  return true;
}

export async function deleteDiskInodeAndBlocks(
  btree: CowBTree,
  roots: DiskfsRoots,
  ino: InodeId,
): Promise<void> {
  roots.fileBlocks = await btree.deletePrefix(roots.fileBlocks, encodeFileBlockPrefix(ino));
  roots.inodes = await btree.delete(roots.inodes, encodeU64Key(KeyTag.INODE, ino));
}

export async function writeDiskItems(
  disk: ExtentDisk,
  items: readonly ExtentWriteBatchItem[],
  syncDiskFault: () => void,
): Promise<void> {
  if (items.length === 0) return;
  try {
    if (disk.writeBatch) {
      await disk.writeBatch(items);
      return;
    }
    for (const item of items) {
      await disk.write(item.address, item.bytes);
    }
  } catch (err) {
    syncDiskFault();
    throw err;
  }
}

export async function readDiskRawBlockDirect(
  disk: ExtentDisk,
  pbn: bigint,
  syncDiskFault: () => void,
): Promise<Uint8Array> {
  const buf = new Uint8Array(BLOCK_SIZE);
  try {
    await disk.read(unpackPbn(pbn), buf);
  } catch (err) {
    syncDiskFault();
    throw err;
  }
  return buf;
}

export function sortedPendingWriteItems(
  pendingBlocks: ReadonlyMap<bigint, Uint8Array>,
  compare: (a: ExtentWriteBatchItem, b: ExtentWriteBatchItem) => number,
  pbns?: Iterable<bigint>,
): ExtentWriteBatchItem[] {
  const items = pbns
    ? Array.from(pbns, (pbn) => ({ address: unpackPbn(pbn), bytes: pendingBlocks.get(pbn)! }))
    : Array.from(pendingBlocks, ([pbn, bytes]) => ({ address: unpackPbn(pbn), bytes }));
  items.sort(compare);
  return items;
}

/** One bounded page of directory entries ordered by encoded name. */
export async function readDiskDirectoryPage(
  btree: CowBTree,
  dirEntriesRoot: PhysicalRef,
  inode: InodeId,
  cursor: DirectoryCursor,
  limit: number,
): Promise<DirectoryPage> {
  const maxItems = clampDirPageLimit(limit);
  const afterKey = cursor.afterName ? encodeDirEntryKey(inode, cursor.afterName) : undefined;
  const rawEntries = await btree.scanPrefix(
    dirEntriesRoot,
    encodeDirEntryPrefix(inode),
    afterKey,
    maxItems + 1,
  );
  const done = rawEntries.length <= maxItems;
  const pageItems = done ? rawEntries : rawEntries.slice(0, maxItems);
  const entries: DirectoryEntry[] = pageItems.map((item) => {
    const decoded = decodeDirEntry(item.value);
    return { name: decodeDirEntryName(item.key), ino: decoded.targetIno, kind: decoded.kind };
  });
  const last = entries[entries.length - 1];
  return {
    entries,
    nextCursor: !done && last ? { afterName: new Uint8Array(last.name) } : undefined,
    done,
  };
}

/** Up to `limit` reverse links naming `inode`, and whether more exist. */
export async function readDiskParentLinks(
  btree: CowBTree,
  reverseLinksRoot: PhysicalRef,
  inode: InodeId,
  limit: number,
): Promise<{ readonly links: readonly ParentLink[]; readonly truncated: boolean }> {
  const raw = await btree.scanPrefix(
    reverseLinksRoot,
    encodeReverseLinkPrefix(inode),
    undefined,
    limit + 1,
  );
  const truncated = raw.length > limit;
  const slice = truncated ? raw.slice(0, limit) : raw;
  const links = slice.map((entry) => {
    const decoded = decodeReverseLinkKey(entry.key);
    return { parent: decoded.parentIno, name: decoded.name };
  });
  return { links, truncated };
}

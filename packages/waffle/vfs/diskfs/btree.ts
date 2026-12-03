import { compareBytes } from "../bytes.js";
import { Errno, VfsErrnoError } from "../errno.js";
import { BLOCK_SIZE } from "../types.js";
import { crc32 } from "./crc32.js";
import {
  CorruptDiskError,
  NULL_PBN,
  NULL_PHYSICAL_REF,
  unpackPbn,
  type PhysicalRef,
  copyBytes,
  type ReadonlyBytes,
} from "./format.js";
import { hasKeyPrefix } from "./keys.js";

const NODE_MAGIC = 0x54504257; // "WBPT" little-endian
const NODE_HEADER_BYTES = 24;
const NODE_CRC_OFFSET = BLOCK_SIZE - 4;
const NODE_BODY_LIMIT = NODE_CRC_OFFSET - NODE_HEADER_BYTES;
const KIND_LEAF = 1;
const KIND_INTERNAL = 2;
const REF_ENCODED_BYTES = 20; // pbn(8) + incarnation(8) + crc(4)
export const MAX_TREE_HEIGHT = 16;

export interface BTreeEntry {
  readonly key: Uint8Array;
  readonly value: Uint8Array;
}

/** A cached leaf entry as `visitAllNodes` lends it: readable, not writable. */
export interface CachedBTreeEntry {
  readonly key: ReadonlyBytes;
  readonly value: ReadonlyBytes;
}

// Decoded nodes are immutable: writers build new nodes, and revision pins borrow these objects
// from the live tree's cache (`borrowFrom`), so every field and array here stays readonly.
interface LeafNode {
  readonly kind: "leaf";
  readonly level: 0;
  readonly entries: readonly BTreeEntry[];
}

interface InternalChild {
  readonly key: Uint8Array; // separator key (first key of child subtree)
  readonly ref: PhysicalRef;
}

interface InternalNode {
  readonly kind: "internal";
  readonly level: number;
  readonly children: readonly InternalChild[];
}

type BTreeNode = LeafNode | InternalNode;

export interface BTreeStorage {
  readNode(ref: PhysicalRef): Promise<Uint8Array>;
  readNodeDirect?(ref: PhysicalRef): Promise<Uint8Array>;
  allocateAndWriteNode(
    bytes: Uint8Array,
    incarnation: bigint,
    precomputedCrc?: number,
  ): Promise<PhysicalRef>;
  canUpdateNodeInPlace?(pbn: bigint): boolean;
  updateNodeInPlace?(pbn: bigint, bytes: Uint8Array, incarnation: bigint, crc: number): PhysicalRef;
  nextIncarnation(): bigint;
}

function encodeBTreePageWithCrc(
  node: BTreeNode,
  incarnation: bigint,
): { readonly page: Uint8Array; readonly crc: number } {
  const page = new Uint8Array(BLOCK_SIZE);
  const view = new DataView(page.buffer);
  view.setUint32(0, NODE_MAGIC, true);
  page[4] = node.kind === "leaf" ? KIND_LEAF : KIND_INTERNAL;
  page[5] = node.level;
  view.setUint16(6, node.kind === "leaf" ? node.entries.length : node.children.length, true);
  view.setBigUint64(8, incarnation, true);
  let pos = NODE_HEADER_BYTES;

  if (node.kind === "leaf") {
    for (const entry of node.entries) {
      const needed = 4 + entry.key.byteLength + entry.value.byteLength;
      if (pos + needed > NODE_CRC_OFFSET) {
        throw new VfsErrnoError(Errno.ERANGE, "B+tree leaf page overflow");
      }
      view.setUint16(pos, entry.key.byteLength, true);
      view.setUint16(pos + 2, entry.value.byteLength, true);
      pos += 4;
      page.set(entry.key, pos);
      pos += entry.key.byteLength;
      page.set(entry.value, pos);
      pos += entry.value.byteLength;
    }
  } else {
    for (const child of node.children) {
      const needed = 2 + child.key.byteLength + REF_ENCODED_BYTES;
      if (pos + needed > NODE_CRC_OFFSET) {
        throw new VfsErrnoError(Errno.ERANGE, "B+tree internal page overflow");
      }
      view.setUint16(pos, child.key.byteLength, true);
      pos += 2;
      page.set(child.key, pos);
      pos += child.key.byteLength;
      view.setBigUint64(pos, child.ref.pbn, true);
      view.setBigUint64(pos + 8, child.ref.incarnation, true);
      view.setUint32(pos + 16, child.ref.crc >>> 0, true);
      pos += REF_ENCODED_BYTES;
    }
  }

  view.setUint32(16, pos, true); // used byte end
  const checksum = crc32(page, 0, NODE_CRC_OFFSET);
  view.setUint32(NODE_CRC_OFFSET, checksum, true);
  return { page, crc: checksum };
}

/** Decode and verify a 4 KiB CoW B+tree page against its parent reference CRC and incarnation. */
function decodeBTreePage(page: Uint8Array, expected: PhysicalRef): BTreeNode {
  if (page.byteLength !== BLOCK_SIZE) {
    throw new CorruptDiskError("CORRUPT_DISK", "B+tree page is not 4 KiB");
  }
  const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
  const actualCrc = crc32(page, 0, NODE_CRC_OFFSET);
  const storedCrc = view.getUint32(NODE_CRC_OFFSET, true);
  if (actualCrc !== storedCrc || actualCrc !== expected.crc >>> 0) {
    throw new CorruptDiskError("CORRUPT_DISK", "B+tree page CRC mismatch");
  }
  if (view.getUint32(0, true) !== NODE_MAGIC) {
    throw new CorruptDiskError("CORRUPT_DISK", "Invalid B+tree page magic");
  }
  const inc = view.getBigUint64(8, true);
  if (inc !== expected.incarnation) {
    throw new CorruptDiskError("CORRUPT_DISK", "B+tree page incarnation mismatch");
  }
  const kind = page[4];
  const level = page[5]!;
  const count = view.getUint16(6, true);
  const usedEnd = view.getUint32(16, true);
  if (usedEnd < NODE_HEADER_BYTES || usedEnd > NODE_CRC_OFFSET) {
    throw new CorruptDiskError("CORRUPT_DISK", "B+tree page length out of bounds");
  }
  if (kind === KIND_LEAF) return decodeLeafBody(page, view, count, usedEnd);
  if (kind === KIND_INTERNAL) return decodeInternalBody(page, view, level, count, usedEnd);
  throw new CorruptDiskError("CORRUPT_DISK", `Unknown B+tree node kind: ${kind}`);
}

function decodeLeafBody(
  page: Uint8Array,
  view: DataView,
  count: number,
  usedEnd: number,
): LeafNode {
  const entries: BTreeEntry[] = [];
  let pos = NODE_HEADER_BYTES;
  for (let i = 0; i < count; i++) {
    if (pos + 4 > usedEnd) throw new CorruptDiskError("CORRUPT_DISK", "Truncated leaf header");
    const kLen = view.getUint16(pos, true);
    const vLen = view.getUint16(pos + 2, true);
    pos += 4;
    if (pos + kLen + vLen > usedEnd) {
      throw new CorruptDiskError("CORRUPT_DISK", "Truncated leaf entry");
    }
    const key = page.slice(pos, pos + kLen);
    pos += kLen;
    const value = page.slice(pos, pos + vLen);
    pos += vLen;
    entries.push({ key, value });
  }
  return { kind: "leaf", level: 0, entries };
}

function decodeInternalBody(
  page: Uint8Array,
  view: DataView,
  level: number,
  count: number,
  usedEnd: number,
): InternalNode {
  const children: InternalChild[] = [];
  let pos = NODE_HEADER_BYTES;
  for (let i = 0; i < count; i++) {
    if (pos + 2 > usedEnd) throw new CorruptDiskError("CORRUPT_DISK", "Truncated internal header");
    const kLen = view.getUint16(pos, true);
    pos += 2;
    if (pos + kLen + REF_ENCODED_BYTES > usedEnd) {
      throw new CorruptDiskError("CORRUPT_DISK", "Truncated internal child");
    }
    const key = page.slice(pos, pos + kLen);
    pos += kLen;
    const pbn = view.getBigUint64(pos, true);
    unpackPbn(pbn);
    const incarnation = view.getBigUint64(pos + 8, true);
    const crc = view.getUint32(pos + 16, true);
    pos += REF_ENCODED_BYTES;
    children.push({ key, ref: { pbn, incarnation, crc } });
  }
  return { kind: "internal", level, children };
}

function leafSize(entries: readonly BTreeEntry[]): number {
  let bytes = 0;
  for (const e of entries) bytes += 4 + e.key.byteLength + e.value.byteLength;
  return bytes;
}

function internalSize(children: readonly InternalChild[]): number {
  let bytes = 0;
  for (const c of children) bytes += 2 + c.key.byteLength + REF_ENCODED_BYTES;
  return bytes;
}

function binarySearchLeaf(entries: readonly BTreeEntry[], key: Uint8Array): number {
  let lo = 0;
  let hi = entries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cmp = compareBytes(entries[mid]!.key, key);
    if (cmp === 0) return mid;
    if (cmp < 0) lo = mid + 1;
    else hi = mid - 1;
  }
  return ~lo;
}

function findChildIndex(children: readonly InternalChild[], key: Uint8Array): number {
  let lo = 0;
  let hi = children.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (compareBytes(children[mid]!.key, key) <= 0) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

interface CachedBTreeNode {
  readonly incarnation: bigint;
  readonly crc: number;
  readonly node: BTreeNode;
}

/**
 * Copy-on-write B+tree over 4 KiB checksummed pages (Spec Section 6).
 * Every mutation returns a new immutable root reference; committed pages are never overwritten.
 */
export class CowBTree {
  private readonly cache = new Map<bigint, CachedBTreeNode>();
  private readonly maxCachedPages: number;

  private readonly borrowFrom: CowBTree | undefined;

  /**
   * `borrowFrom` names a live tree whose cached decoded nodes this read-only tree may share when
   * pbn, incarnation and CRC all match. The owner must not reuse pages in place while it lends.
   */
  constructor(
    private readonly storage: BTreeStorage,
    options: { readonly maxCachedPages?: number; readonly borrowFrom?: CowBTree } = {},
  ) {
    this.maxCachedPages = Math.max(16, options.maxCachedPages ?? 512);
    this.borrowFrom = options.borrowFrom;
  }

  /** The cached node decoded from exactly `ref`, without touching LRU order. */
  private peekCachedNode(ref: PhysicalRef): BTreeNode | undefined {
    const cached = this.cache.get(ref.pbn);
    if (!cached) return undefined;
    if (cached.incarnation !== ref.incarnation || cached.crc !== ref.crc >>> 0) return undefined;
    return cached.node;
  }

  clearCache(): void {
    this.cache.clear();
  }

  evictCachedPage(pbn: bigint): void {
    this.cache.delete(pbn);
  }

  async get(root: PhysicalRef, key: Uint8Array): Promise<Uint8Array | undefined> {
    const raw = await this.getRaw(root, key);
    return raw ? copyBytes(raw) : undefined;
  }

  /** Read-only point lookup returning the cached entry slice directly without copying. */
  async getRaw(root: PhysicalRef, key: Uint8Array): Promise<ReadonlyBytes | undefined> {
    if (root.pbn === NULL_PBN) return undefined;
    let curRef = root;
    for (let depth = 0; depth < MAX_TREE_HEIGHT; depth++) {
      const node = await this.loadNode(curRef);
      if (node.kind === "leaf") {
        const idx = binarySearchLeaf(node.entries, key);
        return idx >= 0 ? node.entries[idx]!.value : undefined;
      }
      const childIdx = findChildIndex(node.children, key);
      curRef = node.children[childIdx]!.ref;
    }
    throw new CorruptDiskError("CORRUPT_DISK", "B+tree exceeded maximum height");
  }

  /** Return direct child refs for an internal node (used for bounded batch metadata prefetch). */
  async listDirectChildRefs(ref: PhysicalRef): Promise<readonly PhysicalRef[]> {
    if (ref.pbn === NULL_PBN) return [];
    const node = await this.loadNode(ref);
    if (node.kind === "leaf") return [];
    return node.children.map((c) => c.ref);
  }

  /** Scan entries matching `prefix` (or all entries if prefix is empty) in canonical byte order. */
  async scanPrefix(
    root: PhysicalRef,
    prefix: Uint8Array,
    afterKey?: Uint8Array,
    limit = Number.MAX_SAFE_INTEGER,
  ): Promise<BTreeEntry[]> {
    if (root.pbn === NULL_PBN || limit <= 0) return [];
    const results: BTreeEntry[] = [];
    const startKey = afterKey && compareBytes(afterKey, prefix) > 0 ? afterKey : prefix;
    await this.collectPrefix(root, prefix, startKey, afterKey, limit, results, 0);
    return results;
  }

  async put(root: PhysicalRef, key: Uint8Array, value: Uint8Array): Promise<PhysicalRef> {
    if (4 + key.byteLength + value.byteLength > NODE_BODY_LIMIT) {
      throw new VfsErrnoError(Errno.EINVAL, "B+tree entry exceeds single 4 KiB page limit");
    }
    if (root.pbn === NULL_PBN) {
      const leaf: LeafNode = {
        kind: "leaf",
        level: 0,
        entries: [{ key: new Uint8Array(key), value: new Uint8Array(value) }],
      };
      return this.writeNode(leaf);
    }
    const rootLevel = (await this.loadNode(root)).level;
    const split = await this.insertRecursive(root, key, value, 0);
    if (split.length === 1) return split[0]!.ref;
    return this.promoteSplitChildren(rootLevel + 1, split);
  }

  /** Insert a strictly key-sorted batch of entries with leaf-level coalescing. */
  async putSortedBatch(root: PhysicalRef, entries: readonly BTreeEntry[]): Promise<PhysicalRef> {
    if (entries.length === 0) return root;
    if (entries.length === 1) return this.put(root, entries[0]!.key, entries[0]!.value);
    for (const entry of entries) {
      if (4 + entry.key.byteLength + entry.value.byteLength > NODE_BODY_LIMIT) {
        throw new VfsErrnoError(Errno.EINVAL, "B+tree entry exceeds single 4 KiB page limit");
      }
    }
    if (root.pbn === NULL_PBN) {
      const cloned = entries.map((e) => ({
        key: new Uint8Array(e.key),
        value: new Uint8Array(e.value),
      }));
      return this.bulkLoadSorted(cloned);
    }
    const rootLevel = (await this.loadNode(root)).level;
    const split = await this.insertBatchRecursive(root, entries, 0, entries.length, 0);
    if (split.length === 1) return split[0]!.ref;
    return this.promoteSplitChildren(rootLevel + 1, split);
  }

  async delete(root: PhysicalRef, key: Uint8Array): Promise<PhysicalRef> {
    if (root.pbn === NULL_PBN) return root;
    const rootLevel = (await this.loadNode(root)).level;
    const res = await this.deleteRecursive(root, key, 0);
    if (!res.changed) return root;
    if (res.children.length === 0) return NULL_PHYSICAL_REF;
    if (res.children.length === 1) {
      return this.collapseSingleChildRoot(res.children[0]!.ref);
    }
    return this.promoteSplitChildren(rootLevel + 1, res.children);
  }

  /** Delete all entries whose keys start with `prefix` in a single CoW pass (O(height) blocks). */
  async deletePrefix(root: PhysicalRef, prefix: Uint8Array): Promise<PhysicalRef> {
    if (root.pbn === NULL_PBN) return NULL_PHYSICAL_REF;
    if (prefix.byteLength === 0) return NULL_PHYSICAL_REF;
    const rootLevel = (await this.loadNode(root)).level;
    const res = await this.deletePrefixRecursive(root, prefix, 0);
    if (!res.changed) return root;
    if (res.children.length === 0) return NULL_PHYSICAL_REF;
    if (res.children.length === 1) {
      return this.collapseSingleChildRoot(res.children[0]!.ref);
    }
    return this.promoteSplitChildren(rootLevel + 1, res.children);
  }

  private async deletePrefixRecursive(
    ref: PhysicalRef,
    prefix: Uint8Array,
    depth: number,
  ): Promise<{
    readonly changed: boolean;
    readonly children: InternalChild[];
    readonly singleNode?: BTreeNode;
  }> {
    if (depth >= MAX_TREE_HEIGHT) {
      throw new CorruptDiskError("CORRUPT_DISK", "B+tree height limit exceeded");
    }
    const node = await this.loadNode(ref);
    if (node.kind === "leaf") {
      const kept = node.entries.filter((e) => !hasKeyPrefix(e.key, prefix));
      if (kept.length === node.entries.length) return { changed: false, children: [] };
      if (kept.length === 0) return { changed: true, children: [] };
      const leaf: LeafNode = { kind: "leaf", level: 0, entries: kept };
      const written = await this.writeNode(leaf, ref.pbn);
      return { changed: true, children: [{ key: kept[0]!.key, ref: written }], singleNode: leaf };
    }
    const scan = await this.scanPrefixDeleteChildren(node.children, prefix, depth);
    if (!scan.changed) return { changed: false, children: [] };
    if (scan.nextChildren.length === 0) return { changed: true, children: [] };
    let nextChildren = scan.nextChildren;
    // First directly merge any newly adjacent boundary pairs across dropped whole subtrees!
    for (const leftPbn of scan.boundaryLeftPbns) {
      const leftIdx = nextChildren.findIndex((c) => c.ref.pbn === leftPbn);
      if (leftIdx < 0 || leftIdx + 1 >= nextChildren.length) continue;
      const compacted = await this.tryMergePair(nextChildren, leftIdx, false);
      if (compacted) nextChildren = compacted;
    }
    // Then compact any surviving underfull rewritten children against either sibling!
    for (const pbn of scan.candidatePbns) {
      const idx = nextChildren.findIndex((c) => c.ref.pbn === pbn);
      if (idx < 0) continue;
      const loaded = await this.loadNode(nextChildren[idx]!.ref);
      const compacted = await this.tryMergeWithSibling(nextChildren, idx, loaded);
      if (compacted) nextChildren = compacted;
    }
    return this.packInternalAfterDelete(node.level, nextChildren, ref.pbn);
  }

  private async scanPrefixDeleteChildren(
    children: readonly InternalChild[],
    prefix: Uint8Array,
    depth: number,
  ): Promise<{
    readonly changed: boolean;
    readonly nextChildren: InternalChild[];
    readonly candidatePbns: Set<bigint>;
    readonly boundaryLeftPbns: Set<bigint>;
  }> {
    let changed = false;
    const nextChildren: InternalChild[] = [];
    const candidatePbns = new Set<bigint>();
    const boundaryLeftPbns = new Set<bigint>();
    let droppedPrev = false;

    const recordDroppedBoundary = (): void => {
      droppedPrev = true;
      const leftNeighbor = nextChildren[nextChildren.length - 1];
      if (!leftNeighbor) return;
      candidatePbns.add(leftNeighbor.ref.pbn);
      boundaryLeftPbns.add(leftNeighbor.ref.pbn);
    };

    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      const nextSep = i + 1 < children.length ? children[i + 1]!.key : undefined;
      if (nextSep && compareBytes(nextSep, prefix) <= 0) {
        nextChildren.push(child);
        continue;
      }
      if (compareBytes(child.key, prefix) > 0 && !hasKeyPrefix(child.key, prefix)) {
        if (droppedPrev) candidatePbns.add(child.ref.pbn);
        nextChildren.push(...children.slice(i));
        break;
      }
      if (hasKeyPrefix(child.key, prefix) && nextSep && hasKeyPrefix(nextSep, prefix)) {
        changed = true;
        recordDroppedBoundary();
        continue;
      }
      const childRes = await this.deletePrefixRecursive(child.ref, prefix, depth + 1);
      if (!childRes.changed) {
        if (droppedPrev) candidatePbns.add(child.ref.pbn);
        droppedPrev = false;
        nextChildren.push(child);
        continue;
      }
      changed = true;
      if (childRes.children.length === 0) {
        recordDroppedBoundary();
        continue;
      }
      droppedPrev = false;
      nextChildren.push(...childRes.children);
      if (childRes.children.length === 1) candidatePbns.add(childRes.children[0]!.ref.pbn);
    }
    return { changed, nextChildren, candidatePbns, boundaryLeftPbns };
  }

  private async collapseSingleChildRoot(ref: PhysicalRef): Promise<PhysicalRef> {
    let current = ref;
    for (let depth = 0; depth < MAX_TREE_HEIGHT; depth++) {
      const loaded = await this.loadNode(current);
      if (loaded.kind !== "internal" || loaded.children.length !== 1) return current;
      current = loaded.children[0]!.ref;
    }
    return current;
  }

  private async promoteSplitChildren(
    startLevel: number,
    initial: InternalChild[],
  ): Promise<PhysicalRef> {
    let level = startLevel;
    let cur = initial;
    while (cur.length > 1) {
      if (level >= MAX_TREE_HEIGHT) {
        throw new VfsErrnoError(Errno.ENOSPC, "B+tree height limit exceeded");
      }
      cur = await this.packInternalChildren(level, cur);
      level++;
    }
    return cur[0]!.ref;
  }

  /** Collect every leaf entry in the tree in key order. */
  async scanAll(root: PhysicalRef): Promise<BTreeEntry[]> {
    const out: BTreeEntry[] = [];
    let afterKey: Uint8Array | undefined;
    while (true) {
      const batch = await this.scanPrefix(root, new Uint8Array(0), afterKey, 128);
      out.push(...batch);
      if (batch.length < 128) break;
      afterKey = batch[batch.length - 1]!.key;
    }
    return out;
  }

  /** Collect every physical PBN referenced by the tree (used by Storage 1B tracing GC). */
  async traceNodePbns(root: PhysicalRef, visit: (ref: PhysicalRef) => void): Promise<void> {
    if (root.pbn === NULL_PBN) return;
    await this.traceRecursive(root, visit, 0);
  }

  private async traceRecursive(
    ref: PhysicalRef,
    visit: (ref: PhysicalRef) => void,
    depth: number,
  ): Promise<void> {
    if (depth >= MAX_TREE_HEIGHT) {
      throw new CorruptDiskError("CORRUPT_DISK", "B+tree height overflow during trace");
    }
    visit(ref);
    const node = await this.loadNode(ref);
    if (node.kind === "leaf") return;
    for (const child of node.children) {
      await this.traceRecursive(child.ref, visit, depth + 1);
    }
  }

  private async collectPrefix(
    ref: PhysicalRef,
    prefix: Uint8Array,
    startKey: Uint8Array,
    afterKey: Uint8Array | undefined,
    limit: number,
    out: BTreeEntry[],
    depth: number,
  ): Promise<boolean> {
    if (depth >= MAX_TREE_HEIGHT) {
      throw new CorruptDiskError("CORRUPT_DISK", "B+tree exceeded maximum height");
    }
    const node = await this.loadNode(ref);
    if (node.kind === "leaf") {
      return this.collectFromLeaf(node, prefix, startKey, afterKey, limit, out);
    }
    const firstChild = findChildIndex(node.children, startKey);
    for (let i = firstChild; i < node.children.length; i++) {
      if (out.length >= limit) return false;
      const child = node.children[i]!;
      if (i > firstChild && prefix.byteLength > 0 && !hasKeyPrefix(child.key, prefix)) {
        if (compareBytes(child.key, prefix) > 0) return false;
      }
      const keepGoing = await this.collectPrefix(
        child.ref,
        prefix,
        startKey,
        afterKey,
        limit,
        out,
        depth + 1,
      );
      if (!keepGoing) return false;
    }
    return true;
  }

  private collectFromLeaf(
    node: LeafNode,
    prefix: Uint8Array,
    startKey: Uint8Array,
    afterKey: Uint8Array | undefined,
    limit: number,
    out: BTreeEntry[],
  ): boolean {
    const rawIdx = binarySearchLeaf(node.entries, startKey);
    const startIdx = rawIdx >= 0 ? rawIdx : ~rawIdx;
    for (let i = startIdx; i < node.entries.length; i++) {
      const entry = node.entries[i]!;
      if (afterKey && compareBytes(entry.key, afterKey) <= 0) continue;
      if (prefix.byteLength > 0 && !hasKeyPrefix(entry.key, prefix)) {
        return false;
      }
      out.push({ key: new Uint8Array(entry.key), value: new Uint8Array(entry.value) });
      if (out.length >= limit) return false;
    }
    return true;
  }

  private async insertRecursive(
    ref: PhysicalRef,
    key: Uint8Array,
    value: Uint8Array,
    depth: number,
  ): Promise<InternalChild[]> {
    if (depth >= MAX_TREE_HEIGHT) {
      throw new CorruptDiskError("CORRUPT_DISK", "B+tree height overflow on insert");
    }
    const node = await this.loadNode(ref);
    if (node.kind === "leaf") {
      return this.insertIntoLeaf(node, key, value, ref.pbn);
    }
    const childIdx = findChildIndex(node.children, key);
    const updatedChildren = await this.insertRecursive(
      node.children[childIdx]!.ref,
      key,
      value,
      depth + 1,
    );
    const nextChildren = node.children.slice();
    nextChildren.splice(childIdx, 1, ...updatedChildren);
    return this.packInternalChildren(node.level, nextChildren, ref.pbn);
  }

  private async insertBatchRecursive(
    ref: PhysicalRef,
    entries: readonly BTreeEntry[],
    start: number,
    end: number,
    depth: number,
  ): Promise<InternalChild[]> {
    if (depth >= MAX_TREE_HEIGHT) {
      throw new CorruptDiskError("CORRUPT_DISK", "B+tree height overflow on batch insert");
    }
    const node = await this.loadNode(ref);
    if (node.kind === "leaf") {
      return this.insertBatchIntoLeaf(node, entries, start, end, ref.pbn);
    }
    const nextChildren: InternalChild[] = [];
    let cursor = start;
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i]!;
      const nextSep = i + 1 < node.children.length ? node.children[i + 1]!.key : undefined;
      if (cursor >= end || (nextSep && compareBytes(entries[cursor]!.key, nextSep) >= 0)) {
        nextChildren.push(child);
        continue;
      }
      let sliceEnd = end;
      if (nextSep) {
        sliceEnd = findFirstGreaterOrEqual(entries, cursor, end, nextSep);
      }
      const updated = await this.insertBatchRecursive(
        child.ref,
        entries,
        cursor,
        sliceEnd,
        depth + 1,
      );
      nextChildren.push(...updated);
      cursor = sliceEnd;
    }
    return this.packInternalChildren(node.level, nextChildren, ref.pbn);
  }

  private async insertBatchIntoLeaf(
    node: LeafNode,
    entries: readonly BTreeEntry[],
    start: number,
    end: number,
    reusePbn: bigint,
  ): Promise<InternalChild[]> {
    const merged: BTreeEntry[] = [];
    let a = 0;
    let b = start;
    const oldEntries = node.entries;
    while (a < oldEntries.length && b < end) {
      const cmp = compareBytes(oldEntries[a]!.key, entries[b]!.key);
      if (cmp < 0) {
        merged.push(oldEntries[a++]!);
        continue;
      }
      const incoming = entries[b++]!;
      merged.push({ key: new Uint8Array(incoming.key), value: new Uint8Array(incoming.value) });
      if (cmp === 0) a++;
    }
    while (a < oldEntries.length) merged.push(oldEntries[a++]!);
    while (b < end) {
      const incoming = entries[b++]!;
      merged.push({ key: new Uint8Array(incoming.key), value: new Uint8Array(incoming.value) });
    }
    const groups = partitionByBytes(
      merged,
      (e) => 4 + e.key.byteLength + e.value.byteLength,
      NODE_BODY_LIMIT,
    );
    const out: InternalChild[] = [];
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i]!;
      const ref = await this.writeNode(
        { kind: "leaf", level: 0, entries: group },
        i === 0 ? reusePbn : undefined,
      );
      out.push({ key: group[0]!.key, ref });
    }
    return out;
  }

  private async insertIntoLeaf(
    node: LeafNode,
    key: Uint8Array,
    value: Uint8Array,
    reusePbn: bigint,
  ): Promise<InternalChild[]> {
    const nextEntries = node.entries.slice();
    const idx = binarySearchLeaf(nextEntries, key);
    const item: BTreeEntry = { key: new Uint8Array(key), value: new Uint8Array(value) };
    if (idx >= 0) nextEntries[idx] = item;
    else nextEntries.splice(~idx, 0, item);

    const groups = partitionByBytes(
      nextEntries,
      (e) => 4 + e.key.byteLength + e.value.byteLength,
      NODE_BODY_LIMIT,
    );
    const out: InternalChild[] = [];
    for (let i = 0; i < groups.length; i++) {
      const entries = groups[i]!;
      const ref = await this.writeNode(
        { kind: "leaf", level: 0, entries },
        i === 0 ? reusePbn : undefined,
      );
      out.push({ key: entries[0]!.key, ref });
    }
    return out;
  }

  private async packInternalChildren(
    level: number,
    children: InternalChild[],
    reusePbn?: bigint,
  ): Promise<InternalChild[]> {
    const groups = partitionByBytes(
      children,
      (c) => 2 + c.key.byteLength + REF_ENCODED_BYTES,
      NODE_BODY_LIMIT,
    );
    const out: InternalChild[] = [];
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i]!;
      const ref = await this.writeNode(
        { kind: "internal", level, children: group },
        i === 0 ? reusePbn : undefined,
      );
      out.push({ key: group[0]!.key, ref });
    }
    return out;
  }

  private async deleteRecursive(
    ref: PhysicalRef,
    key: Uint8Array,
    depth: number,
  ): Promise<{
    readonly changed: boolean;
    readonly children: InternalChild[];
    readonly singleNode?: BTreeNode;
  }> {
    if (depth >= MAX_TREE_HEIGHT) {
      throw new CorruptDiskError("CORRUPT_DISK", "B+tree height overflow on delete");
    }
    const node = await this.loadNode(ref);
    if (node.kind === "leaf") {
      const idx = binarySearchLeaf(node.entries, key);
      if (idx < 0) return { changed: false, children: [] };
      const nextEntries = node.entries.slice();
      nextEntries.splice(idx, 1);
      if (nextEntries.length === 0) return { changed: true, children: [] };
      const leaf: LeafNode = { kind: "leaf", level: 0, entries: nextEntries };
      const written = await this.writeNode(leaf, ref.pbn);
      return {
        changed: true,
        children: [{ key: nextEntries[0]!.key, ref: written }],
        singleNode: leaf,
      };
    }
    const childIdx = findChildIndex(node.children, key);
    const childRes = await this.deleteRecursive(node.children[childIdx]!.ref, key, depth + 1);
    if (!childRes.changed) return { changed: false, children: [] };

    const nextChildren = node.children.slice();
    if (childRes.children.length === 0) {
      nextChildren.splice(childIdx, 1);
      if (nextChildren.length === 0) return { changed: true, children: [] };
    } else if (childRes.singleNode && childRes.children.length === 1) {
      nextChildren[childIdx] = childRes.children[0]!;
      const compacted = await this.tryMergeWithSibling(nextChildren, childIdx, childRes.singleNode);
      if (compacted) {
        return this.packInternalAfterDelete(node.level, compacted, ref.pbn);
      }
    } else {
      nextChildren.splice(childIdx, 1, ...childRes.children);
    }
    return this.packInternalAfterDelete(node.level, nextChildren, ref.pbn);
  }

  private async packInternalAfterDelete(
    level: number,
    children: InternalChild[],
    reusePbn?: bigint,
  ): Promise<{
    readonly changed: true;
    readonly children: InternalChild[];
    readonly singleNode?: BTreeNode;
  }> {
    const packed = await this.packInternalChildren(level, children, reusePbn);
    if (packed.length === 1) {
      return {
        changed: true,
        children: packed,
        singleNode: { kind: "internal", level, children },
      };
    }
    return { changed: true, children: packed };
  }

  private async tryMergePair(
    children: InternalChild[],
    leftIdx: number,
    requireUnderflow: boolean,
  ): Promise<InternalChild[] | undefined> {
    if (leftIdx < 0 || leftIdx + 1 >= children.length) return undefined;
    const left = await this.loadNode(children[leftIdx]!.ref);
    const right = await this.loadNode(children[leftIdx + 1]!.ref);
    if (left.kind !== right.kind || left.level !== right.level) return undefined;
    const out = children.slice();
    if (left.kind === "leaf" && right.kind === "leaf") {
      if (
        requireUnderflow &&
        leafSize(left.entries) > NODE_BODY_LIMIT / 3 &&
        leafSize(right.entries) > NODE_BODY_LIMIT / 3
      ) {
        return undefined;
      }
      const merged = left.entries.concat(right.entries);
      if (leafSize(merged) > NODE_BODY_LIMIT) return undefined;
      const mergedRef = await this.writeNode({ kind: "leaf", level: 0, entries: merged });
      out.splice(leftIdx, 2, { key: merged[0]!.key, ref: mergedRef });
      return out;
    }
    if (left.kind === "internal" && right.kind === "internal") {
      if (
        requireUnderflow &&
        internalSize(left.children) > NODE_BODY_LIMIT / 3 &&
        internalSize(right.children) > NODE_BODY_LIMIT / 3
      ) {
        return undefined;
      }
      const merged = left.children.concat(right.children);
      if (internalSize(merged) > NODE_BODY_LIMIT) return undefined;
      const mergedRef = await this.writeNode({
        kind: "internal",
        level: left.level,
        children: merged,
      });
      out.splice(leftIdx, 2, { key: merged[0]!.key, ref: mergedRef });
      return out;
    }
    return undefined;
  }

  private async tryMergeWithSibling(
    children: InternalChild[],
    childIdx: number,
    updatedChild: BTreeNode,
  ): Promise<InternalChild[] | undefined> {
    if (children.length < 2) return undefined;
    const isUnderflow =
      updatedChild.kind === "leaf"
        ? leafSize(updatedChild.entries) <= NODE_BODY_LIMIT / 3
        : internalSize(updatedChild.children) <= NODE_BODY_LIMIT / 3;
    if (!isUnderflow) return undefined;
    if (childIdx > 0) {
      const mergedLeft = await this.tryMergePair(children, childIdx - 1, false);
      if (mergedLeft) return mergedLeft;
    }
    if (childIdx + 1 < children.length) {
      return this.tryMergePair(children, childIdx, false);
    }
    return undefined;
  }

  private async loadNode(ref: PhysicalRef): Promise<BTreeNode> {
    const cached = this.cache.get(ref.pbn);
    if (cached) {
      if (cached.incarnation === ref.incarnation && cached.crc === ref.crc >>> 0) {
        this.cache.delete(ref.pbn);
        this.cache.set(ref.pbn, cached);
        return cached.node;
      }
      this.cache.delete(ref.pbn);
    }
    const borrowed = this.borrowFrom?.peekCachedNode(ref);
    if (borrowed) {
      this.cacheNode(ref, borrowed);
      return borrowed;
    }
    const page = await this.storage.readNode(ref);
    const decoded = decodeBTreePage(page, ref);
    this.cacheNode(ref, decoded);
    return decoded;
  }

  private async loadNodeDirect(ref: PhysicalRef): Promise<BTreeNode> {
    const page = this.storage.readNodeDirect
      ? await this.storage.readNodeDirect(ref)
      : await this.storage.readNode(ref);
    return decodeBTreePage(page, ref);
  }

  private async writeNode(node: BTreeNode, reusePbn?: bigint): Promise<PhysicalRef> {
    const incarnation = this.storage.nextIncarnation();
    const { page, crc } = encodeBTreePageWithCrc(node, incarnation);
    if (
      reusePbn !== undefined &&
      this.storage.canUpdateNodeInPlace?.(reusePbn) &&
      this.storage.updateNodeInPlace
    ) {
      const ref = this.storage.updateNodeInPlace(reusePbn, page, incarnation, crc);
      this.cacheNode(ref, node);
      return ref;
    }
    const ref = await this.storage.allocateAndWriteNode(page, incarnation, crc);
    this.cacheNode(ref, node);
    return ref;
  }

  /**
   * Build a balanced CoW B+tree bottom-up from strictly key-sorted entries.
   * Uses the exact same greedy byte-packing as `computeBulkLoadPageCount(entries)`,
   * guaranteeing the exact number of `writeNode()` allocations!
   */
  async bulkLoadSorted(entries: readonly BTreeEntry[]): Promise<PhysicalRef> {
    if (entries.length === 0) return NULL_PHYSICAL_REF;
    const leafGroups = packGreedyByBytes(entries, leafEntrySize, NODE_BODY_LIMIT);
    let children: InternalChild[] = [];
    for (const group of leafGroups) {
      const ref = await this.writeNode({ kind: "leaf", level: 0, entries: group });
      children.push({ key: group[0]!.key, ref });
    }
    let level = 1;
    while (children.length > 1) {
      if (level >= MAX_TREE_HEIGHT) {
        throw new VfsErrnoError(Errno.ENOSPC, "B+tree height limit exceeded during bulk load");
      }
      const groups = packGreedyByBytes(children, internalChildSize, NODE_BODY_LIMIT);
      const nextChildren: InternalChild[] = [];
      for (const group of groups) {
        const ref = await this.writeNode({ kind: "internal", level, children: group });
        nextChildren.push({ key: group[0]!.key, ref });
      }
      children = nextChildren;
      level++;
    }
    return children[0]!.ref;
  }

  /**
   * Bounded iterative traversal visiting every live metadata node (and leaf entries) in a B+tree
   * for §7.4 tracing GC. Validates every node's CRC-32 and incarnation. When `bypassCache: true`,
   * reads every node directly from disk so fallback corruption cannot be hidden by RAM caches.
   */
  async visitAllNodes(
    root: PhysicalRef,
    onNode: (ref: PhysicalRef, leafEntries?: readonly CachedBTreeEntry[]) => Promise<void> | void,
    options?: { readonly bypassCache?: boolean; readonly visitedNodes?: Set<bigint> },
  ): Promise<number> {
    if (root.pbn === NULL_PBN) return 0;
    const bypassCache = Boolean(options?.bypassCache);
    const visitedNodes = options?.visitedNodes;
    let visited = 0;
    const stack: { readonly ref: PhysicalRef; readonly depth: number }[] = [
      { ref: root, depth: 0 },
    ];
    while (stack.length > 0) {
      const top = stack.pop()!;
      if (visitedNodes?.has(top.ref.pbn)) continue;
      if (top.depth >= MAX_TREE_HEIGHT) {
        throw new CorruptDiskError("CORRUPT_DISK", "B+tree height limit exceeded during trace");
      }
      const node = bypassCache ? await this.loadNodeDirect(top.ref) : await this.loadNode(top.ref);
      visitedNodes?.add(top.ref.pbn);
      visited++;
      if (node.kind === "leaf") {
        await onNode(top.ref, node.entries);
        continue;
      }
      await onNode(top.ref, undefined);
      for (let i = node.children.length - 1; i >= 0; i--) {
        stack.push({ ref: node.children[i]!.ref, depth: top.depth + 1 });
      }
    }
    return visited;
  }

  /**
   * Relocate every B+tree metadata node located in `targetExtents` via CoW rewrite (for §7.4
   * sparse-extent compaction). Unchanged subtrees outside `targetExtents` are preserved in place.
   */
  async rewriteNodesInExtents(
    root: PhysicalRef,
    targetExtents: ReadonlySet<number>,
  ): Promise<{ readonly root: PhysicalRef; readonly relocatedNodes: number }> {
    if (root.pbn === NULL_PBN || targetExtents.size === 0) {
      return { root, relocatedNodes: 0 };
    }
    const res = await this.rewriteRecursive(root, targetExtents, 0);
    return { root: res.ref, relocatedNodes: res.relocated };
  }

  private async rewriteRecursive(
    ref: PhysicalRef,
    targetExtents: ReadonlySet<number>,
    depth: number,
  ): Promise<{ readonly ref: PhysicalRef; readonly changed: boolean; readonly relocated: number }> {
    if (depth >= MAX_TREE_HEIGHT) {
      throw new CorruptDiskError("CORRUPT_DISK", "B+tree height limit exceeded during compaction");
    }
    const node = await this.loadNode(ref);
    const inTarget = targetExtents.has(unpackPbn(ref.pbn).extent);
    if (node.kind === "leaf") {
      if (!inTarget) return { ref, changed: false, relocated: 0 };
      const rewritten = await this.writeNode(node);
      return { ref: rewritten, changed: true, relocated: 1 };
    }
    let anyChildChanged = false;
    let relocated = 0;
    const nextChildren: InternalChild[] = [];
    for (const child of node.children) {
      const childRes = await this.rewriteRecursive(child.ref, targetExtents, depth + 1);
      relocated += childRes.relocated;
      if (childRes.changed) anyChildChanged = true;
      nextChildren.push({ key: child.key, ref: childRes.ref });
    }
    if (!inTarget && !anyChildChanged) return { ref, changed: false, relocated: 0 };
    const rewritten = await this.writeNode({
      kind: "internal",
      level: node.level,
      children: nextChildren,
    });
    return { ref: rewritten, changed: true, relocated: relocated + 1 };
  }

  private cacheNode(ref: PhysicalRef, node: BTreeNode): void {
    if (this.maxCachedPages <= 0) return;
    if (this.cache.has(ref.pbn)) {
      this.cache.delete(ref.pbn);
    } else if (this.cache.size >= this.maxCachedPages) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(ref.pbn, { incarnation: ref.incarnation, crc: ref.crc >>> 0, node });
  }
}

function findFirstGreaterOrEqual(
  entries: readonly BTreeEntry[],
  start: number,
  end: number,
  target: Uint8Array,
): number {
  let lo = start;
  let hi = end;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareBytes(entries[mid]!.key, target) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Partition variable-size B+tree items into 1..k byte-fit chunks where EVERY chunk strictly
 * satisfies `chunkBytes <= limit` (never overflowing a 4 KiB page on skewed sizes like 1000+3500+100).
 */
function partitionByBytes<T>(
  items: readonly T[],
  itemBytes: (item: T) => number,
  limit: number,
): T[][] {
  let total = 0;
  for (const item of items) {
    const sz = itemBytes(item);
    if (sz > limit) throw new VfsErrnoError(Errno.EINVAL, "Single B+tree item exceeds page limit");
    total += sz;
  }
  if (total <= limit) return [items.slice()];
  const target = Math.min(limit, Math.ceil(total / 2));
  const groups: T[][] = [];
  let current: T[] = [];
  let curBytes = 0;
  for (const item of items) {
    const sz = itemBytes(item);
    if (current.length > 0 && curBytes + sz > limit) {
      groups.push(current);
      current = [item];
      curBytes = sz;
      continue;
    }
    current.push(item);
    curBytes += sz;
    if (groups.length === 0 && curBytes >= target) {
      groups.push(current);
      current = [];
      curBytes = 0;
    }
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

function leafEntrySize(entry: BTreeEntry): number {
  return 4 + entry.key.byteLength + entry.value.byteLength;
}

function internalChildSize(child: { readonly key: Uint8Array }): number {
  return 2 + child.key.byteLength + REF_ENCODED_BYTES;
}

function packGreedyByBytes<T>(
  items: readonly T[],
  itemBytes: (item: T) => number,
  limit: number,
): T[][] {
  const groups: T[][] = [];
  let current: T[] = [];
  let curBytes = 0;
  for (const item of items) {
    const sz = itemBytes(item);
    if (sz > limit) throw new VfsErrnoError(Errno.EINVAL, "Single B+tree item exceeds page limit");
    if (current.length > 0 && curBytes + sz > limit) {
      groups.push(current);
      current = [item];
      curBytes = sz;
      continue;
    }
    current.push(item);
    curBytes += sz;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** Exact deterministic page count written by `CowBTree.bulkLoadSorted(entries)`. */
export function computeBulkLoadPageCount(entries: readonly BTreeEntry[]): number {
  if (entries.length === 0) return 0;
  const leafGroups = packGreedyByBytes(entries, leafEntrySize, NODE_BODY_LIMIT);
  let totalPages = leafGroups.length;
  let keys = leafGroups.map((g) => ({ key: g[0]!.key }));
  let level = 1;
  while (keys.length > 1) {
    if (level >= MAX_TREE_HEIGHT) {
      throw new VfsErrnoError(Errno.ENOSPC, "B+tree height limit exceeded during bulk sizing");
    }
    const groups = packGreedyByBytes(keys, internalChildSize, NODE_BODY_LIMIT);
    totalPages += groups.length;
    keys = groups.map((g) => ({ key: g[0]!.key }));
    level++;
  }
  return totalPages;
}

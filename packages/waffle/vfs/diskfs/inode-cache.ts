import type { InodeId } from "../types.js";
import type { CowBTree } from "./btree.js";
import { decodeInode, type DiskInode } from "./codec.js";
import type { PhysicalRef } from "./format.js";
import { KeyTag, encodeU64Key } from "./keys.js";

const DEFAULT_INODE_CACHE_LIMIT = 4096;

/**
 * Bounded LRU of decoded inodes. Entries are private copies.
 *
 * `entries` holds published inodes: what reads see. While an op is in flight, its writes go to an
 * overlay instead (`undefined` marks a deleted inode), so a read never sees an inode the op has
 * not published yet. The op's own loads see the overlay first. `publishOp` folds the overlay into
 * `entries` once the op's roots are published; `discardOp` drops it with the op's rollback. An op
 * that touches more inodes than the cache holds stops tracking them: its loads read the working
 * tree, and publishing it empties `entries`.
 *
 * Every change to `entries` advances `generation`; installing a read does not. A published miss
 * captures the generation before its B-tree read and installs the decoded inode only if no change
 * landed while it waited, so a read against an older root never overwrites newer metadata or
 * brings back metadata a rollback cleared.
 */
export class DiskInodeCache {
  private readonly entries = new Map<InodeId, DiskInode>();
  private readonly limit: number;
  private generation = 0;
  private op: Map<InodeId, DiskInode | undefined> | undefined;
  private opOverflowed = false;

  constructor(limit = DEFAULT_INODE_CACHE_LIMIT) {
    this.limit = limit;
  }

  /** Buffer writes until `publishOp` or `discardOp`, keeping `entries` on the published inodes. */
  beginOp(): void {
    this.op = new Map();
    this.opOverflowed = false;
  }

  /** The op published its roots: its inodes are now what reads see. */
  publishOp(): void {
    const op = this.op;
    this.op = undefined;
    if (this.opOverflowed) {
      this.clear();
      return;
    }
    if (!op || op.size === 0) return;
    this.generation++;
    for (const [ino, node] of op) {
      if (node) this.install(node);
      else this.entries.delete(ino);
    }
  }

  /** The op rolled back: the published inodes were never touched. */
  discardOp(): void {
    this.op = undefined;
  }

  /**
   * An op nested in the in-flight one rolled back. The overlay mixes the outer op's writes, which
   * stand, with the nested op's, which do not; stop tracking it as if it had overflowed. The
   * published inodes stay, since neither op touched them.
   */
  forgetOpWrites(): void {
    if (!this.op) return;
    this.opOverflowed = true;
    this.op.clear();
  }

  remember(node: DiskInode): void {
    if (this.op) {
      this.noteOpWrite(node.ino, { ...node });
      return;
    }
    this.generation++;
    this.install(node);
  }

  private noteOpWrite(ino: InodeId, node: DiskInode | undefined): void {
    const op = this.op!;
    if (this.opOverflowed) return;
    if (op.size >= this.limit && !op.has(ino)) {
      this.opOverflowed = true;
      op.clear();
      return;
    }
    op.set(ino, node);
  }

  private install(node: DiskInode): void {
    if (this.entries.has(node.ino)) {
      this.entries.delete(node.ino);
    } else if (this.entries.size >= this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(node.ino, { ...node });
  }

  /**
   * Published inode, or decode it from `inodesRoot` and remember it. Pass `install: false` when
   * `inodesRoot` is a snapshot older than the published tree, so the cache never holds an inode
   * the published tree has since changed or deleted.
   */
  async load(
    btree: CowBTree,
    inodesRoot: PhysicalRef,
    ino: InodeId,
    install = true,
  ): Promise<DiskInode | undefined> {
    const cached = this.entries.get(ino);
    if (cached) return cached;
    const generation = this.generation;
    const raw = await btree.getRaw(inodesRoot, encodeU64Key(KeyTag.INODE, ino));
    if (!raw) return undefined;
    const decoded = decodeInode(raw);
    if (install && generation === this.generation) this.install(decoded);
    return decoded;
  }

  /**
   * The in-flight op's view: its own writes, else the published inode, which the op has not
   * changed, else a decode from the working `inodesRoot`.
   */
  async loadWorking(
    btree: CowBTree,
    inodesRoot: PhysicalRef,
    ino: InodeId,
  ): Promise<DiskInode | undefined> {
    const op = this.op;
    if (!op) return this.load(btree, inodesRoot, ino);
    if (op.has(ino)) return op.get(ino);
    const cached = this.opOverflowed ? undefined : this.entries.get(ino);
    if (cached) return cached;
    const raw = await btree.getRaw(inodesRoot, encodeU64Key(KeyTag.INODE, ino));
    if (!raw) return undefined;
    const decoded = decodeInode(raw);
    // A write that landed while this read waited is newer.
    if (op.has(ino)) return op.get(ino);
    if (!this.opOverflowed && op.size < this.limit) op.set(ino, decoded);
    return decoded;
  }

  /** The op's view of an inode without touching recency or reading the tree. */
  peek(ino: InodeId): DiskInode | undefined {
    if (this.op?.has(ino)) return this.op.get(ino);
    if (this.opOverflowed) return undefined;
    return this.entries.get(ino);
  }

  delete(ino: InodeId): void {
    if (this.op) {
      this.noteOpWrite(ino, undefined);
      return;
    }
    this.generation++;
    this.entries.delete(ino);
  }

  /** Forget everything, including the in-flight op's writes; its loads read the tree again. */
  clear(): void {
    this.generation++;
    this.entries.clear();
    this.op?.clear();
  }
}

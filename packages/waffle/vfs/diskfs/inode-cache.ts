import type { InodeId } from "../types.js";
import type { CowBTree } from "./btree.js";
import { decodeInode, type DiskInode } from "./codec.js";
import type { PhysicalRef } from "./format.js";
import { KeyTag, encodeU64Key } from "./keys.js";

const DEFAULT_INODE_CACHE_LIMIT = 4096;

/**
 * Bounded LRU of decoded inodes in the working inode tree. Entries are private copies.
 *
 * Every write (`remember`, `delete`, `clear`) advances `generation`; installing a read does not.
 * A miss captures the generation before its B-tree read and installs the decoded inode only if
 * no write landed while it waited, so a read against an older root never overwrites newer
 * metadata or brings back metadata a rollback cleared.
 */
export class DiskInodeCache {
  private readonly entries = new Map<InodeId, DiskInode>();
  private readonly limit: number;
  private generation = 0;

  constructor(limit = DEFAULT_INODE_CACHE_LIMIT) {
    this.limit = limit;
  }

  remember(node: DiskInode): void {
    this.generation++;
    this.install(node);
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
   * Cached inode, or decode it from `inodesRoot` and remember it. Pass `install: false` when
   * `inodesRoot` is a snapshot older than the working tree, so the cache never holds an inode the
   * working tree has since changed or deleted.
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

  /** Cached inode without touching recency or reading the tree. */
  peek(ino: InodeId): DiskInode | undefined {
    return this.entries.get(ino);
  }

  delete(ino: InodeId): void {
    this.generation++;
    this.entries.delete(ino);
  }

  clear(): void {
    this.generation++;
    this.entries.clear();
  }
}

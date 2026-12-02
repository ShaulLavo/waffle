import type { InodeId } from "../types.js";
import type { CowBTree } from "./btree.js";
import { decodeInode, type DiskInode } from "./codec.js";
import type { PhysicalRef } from "./format.js";
import { KeyTag, encodeU64Key } from "./keys.js";

const DEFAULT_INODE_CACHE_LIMIT = 4096;

/** Bounded LRU of decoded inodes in the working inode tree. Entries are private copies. */
export class DiskInodeCache {
  private readonly entries = new Map<InodeId, DiskInode>();
  private readonly limit: number;

  constructor(limit = DEFAULT_INODE_CACHE_LIMIT) {
    this.limit = limit;
  }

  remember(node: DiskInode): void {
    if (this.entries.has(node.ino)) {
      this.entries.delete(node.ino);
    } else if (this.entries.size >= this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(node.ino, { ...node });
  }

  /** Cached inode, or decode it from `inodesRoot` and remember it. */
  async load(
    btree: CowBTree,
    inodesRoot: PhysicalRef,
    ino: InodeId,
  ): Promise<DiskInode | undefined> {
    const cached = this.entries.get(ino);
    if (cached) return cached;
    const raw = await btree.getRaw(inodesRoot, encodeU64Key(KeyTag.INODE, ino));
    if (!raw) return undefined;
    const decoded = decodeInode(raw);
    this.remember(decoded);
    return decoded;
  }

  delete(ino: InodeId): void {
    this.entries.delete(ino);
  }

  clear(): void {
    this.entries.clear();
  }
}

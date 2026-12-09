import { Errno, VfsErrnoError } from "../errno.js";
import type { InodeId } from "../types.js";
import type { CowBTree } from "./btree.js";
import type { DiskInode } from "./codec.js";
import type { PhysicalRef } from "./format.js";
import type { ReadEpochs } from "./gc-pacer.js";
import type { DiskInodeCache } from "./inode-cache.js";
import { cloneRoots, type DiskfsRoots } from "./root-record.js";
import { NodeKinds } from "../../core/node-kinds.js";

/**
 * What diskfs reads see. Ops change the working roots as they go. While one is in flight, reads
 * keep the roots and inodes from before it, so they never see a state the op has not published,
 * nor pages its rollback frees. Pages the op allocated are out of their reach, so the op may
 * rewrite them in place at any time. A pending page from an earlier op is reachable, so the op
 * rewrites it only while no read is in flight, and holds reads that enter after the rewrite until
 * it ends (`ReadEpochs.holdNewReads`).
 *
 * An op that claims an inode for deletion holds new reads the same way, and keeps the claim until
 * it ends: a read that found the inode in the old roots then fails to pin it (`isClaimed`) and
 * walks again once the op has published.
 */
export class DiskReadView {
  private published: DiskfsRoots | undefined;
  private readonly opPages = new Set<bigint>();
  private readonly claims = new Map<InodeId, number>();

  constructor(
    private readonly btree: CowBTree,
    private readonly reads: ReadEpochs,
    private readonly inodes: DiskInodeCache,
    private readonly working: () => DiskfsRoots,
  ) {}

  /** Roots a read starting now should walk. Capture them once; ops change the working object. */
  get roots(): DiskfsRoots {
    return this.published ?? this.working();
  }

  /** The outermost op starts: reads keep today's roots and inodes until `endOp`. */
  beginOp(): void {
    this.published = cloneRoots(this.working());
    this.inodes.beginOp();
  }

  /** The outermost op ends, published or rolled back; held reads continue on the result. */
  endOp(publish: boolean): void {
    if (publish) this.inodes.publishOp();
    else this.inodes.discardOp();
    this.published = undefined;
    this.opPages.clear();
    this.claims.clear();
    this.reads.admitReads();
  }

  isClaimed(ino: InodeId): boolean {
    return this.claims.has(ino);
  }

  /** Claim an unpinned inode for deletion; pins on it fail until the claim ends. */
  claim(ino: InodeId): true {
    this.claims.set(ino, (this.claims.get(ino) ?? 0) + 1);
    if (this.published) this.reads.holdNewReads();
    return true;
  }

  /** An op's claims last until it ends; outside an op, as recovery runs, they end here. */
  releaseClaim(ino: InodeId): void {
    if (this.published) return;
    const next = (this.claims.get(ino) ?? 1) - 1;
    if (next > 0) this.claims.set(ino, next);
    else this.claims.delete(ino);
  }

  /** The in-flight op allocated metadata page `pbn`. */
  noteOpPage(pbn: bigint): void {
    if (this.published) this.opPages.add(pbn);
  }

  /** Whether an op may rewrite pending page `pbn` in place now. */
  canRewrite(pbn: bigint): boolean {
    return this.opPages.has(pbn) || !this.reads.busy;
  }

  /** Call before rewriting `pbn` in place: holds new reads if their roots can reach it. */
  rewriting(pbn: bigint): void {
    if (!this.opPages.has(pbn)) this.reads.holdNewReads();
  }

  /** A read's inode; `root` older than the published tree is read but never cached. */
  async inode(ino: InodeId, root: PhysicalRef = this.roots.inodes): Promise<DiskInode> {
    const node = await this.inodes.load(this.btree, root, ino, root === this.roots.inodes);
    if (!node) throw new VfsErrnoError(Errno.ENOENT, "Inode does not exist");
    return node;
  }

  async directory(ino: InodeId, root: PhysicalRef): Promise<DiskInode> {
    const node = await this.inode(ino, root);
    if (node.kind !== NodeKinds.DIRECTORY)
      throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory");
    return node;
  }
}

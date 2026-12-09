import { MutationKind, ROOT_CALLER, type FilesystemDriver, type InodeId } from "../types.js";
import type { ArchiveMetadata } from "./format.js";
import { NodeKinds } from "../../core/node-kinds.js";

const PAGE_BYTES = 4096;
const INODE_RECORD_BYTES = 16; // targetIno(8) + flags(1) + pad(1) + depth(2) + pathLen(4)
const INODE_RECORDS_PER_PAGE = PAGE_BYTES / INODE_RECORD_BYTES; // 256
const META_RECORD_BYTES = 48; // targetIno(8)+mode(4)+uid(4)+gid(4)+flags(4)+atime(8)+mtime(8)+ctime(8)
const META_RECORDS_PER_PAGE = Math.floor(PAGE_BYTES / META_RECORD_BYTES); // 85

export const PagedEntryKind = {
  DIRECTORY: 1,
  FILE: 2,
  SYMLINK: 3,
  FIFO: 4,
} as const;

type PagedEntryKindValue = (typeof PagedEntryKind)[keyof typeof PagedEntryKind];

export interface PagedInodeEntry {
  readonly targetIno: InodeId;
  readonly kind: PagedEntryKindValue;
  readonly inodeSeal: boolean;
  readonly treeSeal: boolean;
  readonly depth: number;
  readonly pathLen: number;
}

export interface PendingMetadataRestore {
  readonly targetIno: InodeId;
  readonly metadata: ArchiveMetadata;
}

/**
 * Spill backing for evicted 4 KiB pages.
 * In production workspace import, callers can supply a disk-backed temporary spill store;
 * in tests/default mode, an isolated backing store enforces the resident-RAM cache boundary
 * and exercises full serialize/deserialize eviction and reload paths.
 */
export interface PageSpillBacking {
  writePage(pageIndex: number, page: Uint8Array): Promise<void>;
  readPage(pageIndex: number): Promise<Uint8Array | undefined>;
  clear(): Promise<void>;
}

export class MemoryPageSpillBacking implements PageSpillBacking {
  private readonly pages = new Map<number, Uint8Array>();
  evictions = 0;
  reloads = 0;

  async writePage(pageIndex: number, page: Uint8Array): Promise<void> {
    this.evictions++;
    this.pages.set(pageIndex, page.slice());
  }

  async readPage(pageIndex: number): Promise<Uint8Array | undefined> {
    const existing = this.pages.get(pageIndex);
    if (!existing) return undefined;
    this.reloads++;
    return existing.slice();
  }

  async clear(): Promise<void> {
    this.pages.clear();
  }
}

let nextSpillSeq = 1;
const spillEnc = new TextEncoder();

/**
 * Unlinked-orphan driver-backed spill store (Spec §16.2):
 * Spills evicted 4 KiB pages into an unlinked temporary inode on the target `FilesystemDriver`
 * (disk-backed on `DiskfsDriver`), keeping ZERO evicted pages in JS heap memory and releasing
 * every temporary block automatically on `clear()` or crash recovery!
 */
export class DriverFileSpillBacking implements PageSpillBacking {
  private tempIno: InodeId | undefined;
  private readonly writtenPages = new Set<number>();
  evictions = 0;
  reloads = 0;

  constructor(private readonly driver: FilesystemDriver) {}

  async writePage(pageIndex: number, page: Uint8Array): Promise<void> {
    const ino = await this.ensureTempInode();
    this.evictions++;
    await this.driver.apply(ROOT_CALLER, {
      kind: MutationKind.WRITE,
      inode: ino,
      offset: BigInt(pageIndex) * BigInt(PAGE_BYTES),
      bytes: page,
      append: false,
    });
    this.writtenPages.add(pageIndex);
  }

  async readPage(pageIndex: number): Promise<Uint8Array | undefined> {
    if (this.tempIno === undefined || !this.writtenPages.has(pageIndex)) return undefined;
    const buf = new Uint8Array(PAGE_BYTES);
    const n = await this.driver.readRange(
      ROOT_CALLER,
      this.tempIno,
      BigInt(pageIndex) * BigInt(PAGE_BYTES),
      buf,
    );
    if (n <= 0) return undefined;
    this.reloads++;
    return buf;
  }

  async clear(): Promise<void> {
    this.writtenPages.clear();
    if (this.tempIno === undefined) return;
    const ino = this.tempIno;
    this.tempIno = undefined;
    this.driver.releaseOpen(ino);
  }

  private async ensureTempInode(): Promise<InodeId> {
    if (this.tempIno !== undefined) return this.tempIno;
    const name = spillEnc.encode(`.waffle-archive-spill-${nextSpillSeq++}-${Date.now()}`);
    const created = await this.driver.apply(ROOT_CALLER, {
      kind: MutationKind.CREATE,
      parent: this.driver.rootInode,
      name,
      nodeKind: NodeKinds.FILE,
      mode: 0o600,
      uid: 0,
      gid: 0,
      exclusive: true,
    });
    const ino = created.inode!.ino;
    this.driver.retainOpen(ino);
    // Immediately unlink while open-retained so the spill file is invisible in the namespace
    // and automatically reclaimed on `clear()` (`releaseOpen`) or crash recovery!
    await this.driver.apply(ROOT_CALLER, {
      kind: MutationKind.UNLINK,
      parent: this.driver.rootInode,
      name,
      expectTargetIno: ino,
    });
    this.tempIno = ino;
    return ino;
  }
}

class LruPagePool {
  private readonly cache = new Map<number, { data: Uint8Array; dirty: boolean }>();

  constructor(
    private readonly maxResidentPages: number,
    private readonly backing: PageSpillBacking,
  ) {}

  get residentBytes(): number {
    return this.cache.size * PAGE_BYTES;
  }

  async getPage(pageIndex: number, createIfMissing: boolean): Promise<Uint8Array | undefined> {
    const hit = this.cache.get(pageIndex);
    if (hit) {
      this.cache.delete(pageIndex);
      this.cache.set(pageIndex, hit);
      return hit.data;
    }
    const spilled = await this.backing.readPage(pageIndex);
    if (!spilled && !createIfMissing) return undefined;
    const data = spilled ?? new Uint8Array(PAGE_BYTES);
    await this.evictIfFull();
    this.cache.set(pageIndex, { data, dirty: false });
    return data;
  }

  markDirty(pageIndex: number): void {
    const hit = this.cache.get(pageIndex);
    if (hit) hit.dirty = true;
  }

  async clear(): Promise<void> {
    this.cache.clear();
    await this.backing.clear();
  }

  private async evictIfFull(): Promise<void> {
    while (this.cache.size >= this.maxResidentPages) {
      const oldest = this.cache.entries().next().value as
        | [number, { data: Uint8Array; dirty: boolean }]
        | undefined;
      if (!oldest) return;
      this.cache.delete(oldest[0]);
      if (oldest[1].dirty) {
        await this.backing.writePage(oldest[0], oldest[1].data);
      }
    }
  }
}

/**
 * Bounded-RAM paged table mapping strictly increasing archive inode IDs (1..N)
 * to restored destination inodes and seal/path attributes (Spec §16.2).
 */
export class PagedArchiveInodeMap {
  private readonly pool: LruPagePool;
  private count = 0n;

  constructor(maxResidentPages = 16, backing: PageSpillBacking = new MemoryPageSpillBacking()) {
    this.pool = new LruPagePool(Math.max(2, maxResidentPages), backing);
  }

  get residentBytes(): number {
    return this.pool.residentBytes;
  }

  async set(archiveIno: bigint, entry: PagedInodeEntry): Promise<void> {
    const zeroIdx = archiveIno - 1n;
    const pageIndex = Number(zeroIdx / BigInt(INODE_RECORDS_PER_PAGE));
    const slot = Number(zeroIdx % BigInt(INODE_RECORDS_PER_PAGE));
    const page = (await this.pool.getPage(pageIndex, true))!;
    const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
    const off = slot * INODE_RECORD_BYTES;
    const flags = (entry.kind & 0x0f) | (entry.inodeSeal ? 0x10 : 0) | (entry.treeSeal ? 0x20 : 0);
    view.setBigUint64(off, entry.targetIno, true);
    page[off + 8] = flags;
    page[off + 9] = 0;
    view.setUint16(off + 10, entry.depth & 0xffff, true);
    view.setUint32(off + 12, entry.pathLen >>> 0, true);
    this.pool.markDirty(pageIndex);
    if (archiveIno > this.count) this.count = archiveIno;
  }

  async get(archiveIno: bigint): Promise<PagedInodeEntry | undefined> {
    if (archiveIno < 1n || archiveIno > this.count) return undefined;
    const zeroIdx = archiveIno - 1n;
    const pageIndex = Number(zeroIdx / BigInt(INODE_RECORDS_PER_PAGE));
    const slot = Number(zeroIdx % BigInt(INODE_RECORDS_PER_PAGE));
    const page = await this.pool.getPage(pageIndex, false);
    if (!page) return undefined;
    const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
    const off = slot * INODE_RECORD_BYTES;
    const flags = page[off + 8]!;
    const kindCode = flags & 0x0f;
    if (kindCode === 0) return undefined;
    const kind = kindCode as PagedEntryKindValue;
    return {
      targetIno: view.getBigUint64(off, true),
      kind,
      inodeSeal: (flags & 0x10) !== 0,
      treeSeal: (flags & 0x20) !== 0,
      depth: view.getUint16(off + 10, true),
      pathLen: view.getUint32(off + 12, true),
    };
  }

  async clear(): Promise<void> {
    this.count = 0n;
    await this.pool.clear();
  }
}

/**
 * Bounded-RAM paged log of pending post-link metadata/seal restorations so final
 * reverse-order application never holds all entries in JS heap objects.
 */
export class PagedMetadataRestoreLog {
  private readonly pool: LruPagePool;
  private length = 0;

  constructor(maxResidentPages = 8, backing: PageSpillBacking = new MemoryPageSpillBacking()) {
    this.pool = new LruPagePool(Math.max(2, maxResidentPages), backing);
  }

  get size(): number {
    return this.length;
  }

  get residentBytes(): number {
    return this.pool.residentBytes;
  }

  async push(item: PendingMetadataRestore): Promise<void> {
    const idx = this.length++;
    const pageIndex = Math.floor(idx / META_RECORDS_PER_PAGE);
    const slot = idx % META_RECORDS_PER_PAGE;
    const page = (await this.pool.getPage(pageIndex, true))!;
    const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
    const off = slot * META_RECORD_BYTES;
    const flags = (item.metadata.inodeSeal ? 1 : 0) | (item.metadata.treeSeal ? 2 : 0);
    view.setBigUint64(off, item.targetIno, true);
    view.setUint32(off + 8, item.metadata.mode >>> 0, true);
    view.setUint32(off + 12, item.metadata.uid >>> 0, true);
    view.setUint32(off + 16, item.metadata.gid >>> 0, true);
    view.setUint32(off + 20, flags, true);
    view.setBigInt64(off + 24, item.metadata.atimeNs, true);
    view.setBigInt64(off + 32, item.metadata.mtimeNs, true);
    view.setBigInt64(off + 40, item.metadata.ctimeNs, true);
    this.pool.markDirty(pageIndex);
  }

  async get(idx: number): Promise<PendingMetadataRestore> {
    const pageIndex = Math.floor(idx / META_RECORDS_PER_PAGE);
    const slot = idx % META_RECORDS_PER_PAGE;
    const page = (await this.pool.getPage(pageIndex, false))!;
    const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
    const off = slot * META_RECORD_BYTES;
    const flags = view.getUint32(off + 20, true);
    return {
      targetIno: view.getBigUint64(off, true),
      metadata: {
        mode: view.getUint32(off + 8, true),
        uid: view.getUint32(off + 12, true),
        gid: view.getUint32(off + 16, true),
        inodeSeal: (flags & 1) !== 0,
        treeSeal: (flags & 2) !== 0,
        atimeNs: view.getBigInt64(off + 24, true),
        mtimeNs: view.getBigInt64(off + 32, true),
        ctimeNs: view.getBigInt64(off + 40, true),
      },
    };
  }

  async clear(): Promise<void> {
    this.length = 0;
    await this.pool.clear();
  }
}

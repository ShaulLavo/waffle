import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { BLOCK_SIZE, VfsEngine } from "../vfs/index.js";
import { BLOCKS_PER_EXTENT, DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js";
import type { BlockAddress } from "../vfs/diskfs/format.js";
import { ReadEpochs } from "../vfs/diskfs/gc-pacer.js";

// Above every `eventually` cap: a stuck checkpoint fails inside its test, so its cleanup runs.
setDefaultTimeout(30_000);

const CONTEXT = { contextKey: 1, uid: 0, gid: 0, umask: 0 };
const KEEP_BLOCKS = 32;
const SPARSE_EXTENT = 1;

/** Parks the next block read from one extent until released; later reads pass straight through. */
class ParkingDisk extends FaultingMemoryDisk {
  private park: { readonly extent: number; readonly until: Promise<void> } | undefined;
  parkedReads = 0;

  parkNextRead(extent: number, until: Promise<void>): void {
    this.park = { extent, until };
  }

  override async read(address: BlockAddress, into: Uint8Array): Promise<void> {
    const park = this.park;
    if (park?.extent === address.extent) {
      this.park = undefined;
      this.parkedReads++;
      await park.until;
    }
    return super.read(address, into);
  }
}

/** Waits for an outcome with a generous hang cap; never asserts on elapsed time. */
async function eventually(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Counts read drains until `restore`. */
function countDrains(): { readonly count: () => number; restore(): void } {
  const drain = ReadEpochs.prototype.drain;
  let drains = 0;
  ReadEpochs.prototype.drain = function (this: ReadEpochs) {
    drains++;
    return drain.call(this);
  };
  return {
    count: () => drains,
    restore() {
      ReadEpochs.prototype.drain = drain;
    },
  };
}

/** Whether `promise` has settled, checked without awaiting it. */
function tracked(promise: Promise<unknown>): () => boolean {
  let settled = false;
  void promise.finally(() => (settled = true)).catch(() => undefined);
  return () => settled;
}

function keepBytes(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(KEEP_BLOCKS * BLOCK_SIZE);
  for (let i = 0; i < bytes.byteLength; i++) bytes[i] = (i * 13) & 0xff;
  return bytes;
}

/**
 * keep.bin is the only live file left in data extent 1, so compaction moves it out and reclaims the
 * extent. Caches are off so every read reaches the disk.
 */
async function sparseVolume(): Promise<{
  readonly disk: ParkingDisk;
  readonly driver: DiskfsDriver;
  readonly ino: bigint;
}> {
  const disk = new ParkingDisk();
  const driver = await DiskfsDriver.open(disk, {
    autoGc: false,
    formatIfEmpty: true,
    maxBlocks: BigInt(BLOCKS_PER_EXTENT * 4),
    dataCacheLimit: 0,
    nodeCacheLimit: 0,
  });
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver });
  const root = await engine.openRoot("/");
  const keep = await root.open("keep.bin", { access: "write", create: true });
  await keep.write(keepBytes());
  await keep.close();
  const drop = await root.open("drop.bin", { access: "write", create: true });
  await drop.write(new Uint8Array(600 * BLOCK_SIZE).fill(0xdd));
  await drop.close();
  await root.sync();
  await root.unlink("drop.bin");
  await root.sync();
  await driver.rotateFallbackSlot();
  return { disk, driver, ino: (await root.stat("keep.bin")).ino };
}

describe("diskfs compaction keeps the blocks reads still reach", () => {
  test("a read in flight when compaction starts finishes on the bytes it started on", async () => {
    const { disk, driver, ino } = await sparseVolume();
    const release = Promise.withResolvers<void>();
    disk.parkNextRead(SPARSE_EXTENT, release.promise);
    const into = new Uint8Array(KEEP_BLOCKS * BLOCK_SIZE);
    const read = driver.readRange(CONTEXT, ino, 0n, into);
    // Settled in `finally`, so a failed assertion never leaves a rejected read or compaction behind.
    const pending: Promise<unknown>[] = [read];
    await eventually(() => disk.parkedReads > 0, "the read to reach extent 1");

    const drains = countDrains();
    try {
      const compaction = driver.compact({ maxFillRatio: 0.5 });
      pending.push(compaction);
      const settled = tracked(compaction);
      // Checkpoint: compaction either waits for the read, or (the bug) reclaimed its extent.
      await eventually(() => drains.count() > 0 || settled(), "compaction to wait for the read");
      expect(disk.listDurableExtentIds()).toContain(SPARSE_EXTENT);
      release.resolve();
      expect(await read).toBe(into.byteLength);
      expect(into).toEqual(keepBytes());
      const result = await compaction;
      expect(result.status).toBe("compacted");
      expect(result.targetExtents).toContain(SPARSE_EXTENT);
      expect(disk.listDurableExtentIds()).not.toContain(SPARSE_EXTENT);
    } finally {
      drains.restore();
      release.resolve();
      await Promise.allSettled(pending);
      await driver.release();
    }
  });

  test("a read that starts while compaction copies the extent finishes before it is reclaimed", async () => {
    const { disk, driver, ino } = await sparseVolume();
    const copy = Promise.withResolvers<void>();
    const reader = Promise.withResolvers<void>();
    const drains = countDrains();
    // Settled in `finally`, so a failed assertion never leaves a rejected read or compaction behind.
    const pending: Promise<unknown>[] = [];
    try {
      // Park compaction on its first copy out of extent 1, after its first collection drained.
      disk.parkNextRead(SPARSE_EXTENT, copy.promise);
      const compaction = driver.compact({ maxFillRatio: 0.5 });
      pending.push(compaction);
      const settled = tracked(compaction);
      await eventually(() => disk.parkedReads === 1, "compaction to copy from extent 1");
      const before = drains.count();

      // This read walks the roots from before the move, so its blocks are in extent 1.
      disk.parkNextRead(SPARSE_EXTENT, reader.promise);
      const into = new Uint8Array(KEEP_BLOCKS * BLOCK_SIZE);
      const read = driver.readRange(CONTEXT, ino, 0n, into);
      pending.push(read);
      await eventually(() => disk.parkedReads === 2, "the read to reach extent 1");
      copy.resolve();

      // Checkpoint: the collection after the move waits for the read, or (the bug) reclaimed it.
      await eventually(
        () => drains.count() > before || settled(),
        "compaction to wait for the read",
      );
      expect(disk.listDurableExtentIds()).toContain(SPARSE_EXTENT);
      reader.resolve();
      expect(await read).toBe(into.byteLength);
      expect(into).toEqual(keepBytes());
      expect((await compaction).relocatedDataBlocks).toBe(KEEP_BLOCKS);
      expect(disk.listDurableExtentIds()).not.toContain(SPARSE_EXTENT);
    } finally {
      drains.restore();
      copy.resolve();
      reader.resolve();
      await Promise.allSettled(pending);
      await driver.release();
    }
  });

  test("a pinned revision keeps the blocks compaction moved its file away from", async () => {
    const { disk, driver, ino } = await sparseVolume();
    const revision = await driver.captureRevision(CONTEXT, ino);

    const result = await driver.compact({ maxFillRatio: 0.5 });
    expect(result.status).toBe("compacted");
    expect(result.relocatedDataBlocks).toBe(KEEP_BLOCKS);
    const pages = await driver.readPages(revision, 0n, KEEP_BLOCKS);
    const read = new Uint8Array(KEEP_BLOCKS * BLOCK_SIZE);
    pages.forEach((page, index) => read.set(page, index * BLOCK_SIZE));
    expect(read).toEqual(keepBytes());

    // Once the revision is released, the old copy is garbage and the extent is reclaimed.
    driver.releaseRevision(revision);
    await driver.rotateFallbackSlot();
    await driver.collectGarbage();
    expect(disk.listDurableExtentIds()).not.toContain(SPARSE_EXTENT);
    await driver.release();
  });
});

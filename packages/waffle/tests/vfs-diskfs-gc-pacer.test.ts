import { describe, expect, test } from "bun:test";
import { BLOCK_SIZE, VfsEngine } from "../vfs/index.js";
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js";
import type { ExtentWriteBatchItem } from "../vfs/diskfs/disk.js";
import type { BlockAddress } from "../vfs/diskfs/format.js";
import { gcGrowthGoals, type GcPacerOptions } from "../vfs/diskfs/gc-pacer.js";

type Root = Awaited<ReturnType<VfsEngine["openRoot"]>>;

const FILE_BLOCKS = 64; // 256 KiB per file
const LIVE_FILES = 4; // 1 MiB live

async function mount(
  disk: FaultingMemoryDisk,
  autoGc: false | GcPacerOptions,
  formatIfEmpty = true,
): Promise<{ readonly driver: DiskfsDriver; readonly root: Root }> {
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty, autoGc });
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver });
  return { driver, root: await engine.openRoot("/") };
}

function fileBytes(file: number, generation: number): Uint8Array {
  const bytes = new Uint8Array(FILE_BLOCKS * BLOCK_SIZE);
  const view = new DataView(bytes.buffer);
  for (let offset = 0; offset < bytes.byteLength; offset += 4)
    view.setUint32(offset, (generation * 0x9e3779b1 + file * 0x85ebca6b + offset) >>> 0, true);
  return bytes;
}

async function writeFile(root: Root, name: string, bytes: Uint8Array): Promise<void> {
  const fd = await root.open(name, { access: "write", create: true, truncate: true });
  await fd.write(bytes);
  await fd.close();
}

/** Overwrite every live file once and commit: one round adds 1 MiB of garbage. */
async function churn(root: Root, generation: number): Promise<void> {
  for (let file = 0; file < LIVE_FILES; file++)
    await writeFile(root, `f${file}.bin`, fileBytes(file, generation));
  await root.sync();
}

async function expectLive(root: Root, generation: number): Promise<void> {
  for (let file = 0; file < LIVE_FILES; file++) {
    const { bytes } = await root.readFile(`f${file}.bin`);
    expect(bytes).toEqual(fileBytes(file, generation));
  }
}

/** Blocks the volume physically holds: what IndexedDB stores or OPFS files measure. */
function physicalBlocks(driver: DiskfsDriver): bigint {
  return driver.listExtentStates().reduce((sum, ext) => sum + BigInt(ext.allocatedBlocks), 0n);
}

/** Waits for an outcome with a generous hang cap; never asserts on elapsed time. */
async function eventually(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const LIVE_BLOCKS = BigInt(LIVE_FILES * FILE_BLOCKS);

describe("diskfs GC pacing: storage tracks live data, not bytes ever written", () => {
  test("sustained churn without idle time stays within 3 x live + the hard goal", async () => {
    const rounds = 40; // 40 MiB written over 1 MiB live
    const paced = await mount(new FaultingMemoryDisk(), { idleMs: 60_000 });
    const manual = await mount(new FaultingMemoryDisk(), false);
    let peak = 0n;
    for (let generation = 0; generation < rounds; generation++) {
      await churn(paced.root, generation);
      await churn(manual.root, generation);
      const blocks = physicalBlocks(paced.driver);
      if (blocks > peak) peak = blocks;
    }
    // Let the last queued hard-goal collection settle, then check the data it kept.
    await paced.driver.sync(paced.driver.currentMutationSeq());
    await expectLive(paced.root, rounds - 1);

    // Live data, plus what the fallback root still pins (up to one commit), plus the hard goal,
    // plus the commit that crosses it (up to one round), plus 1 MiB of tree and root pages.
    const { hard } = gcGrowthGoals(LIVE_BLOCKS);
    const metadataSlack = 256n;
    expect(peak).toBeLessThanOrEqual(3n * LIVE_BLOCKS + hard + metadataSlack);
    // Without pacing the same workload keeps every superseded block.
    expect(physicalBlocks(manual.driver)).toBeGreaterThan(BigInt(rounds) * LIVE_BLOCKS);
    await paced.driver.release();
    await manual.driver.release();
  });

  test("garbage below the hard goal is collected once commits go quiet", async () => {
    const { driver, root } = await mount(new FaultingMemoryDisk(), { idleMs: 20 });
    for (let generation = 0; generation < 3; generation++) await churn(root, generation);
    expect(driver.freeBlockCount).toBe(0n);
    // The fallback root still pins the previous round, so one round of garbage stays.
    await eventually(() => driver.freeBlockCount >= LIVE_BLOCKS, "an idle collection");
    await expectLive(root, 2);
    // A new round reuses the freed data blocks: only a few metadata pages may extend the volume.
    const before = physicalBlocks(driver);
    await churn(root, 3);
    expect(physicalBlocks(driver)).toBeLessThan(before + 16n);
    await expectLive(root, 3);
    await driver.release();
  });

  test("a quiet collection deletes extents that no longer hold live blocks", async () => {
    const disk = new FaultingMemoryDisk();
    const { driver, root } = await mount(disk, { idleMs: 20 });
    await churn(root, 0);
    // 2,100 blocks fill one 8 MiB data extent and spill into the next.
    await writeFile(root, "big.bin", new Uint8Array(2100 * BLOCK_SIZE).fill(0x5c));
    await root.sync();
    const extentsWithBig = disk.listDurableExtentIds().length;
    await root.unlink("big.bin");
    await root.sync();
    await root.unlink("f0.bin");
    await root.sync();
    await eventually(
      () => disk.listDurableExtentIds().length < extentsWithBig,
      "an empty extent to be deleted",
    );
    for (let file = 1; file < LIVE_FILES; file++) {
      const { bytes } = await root.readFile(`f${file}.bin`);
      expect(bytes).toEqual(fileBytes(file, 0));
    }
    await driver.release();
  });

  test("a remount collects garbage an earlier session left behind", async () => {
    const disk = new FaultingMemoryDisk();
    const first = await mount(disk, false);
    for (let generation = 0; generation < 6; generation++) await churn(first.root, generation);
    await first.driver.release();

    const second = await mount(disk.cloneAfterCrash(), { idleMs: 10 }, false);
    // Six rounds: five superseded, one of which the fallback root still pins.
    await eventually(() => second.driver.freeBlockCount >= 4n * LIVE_BLOCKS, "a mount collection");
    await expectLive(second.root, 5);
    await second.driver.release();
  });

  test("release cancels a pending idle collection", async () => {
    const disk = new FaultingMemoryDisk();
    const { driver, root } = await mount(disk, { idleMs: 30 });
    for (let generation = 0; generation < 3; generation++) await churn(root, generation);
    await driver.release();
    const published = disk.publishCount;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(disk.publishCount).toBe(published);
    expect(driver.freeBlockCount).toBe(0n);
  });
});

/** Captures the durable image a crash would leave before and after every mutating disk call. */
class CrashPointDisk extends FaultingMemoryDisk {
  capturing = false;
  readonly images: { readonly label: string; readonly disk: FaultingMemoryDisk }[] = [];

  private capture(label: string): void {
    if (this.capturing) this.images.push({ label, disk: this.cloneAfterCrash() });
  }

  private async around<T>(label: string, run: () => Promise<T>): Promise<T> {
    this.capture(`before ${label}`);
    const result = await run();
    this.capture(`after ${label}`);
    return result;
  }

  override write(address: BlockAddress, bytes: Uint8Array): Promise<void> {
    return this.around("write", () => super.write(address, bytes));
  }

  override writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    return this.around("writeBatch", () => super.writeBatch(items));
  }

  override publishRoot(
    expectedSequence: bigint,
    slot: 0 | 1,
    bytes: Uint8Array,
    finalBatch?: readonly ExtentWriteBatchItem[],
  ): Promise<void> {
    return this.around("publishRoot", () =>
      super.publishRoot(expectedSequence, slot, bytes, finalBatch),
    );
  }

  override truncateExtent(extent: number, blockCount: number): Promise<void> {
    return this.around("truncateExtent", () => super.truncateExtent(extent, blockCount));
  }

  override reclaimExtent(extent: number): Promise<void> {
    return this.around("reclaimExtent", () => super.reclaimExtent(extent));
  }
}

describe("diskfs GC crash consistency", () => {
  test("a crash at any disk write of a collection keeps every live byte, and recovery reuses space safely", async () => {
    const disk = new CrashPointDisk();
    const { driver, root } = await mount(disk, false);
    // Free intervals (overwritten files), a dead extent tail and a whole dead data extent.
    for (let generation = 0; generation < 3; generation++) await churn(root, generation);
    await writeFile(root, "big.bin", new Uint8Array(2100 * BLOCK_SIZE).fill(0x5c));
    await root.sync();
    await root.unlink("big.bin");
    await root.sync();
    await driver.rotateFallbackSlot();

    disk.capturing = true;
    const gc = await driver.collectGarbage({ minTailTruncateBlocks: 16 });
    disk.capturing = false;
    expect(gc.blocksReclaimed).toBeGreaterThan(2100n);
    expect(gc.extentsReclaimed + gc.extentsTruncated).toBeGreaterThan(0);
    expect(disk.images.length).toBeGreaterThan(6);
    await driver.release();

    for (const image of disk.images) {
      const recovered = await mount(image.disk, false, false);
      try {
        await expectLive(recovered.root, 2);
        // Run the interrupted collection to completion, then reuse what it freed.
        await recovered.driver.collectGarbage();
        await churn(recovered.root, 100);
        await churn(recovered.root, 101);
        await recovered.driver.collectGarbage();
        await expectLive(recovered.root, 101);
        const reopened = await mount(image.disk.cloneAfterCrash(), false, false);
        await expectLive(reopened.root, 101);
        await reopened.driver.release();
      } catch (error) {
        throw new Error(`Crash ${image.label}: ${String(error)}`, { cause: error });
      } finally {
        await recovered.driver.release().catch(() => undefined);
      }
    }
  });
});

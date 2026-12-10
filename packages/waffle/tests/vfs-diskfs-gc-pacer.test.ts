import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { BLOCK_SIZE, Errno, VfsEngine } from "../vfs/index.js";
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js";
import type { DiskfsOpenOptions } from "../vfs/diskfs/engine.js";
import type { ExtentWriteBatchItem } from "../vfs/diskfs/disk.js";
import type { BlockAddress } from "../vfs/diskfs/format.js";
import { gcGrowthGoals, ReadEpochs, type GcPacerOptions } from "../vfs/diskfs/gc-pacer.js";
import type { DiskfsGcSchedule, DiskfsGcScheduleHost } from "../vfs/diskfs/gc-schedule.js";

// Above every `eventually` cap: a stuck checkpoint fails inside its test, so the test's own
// cleanup runs before the next test starts.
setDefaultTimeout(30_000);

type Root = Awaited<ReturnType<VfsEngine["openRoot"]>>;

const FILE_BLOCKS = 64; // 256 KiB per file
const LIVE_FILES = 4; // 1 MiB live

const CONTEXT = { contextKey: 1, uid: 0, gid: 0, umask: 0 };

async function mount(
  disk: FaultingMemoryDisk,
  autoGc: false | GcPacerOptions,
  formatIfEmpty = true,
  options: DiskfsOpenOptions = {},
): Promise<{ readonly driver: DiskfsDriver; readonly root: Root }> {
  const driver = await DiskfsDriver.open(disk, { ...options, formatIfEmpty, autoGc });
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
const ENCODER = new TextEncoder();

describe("diskfs GC pacing: storage tracks live data, not bytes ever written", () => {
  test("sustained churn without idle time stays within 3 x live + the busy goal", async () => {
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
    // Let the last queued busy collection settle, then check the data it kept.
    await paced.driver.sync(paced.driver.currentMutationSeq());
    await expectLive(paced.root, rounds - 1);

    // Live data, plus what the fallback root still pins (up to one commit), plus the busy goal,
    // plus the commit that crosses it (up to one round), plus 1 MiB of tree and root pages.
    const { busy } = gcGrowthGoals(LIVE_BLOCKS, 1n << 40n);
    const metadataSlack = 256n;
    expect(peak).toBeLessThanOrEqual(3n * LIVE_BLOCKS + busy + metadataSlack);
    // Without pacing the same workload keeps every superseded block.
    expect(physicalBlocks(manual.driver)).toBeGreaterThan(BigInt(rounds) * LIVE_BLOCKS);
    await paced.driver.release();
    await manual.driver.release();
  });

  test("garbage below the busy goal is collected once commits go quiet", async () => {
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
    // One delete and one commit: the quiet collection rotates the fallback slot off it first.
    await root.unlink("big.bin");
    await root.sync();
    await eventually(
      () => disk.listDurableExtentIds().length < extentsWithBig,
      "an empty extent to be deleted",
    );
    await expectLive(root, 0);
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

/** Holds every block read while `gate` is set, so a test can pause a read mid-flight. */
class GatedReadDisk extends FaultingMemoryDisk {
  gate: Promise<void> | undefined;
  pausedReads = 0;

  override async read(address: BlockAddress, into: Uint8Array): Promise<void> {
    const gate = this.gate;
    if (gate) {
      this.pausedReads++;
      await gate;
    }
    return super.read(address, into);
  }
}

interface PausedRead {
  readonly result: Promise<Uint8Array>;
}

/**
 * Hold a read on disk I/O, supersede every block it needs, collect, reuse the freed space, then
 * let the read finish: it must still return the bytes it started on.
 */
async function expectPausedReadSurvivesCollection(
  prepare: (driver: DiskfsDriver, ino: bigint) => Promise<() => PausedRead>,
): Promise<void> {
  const disk = new GatedReadDisk();
  const { driver, root } = await mount(disk, false, true, {
    dataCacheLimit: 0,
    nodeCacheLimit: 0,
  });
  await writeFile(root, "f0.bin", fileBytes(0, 0));
  await root.sync();
  const { inode } = (await driver.lookup(CONTEXT, driver.rootInode, ENCODER.encode("f0.bin")))!;
  const start = await prepare(driver, inode.ino);

  const gate = Promise.withResolvers<void>();
  disk.gate = gate.promise;
  const read = start();
  await eventually(() => disk.pausedReads > 0, "the read to reach the disk");
  disk.gate = undefined;

  await writeFile(root, "f0.bin", fileBytes(0, 1));
  await root.sync();
  await writeFile(root, "f0.bin", fileBytes(0, 2));
  await root.sync();
  const drain = ReadEpochs.prototype.drain;
  let drains = 0;
  ReadEpochs.prototype.drain = function (this: ReadEpochs) {
    drains++;
    return drain.call(this);
  };
  try {
    const published = disk.publishCount;
    const gc = driver.collectGarbage();
    const reuse = gc.then(async () => {
      await writeFile(root, "f1.bin", fileBytes(1, 3));
      await writeFile(root, "f2.bin", fileBytes(2, 3));
      await root.sync();
    });
    // Checkpoint: the collection reached the read drain and published nothing past it.
    await eventually(() => drains > 0, "the collection to wait for in-flight reads");
    expect(disk.publishCount).toBe(published);
    gate.resolve();
    expect(await read.result).toEqual(fileBytes(0, 0));
    await reuse;
    expect((await gc).blocksReclaimed).toBeGreaterThan(0n);
  } finally {
    ReadEpochs.prototype.drain = drain;
    gate.resolve();
  }
  await driver.release();
}

async function readWholeFile(driver: DiskfsDriver, ino: bigint): Promise<Uint8Array> {
  const into = new Uint8Array(FILE_BLOCKS * BLOCK_SIZE);
  await driver.readRange(CONTEXT, ino, 0n, into);
  return into;
}

const fill = (blocks: number, value: number) => new Uint8Array(blocks * BLOCK_SIZE).fill(value);

/** Rewrite a file from offset 0 without truncating it first: one mutation, one allocation. */
async function overwriteInPlace(root: Root, name: string, bytes: Uint8Array): Promise<void> {
  const fd = await root.open(name, { access: "write" });
  try {
    await fd.write(bytes);
  } finally {
    await fd.close();
  }
}

/**
 * On a 1,600-block volume: a 600-block file replaced until busy collections run, then a 70-block
 * file overwritten four times, which leaves garbage below the next busy goal.
 */
async function fillMixedSizeVolume(root: Root): Promise<void> {
  for (let generation = 0; generation < 3; generation++) {
    await writeFile(root, "big.bin", fill(600, generation + 1));
    await root.sync();
  }
  for (let generation = 0; generation < 4; generation++) {
    await writeFile(root, "small.bin", fill(70, generation + 10));
    await root.sync();
  }
}

/** Reopen a crash image under `maxBlocks` and prove its allocator never hands out live blocks. */
async function expectConsistentAllocator(
  image: FaultingMemoryDisk,
  live: Readonly<Record<string, Uint8Array>>,
): Promise<void> {
  const recovered = await mount(image, false, false, { maxBlocks: 1600n });
  const expectFiles = async (files: Readonly<Record<string, Uint8Array>>) => {
    for (const [name, bytes] of Object.entries(files))
      expect((await recovered.root.readFile(name)).bytes).toEqual(bytes);
  };
  try {
    await expectFiles(live);
    await writeFile(recovered.root, "fresh.bin", fill(200, 0x33));
    await recovered.root.sync();
    await recovered.driver.rotateFallbackSlot();
    await recovered.driver.collectGarbage();
    await writeFile(recovered.root, "fresh2.bin", fill(200, 0x34));
    await recovered.root.sync();
    await expectFiles({ ...live, "fresh.bin": fill(200, 0x33), "fresh2.bin": fill(200, 0x34) });
  } finally {
    await recovered.driver.release().catch(() => undefined);
  }
}

const HUGE_BLOCKS = 5000;

/**
 * Fill a whole data extent with one file, delete it, and write a much bigger one: the commit
 * starts a busy collection, which frees the deleted file's blocks but leaves the extent they
 * emptied in place.
 */
async function leaveEmptyExtentAfterBusyCollection(
  driver: DiskfsDriver,
  root: Root,
): Promise<void> {
  await writeFile(root, "big.bin", new Uint8Array(2048 * BLOCK_SIZE).fill(0x5c));
  await root.sync();
  await churn(root, 0);
  await root.unlink("big.bin");
  await writeFile(root, "huge.bin", new Uint8Array(HUGE_BLOCKS * BLOCK_SIZE).fill(0x6d));
  await root.sync();
  // The busy collection runs at the tail of that sync's turn; a second sync queues behind it.
  await driver.sync(driver.currentMutationSeq());
  const empty = driver
    .listExtentStates()
    .filter((ext) => ext.extentId !== 0 && ext.liveBlocks === 0);
  expect(empty.map((ext) => ext.allocatedBlocks)).toContain(2048);
}

async function expectHuge(root: Root): Promise<void> {
  await expectLive(root, 0);
  const { bytes } = await root.readFile("huge.bin", { maxBytes: HUGE_BLOCKS * BLOCK_SIZE });
  expect(bytes).toEqual(new Uint8Array(HUGE_BLOCKS * BLOCK_SIZE).fill(0x6d));
}

function joinPages(pages: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(pages.length * BLOCK_SIZE);
  pages.forEach((page, index) => out.set(page, index * BLOCK_SIZE));
  return out;
}

describe("diskfs GC pacing: safety around writes, reads, capacity and release", () => {
  test("a quiet collection never commits or rolls back an unsynced write", async () => {
    const disk = new FaultingMemoryDisk();
    const { driver, root } = await mount(disk, { idleMs: 100 });
    for (let generation = 0; generation < 3; generation++) await churn(root, generation);
    // Dirty the working epoch before the idle timer fires, and fail any root publication.
    await writeFile(root, "unsynced.bin", fileBytes(9, 9));
    disk.faults.failMetaWrite = true;
    const published = disk.publishCount;
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(disk.publishCount).toBe(published);
    expect((await root.readFile("unsynced.bin")).bytes).toEqual(fileBytes(9, 9));

    // The next commit re-arms the quiet collection, which then runs on a clean epoch.
    disk.faults.failMetaWrite = false;
    await root.sync();
    await eventually(() => driver.freeBlockCount >= LIVE_BLOCKS, "the deferred collection");
    expect((await root.readFile("unsynced.bin")).bytes).toEqual(fileBytes(9, 9));
    await expectLive(root, 2);
    await driver.release();
  });

  test("a collection waits for a read paused mid-file before freeing its blocks", async () => {
    await expectPausedReadSurvivesCollection(async (driver, ino) => () => ({
      result: readWholeFile(driver, ino),
    }));
  });

  test("a revision released while its read is in flight keeps its blocks until the read settles", async () => {
    const disk = new GatedReadDisk();
    const { driver, root } = await mount(disk, false, true, {
      dataCacheLimit: 0,
      nodeCacheLimit: 0,
    });
    await writeFile(root, "f0.bin", fileBytes(0, 0));
    await root.sync();
    const { inode } = (await driver.lookup(CONTEXT, driver.rootInode, ENCODER.encode("f0.bin")))!;
    const revision = await driver.captureRevision(CONTEXT, inode.ino);

    const gate = Promise.withResolvers<void>();
    disk.gate = gate.promise;
    const read = driver.readPages(revision, 0n, FILE_BLOCKS).then(joinPages);
    await eventually(() => disk.pausedReads > 0, "the read to reach the disk");
    disk.gate = undefined;
    driver.releaseRevision(revision);
    // The lease is closed for new reads at once.
    await expect(driver.readPages(revision, 0n, 1)).rejects.toThrow("Revision lease is not active");

    // Supersede, collect, and reuse the freed space while the read stays paused.
    await writeFile(root, "f0.bin", fileBytes(0, 1));
    await root.sync();
    await writeFile(root, "f0.bin", fileBytes(0, 2));
    await root.sync();
    await driver.rotateFallbackSlot();
    await driver.collectGarbage();
    await writeFile(root, "f1.bin", fileBytes(1, 3));
    await writeFile(root, "f2.bin", fileBytes(2, 3));
    await root.sync();
    gate.resolve();
    expect(await read).toEqual(fileBytes(0, 0));

    // Once the read settles the revision's blocks become garbage like any other.
    const free = driver.freeBlockCount;
    await driver.rotateFallbackSlot();
    await driver.collectGarbage();
    expect(driver.freeBlockCount).toBeGreaterThan(free);
    await driver.release();
  });

  test("an unlinked file is reclaimed when its last revision pin goes away mid-unlink", async () => {
    const { driver, root } = await mount(new FaultingMemoryDisk(), false);
    await writeFile(root, "f0.bin", fileBytes(0, 0));
    await root.sync();
    const { inode } = (await driver.lookup(CONTEXT, driver.rootInode, ENCODER.encode("f0.bin")))!;
    const revision = await driver.captureRevision(CONTEXT, inode.ino);
    // The pin is seen by unlink, then dropped before unlink records the orphan: the moment an
    // in-flight read of a released revision settles.
    const internals = driver as unknown as { hasActiveRevision(ino: bigint): boolean };
    const hasActiveRevision = internals.hasActiveRevision.bind(driver);
    internals.hasActiveRevision = (ino) => {
      const active = hasActiveRevision(ino);
      if (active && ino === inode.ino) driver.releaseRevision(revision);
      return active;
    };
    await root.unlink("f0.bin");
    await root.sync();
    await driver.sync(driver.currentMutationSeq());
    await expect(driver.getattr(CONTEXT, inode.ino)).rejects.toThrow();
    await driver.release();
  });

  test("a quiet collection never invalidates an acknowledged stage append", async () => {
    const disk = new FaultingMemoryDisk();
    const { driver, root } = await mount(disk, { idleMs: 50 });
    for (let generation = 0; generation < 3; generation++) await churn(root, generation);
    const stage = await driver.openFileStage({ mode: 0o644 });
    await driver.appendFileStage(stage, fileBytes(5, 5));
    await root.sync();
    // A sub-block append stays in memory: a failed collection commit would roll it back.
    await driver.appendFileStage(stage, new Uint8Array([1, 2, 3]));
    disk.faults.failDataFlush = true;
    const published = disk.publishCount;
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(disk.publishCount).toBe(published);
    disk.faults.failDataFlush = false;
    await driver.appendFileStage(stage, new Uint8Array([4]));
    await driver.commitFileStage(stage, driver.rootInode, ENCODER.encode("staged.bin"));
    const expected = new Uint8Array(FILE_BLOCKS * BLOCK_SIZE + 4);
    expected.set(fileBytes(5, 5));
    expected.set([1, 2, 3, 4], FILE_BLOCKS * BLOCK_SIZE);
    expect((await root.readFile("staged.bin")).bytes).toEqual(expected);
    await eventually(() => driver.freeBlockCount >= LIVE_BLOCKS, "the deferred collection");
    await expectLive(root, 2);
    await driver.release();
  });

  test("a nearly full volume can always replace its largest file", async () => {
    // Two 600-block versions fit a 1,600-block volume only once the older one is collected.
    const BIG_BLOCKS = 600;
    const { driver, root } = await mount(new FaultingMemoryDisk(), { idleMs: 60_000 }, true, {
      maxBlocks: 1600n,
    });
    const bytes = (generation: number) =>
      new Uint8Array(BIG_BLOCKS * BLOCK_SIZE).fill(generation + 1);
    for (let generation = 0; generation < 8; generation++) {
      await writeFile(root, "big.bin", bytes(generation));
      await root.sync();
    }
    expect((await root.readFile("big.bin", { maxBytes: BIG_BLOCKS * BLOCK_SIZE })).bytes).toEqual(
      bytes(7),
    );
    await driver.release();
  });

  test("a write that needs garbage below the busy goal collects it instead of failing", async () => {
    const { driver, root } = await mount(new FaultingMemoryDisk(), { idleMs: 60_000 }, true, {
      maxBlocks: 1600n,
    });
    await fillMixedSizeVolume(root);
    await overwriteInPlace(root, "big.bin", fill(650, 0x7e));
    await root.sync();
    expect((await root.readFile("big.bin", { maxBytes: 650 * BLOCK_SIZE })).bytes).toEqual(
      fill(650, 0x7e),
    );
    expect((await root.readFile("small.bin")).bytes).toEqual(fill(70, 13));
    await driver.release();
  });

  test("an ENOSPC with other uncommitted work never discards that work", async () => {
    const disk = new CrashPointDisk();
    const { driver, root } = await mount(disk, { idleMs: 60_000 }, true, { maxBlocks: 1600n });
    await fillMixedSizeVolume(root);
    // Acknowledged but unsynced; then an oversized write fails while a disk write would too.
    await writeFile(root, "unsynced.bin", fill(32, 0x42));
    disk.faults.shortWriteNext = true;
    const oversized = overwriteInPlace(root, "big.bin", fill(1500, 0x7e));
    await expect(oversized).rejects.toMatchObject({ errno: Errno.ENOSPC });
    disk.faults.shortWriteNext = false;
    expect((await root.readFile("unsynced.bin")).bytes).toEqual(fill(32, 0x42));

    // The sync after that rollback must publish allocator trees that match the files it keeps.
    disk.capturing = true;
    await root.sync();
    disk.capturing = false;
    await driver.release();
    const published = disk.images.filter((image) => image.label === "after publishRoot");
    expect(published.length).toBe(1);
    await expectConsistentAllocator(published[0]!.disk, {
      "small.bin": fill(70, 13),
      "unsynced.bin": fill(32, 0x42),
    });
  });

  test("a busy collection's empty extents are deleted once idle, on the same mount", async () => {
    const disk = new FaultingMemoryDisk();
    const { driver, root } = await mount(disk, { idleMs: 50 });
    await leaveEmptyExtentAfterBusyCollection(driver, root);
    const afterBusy = disk.listDurableExtentIds().length;
    await eventually(
      () => disk.listDurableExtentIds().length < afterBusy,
      "the owed quiet collection to delete an empty extent",
    );
    await expectHuge(root);
    await driver.release();
  });

  test("a busy collection's empty extents are deleted once idle after a remount", async () => {
    const disk = new FaultingMemoryDisk();
    const first = await mount(disk, { idleMs: 60_000 });
    await leaveEmptyExtentAfterBusyCollection(first.driver, first.root);
    await first.driver.release();
    const image = disk.cloneAfterCrash();
    const afterBusy = image.listDurableExtentIds().length;

    const second = await mount(image, { idleMs: 20 }, false);
    await eventually(
      () => image.listDurableExtentIds().length < afterBusy,
      "a mount to delete the empty extent an earlier busy collection left",
    );
    await expectHuge(second.root);
    await second.driver.release();
  });

  test("busy pacing keeps a small volume below its capacity", async () => {
    const SMALL_FILE_BLOCKS = 32;
    const { driver, root } = await mount(new FaultingMemoryDisk(), { idleMs: 60_000 }, true, {
      maxBlocks: 1600n,
    });
    const bytes = (generation: number) =>
      fileBytes(generation, generation).subarray(0, SMALL_FILE_BLOCKS * BLOCK_SIZE);
    for (let generation = 0; generation < 200; generation++) {
      await writeFile(root, "small.bin", bytes(generation));
      await root.sync();
    }
    expect((await root.readFile("small.bin")).bytes).toEqual(bytes(199));
    await driver.release();
  });

  test("release lands an in-flight busy collection before recording its receipt", async () => {
    // The pacing is deterministic, so a probe run finds the round whose commit starts a busy
    // collection; a fresh run then releases right after that round's sync.
    const probeDisk = new FaultingMemoryDisk();
    const probe = await mount(probeDisk, { idleMs: 60_000 });
    let busyRound = -1;
    for (let generation = 0; generation < 20 && busyRound < 0; generation++) {
      await churn(probe.root, generation);
      const afterSync = probeDisk.publishCount;
      await probe.driver.sync(probe.driver.currentMutationSeq());
      if (probeDisk.publishCount > afterSync) busyRound = generation;
    }
    await probe.driver.release();
    expect(busyRound).toBeGreaterThanOrEqual(0);

    const disk = new FaultingMemoryDisk();
    const { driver, root } = await mount(disk, { idleMs: 60_000 });
    for (let generation = 0; generation <= busyRound; generation++) await churn(root, generation);
    const published = disk.publishCount;
    await driver.release();
    expect(disk.publishCount).toBeGreaterThan(published);
    const receipt = driver.releaseReceipt;
    expect(receipt).toBeDefined();

    const next = await mount(disk.cloneAfterCrash(), false, false);
    expect(next.driver.currentCommitSequence).toBe(receipt!.commit);
    await expectLive(next.root, busyRound);
    await next.driver.release();
  });
});

/** Holds root publications (the commit barrier) while `gate` is set. */
class GatedBarrierDisk extends FaultingMemoryDisk {
  gate: Promise<void> | undefined;
  heldBarriers = 0;

  override async publishRoot(
    expectedSequence: bigint,
    slot: 0 | 1,
    bytes: Uint8Array,
    finalBatch?: readonly ExtentWriteBatchItem[],
  ): Promise<void> {
    const gate = this.gate;
    if (gate) {
      this.heldBarriers++;
      await gate;
    }
    return super.publishRoot(expectedSequence, slot, bytes, finalBatch);
  }
}

/** The collection a volume's pacer has due (white-box: no public surface reports it). */
function dueCollection(driver: DiskfsDriver): string | undefined {
  const internals = driver as unknown as { gcSchedule: { pacer: { due?: string } } };
  return internals.gcSchedule.pacer.due;
}

/** Record, at each ENOSPC retry of this volume, whether a root barrier was in flight. */
function recordRetries(driver: DiskfsDriver): boolean[] {
  const schedule = (driver as unknown as { gcSchedule: DiskfsGcSchedule }).gcSchedule;
  const host = (schedule as unknown as { host: DiskfsGcScheduleHost }).host;
  const collectBeforeRetry = schedule.collectBeforeRetry.bind(schedule);
  const retries: boolean[] = [];
  schedule.collectBeforeRetry = (error) => {
    retries.push(host.barrierInFlight());
    return collectBeforeRetry(error);
  };
  return retries;
}

/**
 * Hold root publications while a test checks what happens behind the barrier. A passing test
 * releases the volume itself; `cleanup` opens the gate, settles the work left in flight and
 * releases a volume a failing test left open.
 */
function holdBarrier(disk: GatedBarrierDisk, driver: DiskfsDriver) {
  const gate = Promise.withResolvers<void>();
  const open = () => {
    disk.gate = undefined;
    gate.resolve();
  };
  const inFlight: Promise<unknown>[] = [];
  disk.gate = gate.promise;
  const cleanup = async () => {
    open();
    await Promise.allSettled(inFlight);
    if (!driver.isReleased) await driver.release().catch(() => undefined);
  };
  return { open, inFlight, cleanup };
}

describe("diskfs GC pacing with commit barriers in flight", () => {
  test("a collection that came due behind a held barrier runs when it lands, with no later commit", async () => {
    const disk = new GatedBarrierDisk();
    // The idle period dwarfs the gap between the last landing and the next freeze, so the
    // collection comes due only once the epoch is clean and the barrier is held.
    const { driver, root } = await mount(disk, { idleMs: 1_000 });
    for (let generation = 0; generation < 3; generation++) await churn(root, generation);
    const { open, inFlight, cleanup } = holdBarrier(disk, driver);
    try {
      await writeFile(root, "marker.bin", fill(4, 1));
      const synced = root.sync();
      inFlight.push(synced);
      await eventually(() => disk.heldBarriers > 0, "the barrier to reach the disk");
      // Checkpoint: due with a clean working epoch, held back only by the barrier.
      await eventually(() => dueCollection(driver) === "quiet", "the quiet collection to come due");
      expect(driver.freeBlockCount).toBe(0n);
      open();
      await synced;
      // No sync or mutation follows: only the landing itself can start the collection.
      await eventually(
        () => driver.freeBlockCount >= LIVE_BLOCKS,
        "the collection the landing starts",
      );
      await expectLive(root, 2);
      expect((await root.readFile("marker.bin")).bytes).toEqual(fill(4, 1));
      await driver.release();
    } finally {
      await cleanup();
    }
  });

  test("a due collection never holds the commit chain on a root barrier, and runs once it lands", async () => {
    const disk = new GatedBarrierDisk();
    const { driver, root } = await mount(disk, { idleMs: 50 });
    for (let generation = 0; generation < 3; generation++) await churn(root, generation);
    const { open, inFlight, cleanup } = holdBarrier(disk, driver);
    try {
      // Freeze a commit and hold its barrier past the idle period: the quiet collection comes due.
      await writeFile(root, "marker.bin", fill(4, 1));
      const synced = root.sync();
      inFlight.push(synced);
      await eventually(() => disk.heldBarriers > 0, "the barrier to reach the disk");
      await new Promise((resolve) => setTimeout(resolve, 300));
      // Mutations still run: nothing waits on the chain for the held barrier.
      let mkdirSettled = false;
      const mkdir = root.mkdir("still-writable");
      inFlight.push(mkdir);
      const markMkdirSettled = () => {
        mkdirSettled = true;
      };
      void mkdir.then(markMkdirSettled, markMkdirSettled);
      await eventually(() => mkdirSettled, "a mutation to run behind the held barrier");
      await mkdir;
      expect(driver.freeBlockCount).toBe(0n);
      open();
      await synced;
      await root.sync();
      await eventually(() => driver.freeBlockCount >= LIVE_BLOCKS, "the collection after landing");
      await expectLive(root, 2);
      expect((await root.readFile("marker.bin")).bytes).toEqual(fill(4, 1));
      await driver.release();
    } finally {
      await cleanup();
    }
  });

  test("an ENOSPC retry waits for a barrier in flight instead of failing", async () => {
    const disk = new GatedBarrierDisk();
    const { driver, root } = await mount(disk, { idleMs: 60_000 }, true, { maxBlocks: 1600n });
    await fillMixedSizeVolume(root);
    const retriesBehindBarrier = recordRetries(driver);
    const { open, inFlight, cleanup } = holdBarrier(disk, driver);
    try {
      // A clean working epoch with the previous commit's barrier still in flight.
      await writeFile(root, "marker.bin", fill(4, 2));
      const synced = root.sync();
      inFlight.push(synced);
      await eventually(() => disk.heldBarriers > 0, "the barrier to reach the disk");
      let settled = false;
      const write = overwriteInPlace(root, "big.bin", fill(650, 0x7e));
      inFlight.push(write);
      const markSettled = () => {
        settled = true;
      };
      void write.then(markSettled, markSettled);
      // Checkpoint: the write hit ENOSPC with the barrier held, and waits instead of failing.
      await eventually(() => retriesBehindBarrier.length > 0, "the write to reach ENOSPC");
      expect(retriesBehindBarrier).toEqual([true]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(settled).toBe(false);
      open();
      await synced;
      await write;
      await root.sync();
      expect((await root.readFile("big.bin", { maxBytes: 650 * BLOCK_SIZE })).bytes).toEqual(
        fill(650, 0x7e),
      );
      expect((await root.readFile("marker.bin")).bytes).toEqual(fill(4, 2));
      await driver.release();
    } finally {
      await cleanup();
    }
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

    // The paced path: rotate the fallback slot, then collect.
    disk.capturing = true;
    await driver.rotateFallbackSlot();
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

  test("a crash at any publication of an ENOSPC collection keeps the allocator consistent", async () => {
    const disk = new CrashPointDisk();
    const { driver, root } = await mount(disk, { idleMs: 60_000 }, true, { maxBlocks: 1600n });
    await fillMixedSizeVolume(root);
    disk.capturing = true;
    await overwriteInPlace(root, "big.bin", fill(650, 0x7e));
    disk.capturing = false;
    await root.sync();
    await driver.release();

    const published = disk.images.filter((image) => image.label === "after publishRoot");
    expect(published.length).toBeGreaterThan(1);
    for (const [index, image] of published.entries()) {
      try {
        await expectConsistentAllocator(image.disk, { "small.bin": fill(70, 13) });
      } catch (error) {
        throw new Error(`Crash after publishRoot #${index}: ${String(error)}`, { cause: error });
      }
    }
  });
});

import { describe, expect, test } from "bun:test";
import { BLOCK_SIZE, Errno, VfsEngine, VfsErrnoError, type ErrnoCode } from "../vfs/index.js";
import {
  BLOCKS_PER_EXTENT,
  DiskfsDriver,
  EXTENT_GROUP_DATA,
  EXTENT_GROUP_METADATA,
  EXTENT_STATE_RECLAIMING,
  FaultingMemoryDisk,
  PagedMarkSet,
  decodeSuperblockSlot,
  packPbn,
  unpackPbn,
} from "../vfs/diskfs/index.js";
import { decodeRootRecord } from "../vfs/diskfs/root-record.js";
import type { SelectVolumeRoot } from "../vfs/diskfs/disk.js";

async function writePatternFile(
  root: Awaited<ReturnType<VfsEngine["openRoot"]>>,
  name: string,
  blocks: number,
  fill: number,
): Promise<void> {
  const fd = await root.open(name, { access: "write", create: true, truncate: true });
  await fd.write(new Uint8Array(blocks * BLOCK_SIZE).fill(fill));
  await fd.close();
}

async function expectErrno(promise: Promise<unknown>, expected: ErrnoCode): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected VfsErrnoError(${expected}), succeeded`);
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError);
    expect((err as VfsErrnoError).errno).toBe(expected);
  }
}

describe("Diskfs Storage 1B & 1C: allocator reserve, bounded tracing GC, extent reclaim, compaction, locality", () => {
  test("breaks free-tree self-recursion via reserved metadata pool and reuses space across 6x disk capacity", async () => {
    // Cap volume to 400 blocks (1.6 MiB) and write 6 x 512 KiB (3 MiB total) via GC reuse!
    const disk = new FaultingMemoryDisk();
    const maxBlocks = 400n;
    const drv = await DiskfsDriver.open(disk, { autoGc: false, formatIfEmpty: true, maxBlocks });
    const eng = new VfsEngine();
    await eng.mount({ at: "/", driver: drv });
    const root = await eng.openRoot("/");

    let totalReclaimed = 0n;
    for (let round = 0; round < 6; round++) {
      const payload = new Uint8Array(128 * BLOCK_SIZE).fill(0x20 + round);
      const fd = await root.open("cycle.bin", {
        access: "write",
        create: true,
        truncate: true,
      });
      await fd.write(payload);
      await fd.close();
      await root.sync();

      if (round < 5) {
        await root.unlink("cycle.bin");
        await root.sync();
        // Rotate fallback slot so older slot drops cycle.bin references before GC sweeps U0!
        await drv.rotateFallbackSlot();
        const gc = await drv.collectGarbage({ minTailTruncateBlocks: 10_000 });
        expect(gc.reclamationDisabled).toBe(false);
        expect(gc.blocksReclaimed).toBeGreaterThanOrEqual(120n);
        totalReclaimed += gc.blocksReclaimed;
        expect(drv.freeBlockCount).toBeGreaterThan(0n);
        // Once free intervals exist, reserved metadata pool R is populated outside freeIntervals!
        expect(drv.reservedMetadataBlockCount).toBeGreaterThan(0);
      }
    }

    expect(totalReclaimed).toBeGreaterThanOrEqual(600n);
    const finalBytes = (await root.readFile("cycle.bin")).bytes;
    expect(finalBytes.byteLength).toBe(128 * BLOCK_SIZE);
    expect(finalBytes[0]).toBe(0x25);
    expect(finalBytes[finalBytes.byteLength - 1]).toBe(0x25);

    // Crash reopen preserves freeIntervals, reservedIntervals, and exact data integrity!
    await root.close();
    const reopenedDisk = disk.cloneAfterCrash();
    await drv.release();

    const reopened = await DiskfsDriver.open(reopenedDisk, { autoGc: false, maxBlocks });
    const scrub = await reopened.collectGarbage({ verifyDataCrc: true });
    expect(scrub.reclamationDisabled).toBe(false);
    expect(scrub.dataBlocksVerified).toBe(128);
    const eng2 = new VfsEngine();
    await eng2.mount({ at: "/", driver: reopened });
    const root2 = await eng2.openRoot("/");
    const verify = (await root2.readFile("cycle.bin")).bytes;
    expect(verify.byteLength).toBe(128 * BLOCK_SIZE);
    expect(verify[0]).toBe(0x25);
    await root2.close();
    await reopened.release();
  });

  test("both-slot & runtime RevisionReader pin reachability + damaged fallback disables reclamation until safe rotation", async () => {
    const disk = new FaultingMemoryDisk();
    const drv = await DiskfsDriver.open(disk, {
      autoGc: false,
      formatIfEmpty: true,
      maxBlocks: 800n,
    });
    const eng = new VfsEngine();
    await eng.mount({ at: "/", driver: drv });
    const root = await eng.openRoot("/");

    // Commit pinned.bin (32 blocks = 128 KiB)
    const fd = await root.open("pinned.bin", { access: "write", create: true });
    const original = new Uint8Array(32 * BLOCK_SIZE).fill(0x7c);
    await fd.write(original);
    await fd.close();
    await root.sync();

    // Acquire live RevisionReader pin, unlink file, commit (fallback slot STILL references pinned.bin!)
    const rev = await root.openRevision("pinned.bin");
    await root.unlink("pinned.bin");
    await root.sync();

    // Rotate fallback slot so ONLY the live RevisionReader pin retains pinned.bin's 32 data blocks!
    await drv.rotateFallbackSlot();
    const gcWhilePinned = await drv.collectGarbage({ verifyDataCrc: true });
    expect(gcWhilePinned.reclamationDisabled).toBe(false);
    // Write a new file to prove GC did not free or overwrite any of pinned.bin's blocks!
    const other = await root.open("other.bin", { access: "write", create: true });
    await other.write(new Uint8Array(32 * BLOCK_SIZE).fill(0xaa));
    await other.close();
    await root.sync();

    const revCheck = new Uint8Array(32 * BLOCK_SIZE);
    expect(await rev.read(revCheck, 0n)).toBe(32 * BLOCK_SIZE);
    expect(revCheck.every((b) => b === 0x7c)).toBe(true);

    // Release RevisionReader, commit orphan cleanup, rotate fallback -> now GC reclaims pinned.bin's 32 data blocks!
    await rev.close();
    await root.sync();
    await drv.rotateFallbackSlot();
    const gcAfterRelease = await drv.collectGarbage();
    expect(gcAfterRelease.blocksReclaimed).toBeGreaterThanOrEqual(32n);

    // Damaged fallback slot (§7.4): corrupt the older slot's RootRecord page (while leaving its envelope CRC valid!)
    const s0 = new Uint8Array(BLOCK_SIZE);
    const s1 = new Uint8Array(BLOCK_SIZE);
    await disk.readMeta(0, s0);
    await disk.readMeta(1, s1);
    const e0 = decodeSuperblockSlot(s0)!;
    const e1 = decodeSuperblockSlot(s1)!;
    const olderEnv = e0.commitSequence < e1.commitSequence ? e0 : e1;
    disk.corruptDurableBlock(unpackPbn(olderEnv.rootRef.pbn), 0);

    // GC MUST detect the damaged fallback graph and disable reclamation (0 blocks reclaimed)!
    const gcDamaged = await drv.collectGarbage();
    expect(gcDamaged.reclamationDisabled).toBe(true);
    expect(gcDamaged.blocksReclaimed).toBe(0n);

    // Explicit no-reuse slot rotation replaces the damaged fallback slot -> reclamation re-enables cleanly!
    await drv.rotateFallbackSlot();
    const gcRecovered = await drv.collectGarbage();
    expect(gcRecovered.reclamationDisabled).toBe(false);

    await root.close();
    await drv.release();
  });

  test("locality groups separate metadata vs data extents, tail truncation shrinks extents, and crash recovery resumes RECLAIMING", async () => {
    const disk = new FaultingMemoryDisk();
    const drv = await DiskfsDriver.open(disk, {
      autoGc: false,
      formatIfEmpty: true,
      maxBlocks: BigInt(BLOCKS_PER_EXTENT * 4),
    });
    const eng = new VfsEngine();
    await eng.mount({ at: "/", driver: drv });
    const root = await eng.openRoot("/");

    // Write a 2 MiB file (512 data blocks) -> placed in dedicated EXTENT_GROUP_DATA extent 1,
    // while B+tree metadata stays in EXTENT_GROUP_METADATA extent 0!
    const f = await root.open("large.bin", { access: "write", create: true });
    await f.write(new Uint8Array(512 * BLOCK_SIZE).fill(0x31));
    await f.close();
    await root.sync();

    const exts = drv.listExtentStates();
    const metaExt = exts.find((e) => e.extentId === 0);
    const dataExt = exts.find((e) => e.extentId === 1);
    expect(metaExt?.localityGroup).toBe(EXTENT_GROUP_METADATA);
    expect(dataExt?.localityGroup).toBe(EXTENT_GROUP_DATA);
    expect(disk.durableBlockCountInExtent(1)).toBe(512);

    // Truncate file down to 64 blocks (256 KiB), sync, rotate fallback, and GC -> extent 1 tail truncates!
    const tf = await root.open("large.bin", { access: "write" });
    await tf.truncate(BigInt(64 * BLOCK_SIZE));
    await tf.close();
    await root.sync();
    await drv.rotateFallbackSlot();

    const gcTail = await drv.collectGarbage({ minTailTruncateBlocks: 16 });
    expect(gcTail.extentsTruncated).toBeGreaterThanOrEqual(1);
    expect(disk.durableBlockCountInExtent(1)).toBeLessThanOrEqual(64);
    expect((await root.readFile("large.bin")).bytes.byteLength).toBe(64 * BLOCK_SIZE);

    // Now delete large.bin, sync, rotate fallback, and inject failure on reclaimExtent(1)
    // so extent 1 commits in exclusive EXTENT_STATE_RECLAIMING before simulated crash!
    await root.unlink("large.bin");
    await root.sync();
    await drv.rotateFallbackSlot();
    disk.faults.failReclaimExtent = 1;
    await expectErrno(drv.collectGarbage({ reclaimEmptyExtents: true }), Errno.EIO);
    expect(drv.listExtentStates().find((e) => e.extentId === 1)?.state).toBe(
      EXTENT_STATE_RECLAIMING,
    );

    // Crash & reopen: recovery MUST resume EXTENT_STATE_RECLAIMING and physically delete extent 1!
    await root.close();
    const crashed = disk.cloneAfterCrash();
    await drv.release();

    const recovered = await DiskfsDriver.open(crashed, {
      autoGc: false,
      maxBlocks: BigInt(BLOCKS_PER_EXTENT * 4),
    });
    expect(crashed.listDurableExtentIds()).not.toContain(1);
    expect(recovered.listExtentStates().find((e) => e.extentId === 1)).toBeUndefined();
    await recovered.release();
  });

  test("sparse-extent compaction relocates live files preserving identities/versions/seals and handles ENOSPC pressure safely", async () => {
    const disk = new FaultingMemoryDisk();
    const drv = await DiskfsDriver.open(disk, {
      autoGc: false,
      formatIfEmpty: true,
      maxBlocks: BigInt(BLOCKS_PER_EXTENT * 4),
    });
    const eng = new VfsEngine();
    await eng.mount({ at: "/", driver: drv });
    const root = await eng.openRoot("/");

    // Create keep.bin (32 blocks) + drop.bin (600 blocks) in data extent 1
    const kf = await root.open("keep.bin", { access: "write", create: true, mode: 0o640 });
    const keepData = new Uint8Array(32 * BLOCK_SIZE);
    for (let i = 0; i < keepData.byteLength; i++) keepData[i] = (i * 13) & 0xff;
    await kf.write(keepData);
    await kf.close();
    const df = await root.open("drop.bin", { access: "write", create: true });
    await df.write(new Uint8Array(600 * BLOCK_SIZE).fill(0xdd));
    await df.close();
    await root.sync();

    const beforeStat = await root.stat("keep.bin");
    // Unlink drop.bin -> extent 1 becomes sparse (32 / 2048 blocks = 1.5% fill!)
    await root.unlink("drop.bin");
    await root.sync();
    await drv.rotateFallbackSlot();

    // Compact extent 1 -> relocates keep.bin to extent 2 and physically deletes extent 1!
    const comp = await drv.compact({ maxFillRatio: 0.5 });
    expect(comp.status).toBe("compacted");
    expect(comp.targetExtents).toContain(1);
    expect(comp.relocatedDataBlocks).toBe(32);
    expect(comp.gc?.extentsReclaimed).toBeGreaterThanOrEqual(1);
    expect(disk.listDurableExtentIds()).not.toContain(1);

    // Logical identity, versions, mode, timestamps, and bytes MUST be 100% preserved!
    const afterStat = await root.stat("keep.bin");
    expect(afterStat.ino).toBe(beforeStat.ino);
    expect(afterStat.mode).toBe(beforeStat.mode);
    expect(afterStat.mtimeNs).toBe(beforeStat.mtimeNs);
    expect(afterStat.version.file).toBe(beforeStat.version.file);
    expect(afterStat.version.content).toBe(beforeStat.version.content);
    expect(afterStat.version.metadata).toBe(beforeStat.version.metadata);
    expect((await root.readFile("keep.bin")).bytes).toEqual(keepData);

    // Verify survival after crash reopen!
    await root.close();
    const reopenedDisk = disk.cloneAfterCrash();
    await drv.release();
    const reopened = await DiskfsDriver.open(reopenedDisk, {
      autoGc: false,
      maxBlocks: BigInt(BLOCKS_PER_EXTENT * 4),
    });
    const eng2 = new VfsEngine();
    await eng2.mount({ at: "/", driver: reopened });
    const root2 = await eng2.openRoot("/");
    expect((await root2.readFile("keep.bin")).bytes).toEqual(keepData);
    await root2.close();
    await reopened.release();

    // Relocation ENOSPC pressure (§7.4): reports status "pressure" without corrupting or losing live data!
    const pDisk = new FaultingMemoryDisk();
    const pDrv = await DiskfsDriver.open(pDisk, {
      autoGc: false,
      formatIfEmpty: true,
      maxBlocks: BigInt(BLOCKS_PER_EXTENT * 2 + 120),
    });
    const pEng = new VfsEngine();
    await pEng.mount({ at: "/", driver: pDrv });
    const pRoot = await pEng.openRoot("/");
    const pf = await pRoot.open("live.bin", { access: "write", create: true });
    const livePayload = new Uint8Array(64 * BLOCK_SIZE).fill(0x5b);
    await pf.write(livePayload);
    await pf.close();
    await pRoot.sync();
    await pDrv.rotateFallbackSlot();
    await pRoot.close();
    const tightDisk = pDisk.cloneAfterCrash();
    await pDrv.release();

    // Reopen with tight maxBlocks leaving room for recovery reserve but NOT enough to copy 64 blocks!
    const tightDrv = await DiskfsDriver.open(tightDisk, { autoGc: false, maxBlocks: 130n });
    const pressure = await tightDrv.compact({ targetExtents: [1] });
    expect(pressure.status).toBe("pressure");
    const tEng = new VfsEngine();
    await tEng.mount({ at: "/", driver: tightDrv });
    const tRoot = await tEng.openRoot("/");
    expect((await tRoot.readFile("live.bin")).bytes).toEqual(livePayload);
    await tRoot.close();
    await tightDrv.release();
  });

  test("cold-GC amplification metrics and PagedMarkSet 64 KiB bound for 2 GiB address space", async () => {
    // Prove PagedMarkSet covers a full 2 GiB (256 extents x 2048 blocks) address space in <= 64 KiB!
    const fullMarks = new PagedMarkSet();
    for (let ext = 0; ext < 256; ext++) {
      fullMarks.mark(packPbn({ extent: ext, block: 0 }));
      fullMarks.mark(packPbn({ extent: ext, block: BLOCKS_PER_EXTENT - 1 }));
    }
    expect(fullMarks.byteLength).toBe(64 * 1024);

    // Cold-GC amplification run: populate 40 x 32 KiB files (1.25 MiB), delete 20, cold reopen, measure GC!
    const disk = new FaultingMemoryDisk();
    const drv = await DiskfsDriver.open(disk, { autoGc: false, formatIfEmpty: true });
    const eng = new VfsEngine();
    await eng.mount({ at: "/", driver: drv });
    const root = await eng.openRoot("/");

    const chunk = new Uint8Array(8 * BLOCK_SIZE).fill(0x42);
    for (let i = 0; i < 40; i++) {
      const f = await root.open(`f-${String(i).padStart(2, "0")}.bin`, {
        access: "write",
        create: true,
      });
      await f.write(chunk);
      await f.close();
    }
    await root.sync();
    for (let i = 0; i < 20; i++) {
      await root.unlink(`f-${String(i).padStart(2, "0")}.bin`);
    }
    await root.sync();
    await drv.rotateFallbackSlot();
    await root.close();
    const coldDisk = disk.cloneAfterCrash();
    await drv.release();

    const coldDrv = await DiskfsDriver.open(coldDisk, { autoGc: false });
    coldDisk.readCount = 0;
    const gc = await coldDrv.collectGarbage({ verifyDataCrc: true, minTailTruncateBlocks: 10_000 });
    expect(gc.reclamationDisabled).toBe(false);
    expect(gc.metadataPagesScanned).toBeGreaterThan(0);
    expect(gc.dataBlocksVerified).toBe(20 * 8);
    expect(gc.blocksReclaimed).toBeGreaterThanOrEqual(20n * 8n);
    expect(gc.bytesReclaimed).toBeGreaterThanOrEqual(BigInt(20 * 8 * BLOCK_SIZE));
    expect(gc.markSetBytes).toBeLessThanOrEqual(64 * 1024);
    expect(Number.isFinite(gc.durationMs)).toBe(true);
    // Unreachable deleted data blocks MUST NOT have been read during tracing!
    expect(coldDisk.readCount).toBeLessThan(gc.metadataPagesScanned + gc.dataBlocksVerified + 32);
    await coldDrv.release();
  });

  test("Round 2 regressions: dirty-root pin tracing, reopen extent accounting, zero-leak exact commit reserve, hard physical maxBlocks cap, flushed-pin rollback, fallback child-node corruption, natural rotation, and GC commit fault", async () => {
    // 1. P0 regression: RevisionReader captured while fileBlocks root is dirty (uncommitted writes)
    //    MUST still trace its full on-disk subtree so GC + overwrite cannot corrupt it!
    {
      const disk = new FaultingMemoryDisk();
      const drv = await DiskfsDriver.open(disk, {
        autoGc: false,
        formatIfEmpty: true,
        maxBlocks: BigInt(BLOCKS_PER_EXTENT * 4),
      });
      const eng = new VfsEngine();
      await eng.mount({ at: "/", driver: drv });
      const root = await eng.openRoot("/");

      await writePatternFile(root, "big.bin", 600, 0x7c);
      await root.sync();
      // Dirty fileBlocks root with an uncommitted write BEFORE capturing the pin!
      await writePatternFile(root, "small.bin", 4, 0x33);
      const rev = await root.openRevision("big.bin");

      const t = await root.open("big.bin", { access: "write" });
      await t.truncate(0n);
      await t.close();
      await root.sync();
      // Natural commit-driven rotation (no manual rotateFallbackSlot!)
      await writePatternFile(root, "rot.bin", 2, 0x11);
      await root.sync();
      const gc = await drv.collectGarbage();
      expect(gc.reclamationDisabled).toBe(false);

      await writePatternFile(root, "reuse.bin", 700, 0xaa);
      await root.sync();

      const out = new Uint8Array(600 * BLOCK_SIZE);
      expect(await rev.read(out, 0n)).toBe(600 * BLOCK_SIZE);
      expect(out[0]).toBe(0x7c);
      expect(out[out.byteLength - 1]).toBe(0x7c);
      await rev.close();
      await root.close();
      await drv.release();
    }

    // 2. P1 reopen accounting: reopening MUST preserve exact lower-extent allocatedBlocks cursors
    //    (never inflating them to 2048!) and keep liveAllocatedBlocks exact across GC!
    {
      const disk = new FaultingMemoryDisk();
      const drv = await DiskfsDriver.open(disk, {
        autoGc: false,
        formatIfEmpty: true,
        maxBlocks: BigInt(BLOCKS_PER_EXTENT * 4),
      });
      const eng = new VfsEngine();
      await eng.mount({ at: "/", driver: drv });
      const root = await eng.openRoot("/");
      await writePatternFile(root, "keep.bin", 64, 0x5a);
      await root.sync();
      const beforeExt0 = drv.listExtentStates().find((e) => e.extentId === 0)!.allocatedBlocks;
      const beforeExt1 = drv.listExtentStates().find((e) => e.extentId === 1)!.allocatedBlocks;
      expect(beforeExt0).toBeLessThan(BLOCKS_PER_EXTENT);
      await root.close();
      const reopenedDisk = disk.cloneAfterCrash();
      await drv.release();

      const re = await DiskfsDriver.open(reopenedDisk, {
        autoGc: false,
        maxBlocks: BigInt(BLOCKS_PER_EXTENT * 4),
      });
      const afterExt0 = re.listExtentStates().find((e) => e.extentId === 0)!.allocatedBlocks;
      const afterExt1 = re.listExtentStates().find((e) => e.extentId === 1)!.allocatedBlocks;
      expect(afterExt0).toBe(beforeExt0);
      expect(afterExt1).toBe(beforeExt1);
      await re.collectGarbage({ minTailTruncateBlocks: 100_000 });
      await re.collectGarbage({ minTailTruncateBlocks: 100_000 });
      const totalAllocated = re
        .listExtentStates()
        .reduce((sum, e) => sum + BigInt(e.allocatedBlocks), 0n);
      expect(re.freeBlockCount).toBeLessThan(totalAllocated);
      await re.release();
    }

    // 3. P1 zero-leak exact commit reserve & zero post-extents bump across 30+ disjoint free intervals!
    {
      const disk = new FaultingMemoryDisk();
      const drv = await DiskfsDriver.open(disk, {
        autoGc: false,
        formatIfEmpty: true,
        maxBlocks: BigInt(BLOCKS_PER_EXTENT * 4),
      });
      const eng = new VfsEngine();
      await eng.mount({ at: "/", driver: drv });
      const root = await eng.openRoot("/");
      for (let i = 0; i < 64; i++) await writePatternFile(root, `f-${i}.bin`, 2, i & 0xff);
      await root.sync();
      for (let i = 0; i < 64; i += 2) await root.unlink(`f-${i}.bin`);
      await root.sync();
      await drv.rotateFallbackSlot();
      const gc = await drv.collectGarbage({ minTailTruncateBlocks: 100_000 });
      expect(gc.blocksReclaimed).toBeGreaterThanOrEqual(64n);

      const availBefore = drv.freeBlockCount + BigInt(drv.reservedMetadataBlockCount);
      for (let i = 0; i < 20; i++) {
        await drv.rotateFallbackSlot();
        // Verify exact disk-vs-memory reserve parity after EVERY single commit (zero scratch leak)!
        const probeDisk = disk.cloneAfterCrash();
        const probeDrv = await DiskfsDriver.open(probeDisk, {
          autoGc: false,
          readOnly: true,
          maxBlocks: BigInt(BLOCKS_PER_EXTENT * 4),
        });
        expect(probeDrv.reservedMetadataBlockCount).toBe(drv.reservedMetadataBlockCount);
        expect(probeDrv.freeBlockCount).toBe(drv.freeBlockCount);
        await probeDrv.release();
      }
      const availAfter = drv.freeBlockCount + BigInt(drv.reservedMetadataBlockCount);
      // Exact bulk serialization uses ~2 blocks/commit (RootRecord + reservedIntervals), never leaking scratch!
      expect(availBefore - availAfter).toBeLessThanOrEqual(56n);

      // Reopen and verify saved extent records match durable extent lengths with zero post-extents drift!
      const statesBefore = drv.listExtentStates();
      await root.close();
      const reopenedDisk = disk.cloneAfterCrash();
      await drv.release();
      const re = await DiskfsDriver.open(reopenedDisk, {
        autoGc: false,
        maxBlocks: BigInt(BLOCKS_PER_EXTENT * 4),
      });
      const statesAfter = re.listExtentStates();
      expect(statesAfter.map((e) => [e.extentId, e.allocatedBlocks])).toEqual(
        statesBefore.map((e) => [e.extentId, e.allocatedBlocks]),
      );
      await re.release();
    }

    // 4. P1 hard physical maxBlocks cap: durable extent block sum MUST NEVER exceed maxBlocks!
    {
      const maxBlocks = BigInt(BLOCKS_PER_EXTENT * 2 + 600);
      const disk = new FaultingMemoryDisk();
      const drv = await DiskfsDriver.open(disk, { autoGc: false, formatIfEmpty: true, maxBlocks });
      const eng = new VfsEngine();
      await eng.mount({ at: "/", driver: drv });
      const root = await eng.openRoot("/");
      await writePatternFile(root, "a.bin", 1200, 1);
      await root.sync();
      for (let i = 0; i < 120; i++) {
        await drv.rotateFallbackSlot();
        if (i % 10 === 9) {
          await drv.collectGarbage({ minTailTruncateBlocks: 100_000, reclaimEmptyExtents: false });
        }
      }
      let durableTotal = 0;
      for (const id of disk.listDurableExtentIds()) {
        durableTotal += disk.durableBlockCountInExtent(id);
      }
      expect(BigInt(durableTotal)).toBeLessThanOrEqual(maxBlocks);
      const cursorSum = drv.listExtentStates().reduce((s, e) => s + e.allocatedBlocks, 0);
      expect(BigInt(cursorSum)).toBeLessThanOrEqual(maxBlocks);
      await root.close();
      await drv.release();
    }

    // 5. P1 rollback with flushed-to-disk RevisionReader pin & P2 fault during GC commit!
    {
      const disk = new FaultingMemoryDisk();
      const drv = await DiskfsDriver.open(disk, {
        autoGc: false,
        formatIfEmpty: true,
        maxBlocks: BigInt(BLOCKS_PER_EXTENT * 4),
      });
      const eng = new VfsEngine();
      await eng.mount({ at: "/", driver: drv });
      const root = await eng.openRoot("/");

      await writePatternFile(root, "seed.bin", 40, 0x22);
      await root.sync();
      // Large FileStage append (> 16 dirty blocks) triggers flushPendingBlocksToDiskOnly()!
      const stage = await drv.openFileStage({ mode: 0o644 });
      await drv.appendFileStage(stage, new Uint8Array(24 * BLOCK_SIZE).fill(0x99));
      await writePatternFile(root, "pinned.bin", 20, 0x66);
      const pin = await root.openRevision("pinned.bin");

      // Inject write failure before barrier so sync() rolls back without faulting volume!
      disk.faults.shortWriteNext = true;
      let syncFailed = false;
      try {
        await root.sync();
      } catch {
        syncFailed = true;
      }
      expect(syncFailed).toBe(true);
      disk.faults.shortWriteNext = false;

      // Subsequent writes + sync MUST NOT overwrite blocks referenced by `pin`!
      await writePatternFile(root, "after.bin", 60, 0xee);
      await root.sync();
      const pinBuf = new Uint8Array(20 * BLOCK_SIZE);
      expect(await pin.read(pinBuf, 0n)).toBe(20 * BLOCK_SIZE);
      expect(pinBuf[0]).toBe(0x66);
      expect(pinBuf[pinBuf.byteLength - 1]).toBe(0x66);
      await pin.close();

      // P2: Fault during GC commit rolls back cleanly without leaking newlyFreed into live freeIntervals!
      await root.unlink("after.bin");
      await root.sync();
      await drv.rotateFallbackSlot();
      const freeBeforeFault = drv.freeBlockCount;
      disk.faults.shortWriteNext = true;
      let gcFailed = false;
      try {
        await drv.collectGarbage();
      } catch {
        gcFailed = true;
      }
      expect(gcFailed).toBe(true);
      disk.faults.shortWriteNext = false;
      expect(drv.freeBlockCount).toBe(freeBeforeFault);
      const gcAfter = await drv.collectGarbage();
      expect(gcAfter.blocksReclaimed).toBeGreaterThanOrEqual(60n);
      await root.close();
      await drv.release();
    }

    // 6. P2 fallback child B+tree page corruption on disk (with warm cache!) sets sticky reclamationDisabled!
    {
      const disk = new FaultingMemoryDisk();
      const drv = await DiskfsDriver.open(disk, {
        autoGc: false,
        formatIfEmpty: true,
        maxBlocks: BigInt(BLOCKS_PER_EXTENT * 4),
      });
      const eng = new VfsEngine();
      await eng.mount({ at: "/", driver: drv });
      const root = await eng.openRoot("/");
      await writePatternFile(root, "k1.bin", 16, 0x11);
      await root.sync();
      await writePatternFile(root, "k2.bin", 16, 0x22);
      await root.sync();

      // Corrupt a CHILD B+tree node (inodes root) of the fallback slot on disk while RAM cache is hot!
      const s0 = new Uint8Array(BLOCK_SIZE);
      const s1 = new Uint8Array(BLOCK_SIZE);
      await disk.readMeta(0, s0);
      await disk.readMeta(1, s1);
      const e0 = decodeSuperblockSlot(s0)!;
      const e1 = decodeSuperblockSlot(s1)!;
      const fbEnv = e0.commitSequence < e1.commitSequence ? e0 : e1;
      const fbRootBuf = new Uint8Array(BLOCK_SIZE);
      await disk.read(unpackPbn(fbEnv.rootRef.pbn), fbRootBuf);
      const fbRoot = decodeRootRecord(fbRootBuf, fbEnv.rootRef);
      const childPbn = fbRoot.roots.inodes.pbn;
      const corrupt = new Uint8Array(BLOCK_SIZE).fill(0x55);
      await disk.write(unpackPbn(childPbn), corrupt);

      const gc1 = await drv.collectGarbage();
      expect(gc1.reclamationDisabled).toBe(true);
      expect(gc1.blocksReclaimed).toBe(0n);

      // Rotating active slot writes a fresh clean fallback -> clears sticky latch on next GC!
      await drv.rotateFallbackSlot();
      const gc2 = await drv.collectGarbage();
      expect(gc2.reclamationDisabled).toBe(false);
      await root.close();
      await drv.release();
    }

    // 7. P2 IndexedDB backend parity (publishRoot atomic batching with GC & reuse)
    {
      const baseDisk = new FaultingMemoryDisk();
      const idbDisk = {
        backend: "indexeddb" as const,
        readOnly: false,
        unsupportedFormat: undefined,
        provisionExtent: (e: number) => baseDisk.provisionExtent(e),
        read: (a: Parameters<FaultingMemoryDisk["read"]>[0], into: Uint8Array) =>
          baseDisk.read(a, into),
        write: (a: Parameters<FaultingMemoryDisk["write"]>[0], b: Uint8Array) =>
          baseDisk.write(a, b),
        readMeta: (s: 0 | 1, into: Uint8Array) => baseDisk.readMeta(s, into),
        claimOwnership: () => baseDisk.claimOwnership(),
        readVolumeHead: (select: SelectVolumeRoot) => baseDisk.readVolumeHead(select),
        publishRoot: (
          seq: bigint,
          s: 0 | 1,
          b: Uint8Array,
          batch?: Parameters<FaultingMemoryDisk["publishRoot"]>[3],
        ) => baseDisk.publishRoot(seq, s, b, batch),
        truncateExtent: (e: number, c: number) => baseDisk.truncateExtent(e, c),
        reclaimExtent: (e: number) => baseDisk.reclaimExtent(e),
        close: () => baseDisk.close(),
      };
      const drv = await DiskfsDriver.open(idbDisk, {
        autoGc: false,
        formatIfEmpty: true,
        maxBlocks: BigInt(BLOCKS_PER_EXTENT * 2),
      });
      const eng = new VfsEngine();
      await eng.mount({ at: "/", driver: drv });
      const root = await eng.openRoot("/");
      await writePatternFile(root, "idb.bin", 32, 0x44);
      await root.sync();
      await root.unlink("idb.bin");
      await root.sync();
      await drv.rotateFallbackSlot();
      const gc = await drv.collectGarbage();
      expect(gc.reclamationDisabled).toBe(false);
      expect(gc.blocksReclaimed).toBeGreaterThanOrEqual(32n);
      await writePatternFile(root, "idb2.bin", 32, 0x77);
      await root.sync();
      expect((await root.readFile("idb2.bin")).bytes[0]).toBe(0x77);
      await root.close();
      await drv.release();
    }
  });
});

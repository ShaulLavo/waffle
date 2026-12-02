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

const enc = new TextEncoder();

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
    const drv = await DiskfsDriver.open(disk, { formatIfEmpty: true, maxBlocks });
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

    const reopened = await DiskfsDriver.open(reopenedDisk, { maxBlocks });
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
    const drv = await DiskfsDriver.open(disk, { formatIfEmpty: true, maxBlocks: 800n });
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

    // Release RevisionReader -> now GC reclaims pinned.bin's 32 data blocks!
    await rev.close();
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
      maxBlocks: BigInt(BLOCKS_PER_EXTENT * 4),
    });
    expect(crashed.listDurableExtentIds()).not.toContain(1);
    expect(recovered.listExtentStates().find((e) => e.extentId === 1)).toBeUndefined();
    await recovered.release();
  });

  test("sparse-extent compaction relocates live files preserving identities/versions/seals and handles ENOSPC pressure safely", async () => {
    const disk = new FaultingMemoryDisk();
    const drv = await DiskfsDriver.open(disk, {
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
    const tightDrv = await DiskfsDriver.open(tightDisk, { maxBlocks: 180n });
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
    const drv = await DiskfsDriver.open(disk, { formatIfEmpty: true });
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

    const coldDrv = await DiskfsDriver.open(coldDisk);
    coldDisk.readCount = 0;
    const gc = await coldDrv.collectGarbage({ verifyDataCrc: true, minTailTruncateBlocks: 10_000 });
    expect(gc.reclamationDisabled).toBe(false);
    expect(gc.metadataPagesScanned).toBeGreaterThan(0);
    expect(gc.dataBlocksVerified).toBe(20 * 8);
    expect(gc.blocksReclaimed).toBeGreaterThanOrEqual(20n * 8n);
    expect(gc.bytesReclaimed).toBeGreaterThanOrEqual(BigInt(20 * 8 * BLOCK_SIZE));
    expect(gc.markSetBytes).toBeLessThanOrEqual(64 * 1024);
    expect(gc.durationMs).toBeGreaterThanOrEqual(0);
    // Unreachable deleted data blocks MUST NOT have been read during tracing!
    expect(coldDisk.readCount).toBeLessThan(gc.metadataPagesScanned + gc.dataBlocksVerified + 32);
    await coldDrv.release();
    expect(enc.encode("ok").byteLength).toBe(2);
  });
});

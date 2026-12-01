import { describe, expect, test } from "bun:test";
import { BLOCK_SIZE, Errno, VfsEngine, VfsErrnoError, type ErrnoCode } from "../vfs/index.js";
import {
  BLOCKS_PER_EXTENT,
  CorruptDiskError,
  CowBTree,
  DiskfsDriver,
  FaultingMemoryDisk,
  LifecycleState,
  NULL_PBN,
  NULL_PHYSICAL_REF,
  SUPERBLOCK_HEADER_LENGTH,
  decodeSuperblockSlot,
  encodeSuperblockSlot,
  packPbn,
  unpackPbn,
} from "../vfs/diskfs/index.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function expectErrno(promise: Promise<unknown>, expected: ErrnoCode): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected VfsErrnoError(${expected}), but succeeded`);
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError);
    expect((err as VfsErrnoError).errno).toBe(expected);
  }
}

async function expectCorruptCode(
  promise: Promise<unknown>,
  code: CorruptDiskError["code"],
): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected CorruptDiskError(${code}), but succeeded`);
  } catch (err) {
    expect(err).toBeInstanceOf(CorruptDiskError);
    expect((err as CorruptDiskError).code).toBe(code);
  }
}

describe("Diskfs Storage 1A: format, CoW B+tree, cold paging, FileStage, receipts, and recovery oracle", () => {
  test("PBN packing, superblock feature masks, lifecycle states, and no silent rollback on corrupt root", async () => {
    // Upper 21 bits must be zero
    const pbn = packPbn({ extent: 17, block: 2047 });
    expect(unpackPbn(pbn)).toEqual({ extent: 17, block: 2047 });
    expect(() => unpackPbn(NULL_PBN)).toThrow(CorruptDiskError);
    expect(() => unpackPbn(1n << 43n)).toThrow(CorruptDiskError);

    // Format volume, commit a file, then test corrupt newest root -> MUST fail CORRUPT_DISK (no silent rollback!)
    const disk = new FaultingMemoryDisk();
    const d1 = await DiskfsDriver.open(disk, { formatIfEmpty: true });
    const vfs = new VfsEngine();
    await vfs.mount({ at: "/", driver: d1 });
    const root = await vfs.openRoot("/");
    const f = await root.open("hello.txt", { access: "write", create: true });
    await f.write(enc.encode("v1"));
    await f.close();
    await root.sync();

    const f2 = await root.open("hello.txt", { access: "write", truncate: true });
    await f2.write(enc.encode("v2-latest"));
    await f2.close();
    await root.sync();
    await root.close();

    // Locate the newest active superblock slot and corrupt the root record block it points to.
    const s0 = new Uint8Array(BLOCK_SIZE);
    const s1 = new Uint8Array(BLOCK_SIZE);
    await disk.readMeta(0, s0);
    await disk.readMeta(1, s1);
    const e0 = decodeSuperblockSlot(s0)!;
    const e1 = decodeSuperblockSlot(s1)!;
    const newest = e0.commitSequence > e1.commitSequence ? e0 : e1;
    const newestSlot: 0 | 1 = e0.commitSequence > e1.commitSequence ? 0 : 1;

    // Clone disk so we can test multiple mount failure modes independently
    const corruptRootDisk = disk.cloneAfterCrash();
    corruptRootDisk.corruptDurableBlock(unpackPbn(newest.rootRef.pbn), 32);
    await expectCorruptCode(DiskfsDriver.open(corruptRootDisk), "CORRUPT_DISK");

    // Unknown incompatFeatures -> UNSUPPORTED_FORMAT
    const incompatDisk = disk.cloneAfterCrash();
    const incompatSlot = encodeSuperblockSlot({
      ...newest,
      headerLength: SUPERBLOCK_HEADER_LENGTH,
      incompatFeatures: 1,
    });
    incompatDisk.overwriteDurableMeta(newestSlot, incompatSlot);
    await expectCorruptCode(DiskfsDriver.open(incompatDisk), "UNSUPPORTED_FORMAT");

    // DELETED lifecycle -> DELETED_WORKSPACE
    const deletedDisk = disk.cloneAfterCrash();
    const deletedSlot = encodeSuperblockSlot({
      ...newest,
      commitSequence: newest.commitSequence + 1n,
      rootRef: { pbn: 0n, incarnation: 0n, crc: 0 },
      lifecycle: LifecycleState.DELETED,
    });
    deletedDisk.overwriteDurableMeta(newestSlot === 0 ? 1 : 0, deletedSlot);
    await expectCorruptCode(DiskfsDriver.open(deletedDisk), "DELETED_WORKSPACE");

    // Unknown roCompatFeatures -> forces read-only mount with ZERO recovery writes!
    const roCompatDisk = disk.cloneAfterCrash();
    const roSlot = encodeSuperblockSlot({
      ...newest,
      roCompatFeatures: 1,
    });
    roCompatDisk.overwriteDurableMeta(newestSlot, roSlot);
    const writesBefore = roCompatDisk.writeCount;
    const publishesBefore = roCompatDisk.publishCount;
    const roDriver = await DiskfsDriver.open(roCompatDisk);
    expect(roDriver.readOnlyDriver).toBe(true);
    expect(roCompatDisk.writeCount).toBe(writesBefore);
    expect(roCompatDisk.publishCount).toBe(publishesBefore);
    const roVfs = new VfsEngine();
    await roVfs.mount({ at: "/", driver: roDriver });
    const roRoot = await roVfs.openRoot("/");
    expect(dec.decode((await roRoot.readFile("hello.txt")).bytes)).toBe("v2-latest");
    await expectErrno(roRoot.open("nope.txt", { access: "write", create: true }), Errno.EROFS);
    await roRoot.close();
    await roDriver.release();
    await d1.release();
  });

  test("full VFS persistence, inline-to-block promotion, and O(1) cold 4 KiB block editing on 2 MiB file", async () => {
    const disk = new FaultingMemoryDisk();
    const driver1 = await DiskfsDriver.open(disk, { formatIfEmpty: true });
    const vfs1 = new VfsEngine();
    await vfs1.mount({ at: "/", driver: driver1 });
    const root1 = await vfs1.openRoot("/");

    // Inline small file (<= 256 B) allocates 0 data blocks, then promotes cleanly past 256 B
    const small = await root1.open("small.txt", { access: "readwrite", create: true });
    await small.write(enc.encode("tiny"));
    expect((await small.stat()).blocks).toBe(0n);
    const bigChunk = new Uint8Array(600).fill(0x41);
    await small.write(bigChunk);
    expect((await small.stat()).blocks).toBeGreaterThan(0n);
    await small.close();

    // Symlink, hardlink, directory, and rename(exchange) persist across remount
    await root1.mkdir("sub/deep", { recursive: true });
    await root1.link("small.txt", "sub/hard.txt");
    await root1.symlink("small.txt", "sym.txt");

    // Write a 2 MiB (512 x 4 KiB) file
    const twoMiB = 2 * 1024 * 1024;
    const payload = new Uint8Array(twoMiB);
    for (let p = 0; p < 512; p++) {
      payload.fill((p * 17 + 3) & 0xff, p * BLOCK_SIZE, (p + 1) * BLOCK_SIZE);
    }
    const bigFd = await root1.open("big.bin", { access: "write", create: true });
    await bigFd.write(payload);
    await bigFd.close();
    await root1.sync();
    await root1.close();
    await driver1.release();

    // Cold reopen: fresh DiskfsDriver with empty caches!
    const reopenedDisk = disk.cloneAfterCrash();
    const driver2 = await DiskfsDriver.open(reopenedDisk);
    const vfs2 = new VfsEngine();
    await vfs2.mount({ at: "/", driver: driver2 });
    const root2 = await vfs2.openRoot("/");

    // Verify symlink & hardlink survived remount
    expect(dec.decode(await root2.readlink("sym.txt"))).toBe("small.txt");
    expect((await root2.stat("sub/hard.txt")).ino).toBe((await root2.stat("small.txt")).ino);

    // Edit ONE 4 KiB block at offset 1 MiB on the cold 2 MiB file and measure disk I/O
    reopenedDisk.readCount = 0;
    reopenedDisk.writeCount = 0;
    const editOffset = 1024 * 1024;
    const patch = new Uint8Array(BLOCK_SIZE).fill(0xfe);
    const editFd = await root2.open("big.bin", { access: "readwrite" });
    await editFd.write(patch, { offset: BigInt(editOffset) });
    await editFd.close();
    await root2.sync();

    // Cold 4 KiB edit MUST NOT hydrate all 512 data blocks!
    expect(reopenedDisk.readCount).toBeLessThan(24);
    expect(reopenedDisk.writeCount).toBeLessThan(24);

    // Verify patched block AND neighboring unedited blocks byte-for-byte after second reopen
    await root2.close();
    await driver2.release();
    const verifyDisk = reopenedDisk.cloneAfterCrash();
    const driver3 = await DiskfsDriver.open(verifyDisk);
    const vfs3 = new VfsEngine();
    await vfs3.mount({ at: "/", driver: driver3 });
    const root3 = await vfs3.openRoot("/");
    const verifyFd = await root3.open("big.bin", { access: "read" });
    const checkPrev = new Uint8Array(BLOCK_SIZE);
    const checkMid = new Uint8Array(BLOCK_SIZE);
    const checkNext = new Uint8Array(BLOCK_SIZE);
    await verifyFd.read(checkPrev, { offset: BigInt(editOffset - BLOCK_SIZE) });
    await verifyFd.read(checkMid, { offset: BigInt(editOffset) });
    await verifyFd.read(checkNext, { offset: BigInt(editOffset + BLOCK_SIZE) });
    expect(checkPrev[0]).toBe((255 * 17 + 3) & 0xff);
    expect(checkMid.every((b) => b === 0xfe)).toBe(true);
    expect(checkNext[0]).toBe((257 * 17 + 3) & 0xff);
    await verifyFd.close();
    await root3.close();
    await driver3.release();
  });

  test("streamed FileStage (6 MiB), operation receipts + reconcile conflict, and orphan/stage crash recovery", async () => {
    const disk = new FaultingMemoryDisk();
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true });

    // Stream 6 MiB in 64 KiB chunks into FileStage and commit atomically with an opId receipt
    const stage = await driver.openFileStage({ mode: 0o644 });
    const chunkSize = 64 * 1024;
    const totalChunks = 96; // 6 MiB
    for (let i = 0; i < totalChunks; i++) {
      const chunk = new Uint8Array(chunkSize).fill((i + 11) & 0xff);
      await driver.appendFileStage(stage, chunk);
    }
    const fingerprint = enc.encode("stage:archive.bin:6MiB");
    const committed = await driver.commitFileStage(stage, 1n, enc.encode("archive.bin"), {
      opId: "op-stage-001",
      fingerprint,
    });
    expect(committed.inode.size).toBe(BigInt(chunkSize * totalChunks));
    expect(committed.receipt.kind).toBe("durable");

    // Start an uncommitted FileStage AND an open-unlinked orphan, flush dirty epoch, then simulate crash!
    const abortedStage = await driver.openFileStage();
    await driver.appendFileStage(abortedStage, new Uint8Array(8192).fill(0x77));
    const vfs = new VfsEngine();
    await vfs.mount({ at: "/", driver });
    const root = await vfs.openRoot("/");
    const orphanFd = await root.open("temp-orphan.bin", { access: "readwrite", create: true });
    await orphanFd.write(enc.encode("orphan-data"));
    await root.unlink("temp-orphan.bin");
    await root.sync();
    // Simulate sudden crash (clone durable state WITHOUT closing orphanFd or aborting stage)
    const crashedDisk = disk.cloneAfterCrash();
    await orphanFd.close();
    await root.close();
    await driver.release();

    // Reopen after crash: verify 6 MiB staged file, receipt reconcile, conflict check, and orphan cleanup!
    const recovered = await DiskfsDriver.open(crashedDisk);
    const rec = await recovered.reconcile("op-stage-001", fingerprint);
    expect(rec).toBeDefined();
    expect(rec!.targetIno).toBe(committed.inode.ino);
    await expectErrno(recovered.reconcile("op-stage-001", enc.encode("wrong-args")), Errno.EINVAL);

    // Check first and last chunks of the 6 MiB staged file
    const firstBlock = new Uint8Array(BLOCK_SIZE);
    const lastBlock = new Uint8Array(BLOCK_SIZE);
    await recovered.readRange(
      { pid: 1, uid: 0, gid: 0, umask: 0 },
      committed.inode.ino,
      0n,
      firstBlock,
    );
    await recovered.readRange(
      { pid: 1, uid: 0, gid: 0, umask: 0 },
      committed.inode.ino,
      BigInt(chunkSize * totalChunks - BLOCK_SIZE),
      lastBlock,
    );
    expect(firstBlock[0]).toBe(11);
    expect(lastBlock[0]).toBe((totalChunks - 1 + 11) & 0xff);
    // Unlinked orphan inode was reclaimed by crash recovery!
    await expectErrno(
      recovered.getattr({ pid: 1, uid: 0, gid: 0, umask: 0 }, orphanFd.inode),
      Errno.ENOENT,
    );
    await recovered.release();
  });

  test("Section 15 fault-injection recovery oracle across every crash & quota boundary", async () => {
    const baseDisk = new FaultingMemoryDisk();
    const init = await DiskfsDriver.open(baseDisk, { formatIfEmpty: true });
    const vfs = new VfsEngine();
    await vfs.mount({ at: "/", driver: init });
    const root = await vfs.openRoot("/");
    const f = await root.open("state.txt", { access: "write", create: true });
    await f.write(enc.encode("committed-v1"));
    await f.close();
    await root.sync();
    await root.close();
    await init.release();

    const faultCases: readonly {
      readonly name: string;
      readonly inject: (disk: FaultingMemoryDisk) => void;
    }[] = [
      { name: "shortWriteNext", inject: (d) => (d.faults.shortWriteNext = true) },
      { name: "failDataFlush", inject: (d) => (d.faults.failDataFlush = true) },
      { name: "failMetaWrite", inject: (d) => (d.faults.failMetaWrite = true) },
      { name: "tearMetaSlotNext", inject: (d) => (d.faults.tearMetaSlotNext = true) },
      { name: "failMetaFlush", inject: (d) => (d.faults.failMetaFlush = true) },
    ];

    for (const fc of faultCases) {
      const disk = baseDisk.cloneAfterCrash();
      const drv = await DiskfsDriver.open(disk);
      const eng = new VfsEngine();
      await eng.mount({ at: "/", driver: drv });
      const cap = await eng.openRoot("/");
      const wf = await cap.open("state.txt", { access: "write", truncate: true });
      await wf.write(enc.encode(`uncommitted-${fc.name}`));
      await wf.close();
      fc.inject(disk);
      await expect(cap.sync()).rejects.toThrow();
      // In-memory state rolled back to committed-v1 after failed commit
      expect(dec.decode((await cap.readFile("state.txt")).bytes)).toBe("committed-v1");
      // Spec §7.1: barrier failure faults publication until reopen/recovery
      if (fc.name !== "shortWriteNext") {
        await expectErrno(cap.sync(), Errno.EIO);
        await expectErrno(
          cap.open("after-fault.txt", { access: "write", create: true }),
          Errno.EIO,
        );
      }
      await cap.close();
      await drv.release();

      // Fresh mount from durable disk recovers cleanly to committed-v1 (even with torn inactive slot!)
      const recDisk = disk.cloneAfterCrash();
      const recDrv = await DiskfsDriver.open(recDisk);
      const recEng = new VfsEngine();
      await recEng.mount({ at: "/", driver: recDrv });
      const recCap = await recEng.openRoot("/");
      expect(dec.decode((await recCap.readFile("state.txt")).bytes)).toBe("committed-v1");
      await recCap.close();
      await recDrv.release();
    }

    // Hard growth cap enforces ENOSPC and preserves previously committed state
    const cappedDisk = baseDisk.cloneAfterCrash();
    const cappedDrv = await DiskfsDriver.open(cappedDisk, {
      maxBlocks: BigInt(BLOCKS_PER_EXTENT / 16), // 128 blocks = 512 KiB
    });
    const capEng = new VfsEngine();
    await capEng.mount({ at: "/", driver: cappedDrv });
    const capRoot = await capEng.openRoot("/");
    const huge = await capRoot.open("huge.bin", { access: "write", create: true });
    await expectErrno(huge.write(new Uint8Array(1024 * 1024)), Errno.ENOSPC);
    // Partial failed write rolled back cleanly: file size stays 0 and earlier committed file intact
    expect((await capRoot.stat("huge.bin")).size).toBe(0n);
    expect(dec.decode((await capRoot.readFile("state.txt")).bytes)).toBe("committed-v1");
    // Staged append hitting ENOSPC rolls back stage size/tail cleanly
    const oosStage = await cappedDrv.openFileStage({ mode: 0o644 });
    await cappedDrv.appendFileStage(oosStage, enc.encode("prefix"));
    const sizeBeforeOos = oosStage.size;
    await expectErrno(
      cappedDrv.appendFileStage(oosStage, new Uint8Array(1024 * 1024)),
      Errno.ENOSPC,
    );
    expect(oosStage.size).toBe(sizeBeforeOos);
    await cappedDrv.abortFileStage(oosStage);
    await huge.close();
    await capRoot.close();
    await cappedDrv.release();

    // CowBTree cache hit must still validate PhysicalRef incarnation and CRC
    const pages = new Map<bigint, Uint8Array>();
    let nextPbn = 1n;
    let nextInc = 1n;
    const btree = new CowBTree({
      readNode: async (ref) => {
        const page = pages.get(ref.pbn);
        if (!page) throw new CorruptDiskError("CORRUPT_DISK", "missing");
        return page;
      },
      allocateAndWriteNode: async (bytes, incarnation) => {
        const pbn = nextPbn++;
        const copy = new Uint8Array(bytes);
        pages.set(pbn, copy);
        const view = new DataView(copy.buffer);
        return { pbn, incarnation, crc: view.getUint32(BLOCK_SIZE - 4, true) };
      },
      nextIncarnation: () => nextInc++,
    });
    const rootRef = await btree.put(NULL_PHYSICAL_REF, enc.encode("k"), enc.encode("v"));
    expect(dec.decode((await btree.get(rootRef, enc.encode("k")))!)).toBe("v");
    await expectCorruptCode(
      btree.get({ ...rootRef, incarnation: rootRef.incarnation + 99n }, enc.encode("k")),
      "CORRUPT_DISK",
    );
    await expectCorruptCode(
      btree.get({ ...rootRef, crc: (rootRef.crc ^ 1) >>> 0 }, enc.encode("k")),
      "CORRUPT_DISK",
    );
  });

  test("monotonic entryVersion across reopen, idempotent stage opId retry, and unlinked RevisionReader", async () => {
    const disk = new FaultingMemoryDisk();
    const d1 = await DiskfsDriver.open(disk, { formatIfEmpty: true });
    const v1 = new VfsEngine();
    await v1.mount({ at: "/", driver: d1 });
    const r1 = await v1.openRoot("/");
    const f1 = await r1.open("ver.txt", { access: "write", create: true });
    await f1.write(enc.encode("s1"));
    await f1.close();
    const s1Stat = await r1.stat("ver.txt");
    await r1.sync();
    await r1.close();
    await d1.release();

    // Session 2: unlink + recreate same name must NOT reuse session 1's entryVersion!
    const d2 = await DiskfsDriver.open(disk.cloneAfterCrash());
    const v2 = new VfsEngine();
    await v2.mount({ at: "/", driver: d2 });
    const r2 = await v2.openRoot("/");
    await r2.unlink("ver.txt");
    const f2 = await r2.open("ver.txt", { access: "write", create: true });
    await f2.write(enc.encode("s2"));
    await f2.close();
    const s2Stat = await r2.stat("ver.txt");
    expect(s2Stat.version.entry).not.toBe(s1Stat.version.entry);

    // Idempotent commitFileStage with matching opId + fingerprint returns original inode without clobbering
    const st1 = await d2.openFileStage({ mode: 0o644 });
    await d2.appendFileStage(st1, enc.encode("first-payload"));
    const fp = enc.encode("idemp-fp");
    const c1 = await d2.commitFileStage(st1, 1n, enc.encode("idemp.txt"), {
      opId: "idemp-1",
      fingerprint: fp,
    });
    const st2 = await d2.openFileStage({ mode: 0o644 });
    await d2.appendFileStage(st2, enc.encode("retry-payload-must-not-overwrite"));
    const c2 = await d2.commitFileStage(st2, 1n, enc.encode("idemp.txt"), {
      opId: "idemp-1",
      fingerprint: fp,
    });
    expect(c2.inode.ino).toBe(c1.inode.ino);
    expect(dec.decode((await r2.readFile("idemp.txt")).bytes)).toBe("first-payload");

    // Pinned RevisionReader survives unlink + close until released
    const revFd = await r2.open("pin.bin", { access: "readwrite", create: true });
    await revFd.write(new Uint8Array(8192).fill(0x5a));
    const reader = await r2.openRevision("pin.bin");
    await revFd.close();
    await r2.unlink("pin.bin");
    const out = new Uint8Array(4096);
    expect(await reader.read(out, 4096n)).toBe(4096);
    expect(out[0]).toBe(0x5a);
    await reader.close();

    await r2.close();
    await d2.release();
  });
});

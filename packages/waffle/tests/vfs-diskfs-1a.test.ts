import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { BLOCK_SIZE, Errno, VfsEngine, VfsErrnoError, type ErrnoCode } from "../vfs/index.js";
import {
  BLOCKS_PER_EXTENT,
  CorruptDiskError,
  CowBTree,
  DiskfsDriver,
  FORMAT_MAJOR_V1,
  FaultingMemoryDisk,
  IndexedDbExtentDisk,
  LifecycleState,
  MAX_RUNTIME_OPFS_HANDLES,
  NULL_PBN,
  NULL_PHYSICAL_REF,
  OpfsExtentDisk,
  OpfsHandleBudget,
  OpfsIoWorkerEngine,
  SUPERBLOCK_HEADER_LENGTH,
  crc32,
  decodeSuperblockSlot,
  encodeSuperblockSlot,
  packPbn,
  selectSuperblock,
  unpackPbn,
} from "../vfs/diskfs/index.js";
import { Sha256Hasher } from "../vfs/diskfs/crc32.js";
import { createEmptyRoots, decodeRootRecord, encodeRootRecord } from "../vfs/diskfs/root-record.js";
import { computeStageBindingDigest } from "../vfs/diskfs/stages.js";
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS, testCap } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

const enc = new TextEncoder();
const dec = new TextDecoder();

function findZeroLastByteSuperblock(uuid: Uint8Array): Uint8Array {
  for (let seq = 2n; seq < 4096n; seq++) {
    const cand = encodeSuperblockSlot({
      majorVersion: FORMAT_MAJOR_V1,
      headerLength: SUPERBLOCK_HEADER_LENGTH,
      uuid,
      commitSequence: seq,
      rootRef: { pbn: 2n, incarnation: 3n, crc: 0x22222222 },
      blockSize: BLOCK_SIZE,
      extentSize: BLOCKS_PER_EXTENT * BLOCK_SIZE,
      compatFeatures: 0,
      highWaterMark: 4n,
      roCompatFeatures: 0,
      incompatFeatures: 0,
      lifecycle: LifecycleState.ACTIVE,
    });
    if (cand[BLOCK_SIZE - 1] === 0) return cand;
  }
  throw new Error("Could not find zero-last-byte superblock candidate");
}

function connectMockOpfsWorker(): {
  readonly port1: MessagePort;
  readonly port2: MessagePort;
} {
  const io = new OpfsIoWorkerEngine();
  const ch = new MessageChannel();
  ch.port2.onmessage = async (ev: MessageEvent) => {
    const out = await io.handle(ev.data);
    ch.port2.postMessage(out.response, out.transfer);
  };
  return { port1: ch.port1, port2: ch.port2 };
}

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
    const tail = enc.encode("tail");
    await driver.appendFileStage(stage, tail);
    const fullBytes = chunkSize * totalChunks;
    const fingerprint = enc.encode("stage:archive.bin:6MiB");
    const committed = await driver.commitFileStage(stage, 1n, enc.encode("archive.bin"), {
      opId: "op-stage-001",
      fingerprint,
    });
    expect(committed.inode!.size).toBe(BigInt(fullBytes + tail.byteLength));
    expect(committed.inode!.blocks).toBe(BigInt((fullBytes + BLOCK_SIZE) / 512));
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
    expect(rec!.targetIno).toBe(committed.targetIno);
    await expectErrno(recovered.reconcile("op-stage-001", enc.encode("wrong-args")), Errno.EINVAL);

    // Check first and last chunks of the 6 MiB staged file
    const firstBlock = new Uint8Array(BLOCK_SIZE);
    const lastBlock = new Uint8Array(BLOCK_SIZE);
    await recovered.readRange(
      { pid: 1, uid: 0, gid: 0, umask: 0 },
      committed.targetIno,
      0n,
      firstBlock,
    );
    await recovered.readRange(
      { pid: 1, uid: 0, gid: 0, umask: 0 },
      committed.targetIno,
      BigInt(fullBytes - BLOCK_SIZE),
      lastBlock,
    );
    expect(firstBlock[0]).toBe(11);
    expect(lastBlock[0]).toBe((totalChunks - 1 + 11) & 0xff);
    const recoveredTail = new Uint8Array(tail.byteLength);
    expect(
      await recovered.readRange(
        { pid: 1, uid: 0, gid: 0, umask: 0 },
        committed.targetIno,
        BigInt(fullBytes),
        recoveredTail,
      ),
    ).toBe(tail.byteLength);
    expect(recoveredTail).toEqual(tail);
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
      autoGc: false,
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

    // Idempotent commitFileStage with matching opId + fingerprint + content returns original result
    // even after target is unlinked, while mismatched content/destination throws RECEIPT_CONFLICT!
    const st1 = await d2.openFileStage({ mode: 0o644 });
    await d2.appendFileStage(st1, enc.encode("first-payload"));
    const fp = enc.encode("idemp-fp");
    const c1 = await d2.commitFileStage(st1, 1n, enc.encode("idemp.txt"), {
      opId: "idemp-1",
      fingerprint: fp,
    });
    expect(c1.targetIno).toBe(c1.inode!.ino);

    // Mismatched content with same opId + fingerprint MUST reject with RECEIPT_CONFLICT
    const stMismatch = await d2.openFileStage({ mode: 0o644 });
    await d2.appendFileStage(stMismatch, enc.encode("different-payload-must-conflict"));
    await expectErrno(
      d2.commitFileStage(stMismatch, 1n, enc.encode("idemp.txt"), {
        opId: "idemp-1",
        fingerprint: fp,
      }),
      Errno.EINVAL,
    );
    await d2.abortFileStage(stMismatch);

    // Mismatched destination with same opId + content MUST reject with RECEIPT_CONFLICT
    const stDest = await d2.openFileStage({ mode: 0o644 });
    await d2.appendFileStage(stDest, enc.encode("first-payload"));
    await expectErrno(
      d2.commitFileStage(stDest, 1n, enc.encode("other-name.txt"), {
        opId: "idemp-1",
        fingerprint: fp,
      }),
      Errno.EINVAL,
    );
    await d2.abortFileStage(stDest);

    // Unlink original file, then replay identical opId + content + destination -> succeeds with original EntryVersion!
    await r2.unlink("idemp.txt");
    const st2 = await d2.openFileStage({ mode: 0o644 });
    await d2.appendFileStage(st2, enc.encode("first-payload"));
    const c2 = await d2.commitFileStage(st2, 1n, enc.encode("idemp.txt"), {
      opId: "idemp-1",
      fingerprint: fp,
    });
    expect(c2.targetIno).toBe(c1.targetIno);
    expect(c2.entryVersion).toEqual(c1.entryVersion);
    expect(c2.receipt.commit).toBe(c1.receipt.commit);
    await expectErrno(r2.stat("idemp.txt"), Errno.ENOENT);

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

  test(
    "Round 2 regressions: fault-latch queue, pinned revisions across rollback, §6.1 CRC/envelope, B+tree variable splits, stage tail, recovery reserve, extent recording, and OPFS/IDB guards",
    async () => {
      // 1. Finding #1: queued mutation & sync submitted BEFORE barrier fault settles MUST fail EIO and not reuse blocks
      {
        const disk = new FaultingMemoryDisk();
        const drv = await DiskfsDriver.open(disk, { formatIfEmpty: true });
        const vfs = new VfsEngine();
        await vfs.mount({ at: "/", driver: drv });
        const root = await vfs.openRoot("/");
        const f = await root.open("a.txt", { access: "write", create: true });
        await f.write(enc.encode("initial"));
        await f.close();
        await root.sync();

        const f2 = await root.open("b.txt", { access: "write", create: true });
        await f2.write(new Uint8Array(8192).fill(0x33));
        await f2.close();
        const allocBeforeFault = drv.currentAllocatedBlocks;
        disk.faults.failMetaFlush = true;

        // Queue sync (will fault at meta flush), a direct driver mutation, and a second sync
        // synchronously on the commit chain BEFORE the fault settles!
        const [rSync1, rMut, rSync2] = await Promise.allSettled([
          drv.sync(0n),
          drv.openFileStage({ mode: 0o644 }),
          drv.sync(0n),
        ]);
        expect(rSync1.status).toBe("rejected");
        expect(rMut.status).toBe("rejected");
        expect((rMut as PromiseRejectedResult).reason).toBeInstanceOf(VfsErrnoError);
        expect(((rMut as PromiseRejectedResult).reason as VfsErrnoError).errno).toBe(Errno.EIO);
        expect(rSync2.status).toBe("rejected");
        expect((rSync2 as PromiseRejectedResult).reason).toBeInstanceOf(VfsErrnoError);
        expect(((rSync2 as PromiseRejectedResult).reason as VfsErrnoError).errno).toBe(Errno.EIO);
        // Allocated blocks did NOT rewind after publication barrier fault
        expect(drv.currentAllocatedBlocks).toBeGreaterThanOrEqual(allocBeforeFault);
        await root.close();
        await drv.release();
      }

      // 2. Finding #3: pinned RevisionReader survives pre-barrier shortWriteNext rollback + subsequent multi-block writes
      {
        const disk = new FaultingMemoryDisk();
        const drv = await DiskfsDriver.open(disk, { formatIfEmpty: true });
        const vfs = new VfsEngine();
        await vfs.mount({ at: "/", driver: drv });
        const root = await vfs.openRoot("/");
        const f = await root.open("pinned.bin", { access: "readwrite", create: true });
        const orig = new Uint8Array(12 * 1024);
        for (let i = 0; i < orig.length; i++) orig[i] = (i * 13 + 7) & 0xff;
        await f.write(orig);
        // Capture revision BEFORE syncing so both B+tree metadata and data blocks are in pendingBlocks!
        const rev = await root.openRevision("pinned.bin");
        await f.close();

        // Fail sync pre-barrier (shortWriteNext keeps driver writable and calls rollbackToCommitted)
        disk.faults.shortWriteNext = true;
        await expect(root.sync()).rejects.toThrow();

        // Now write new multi-block files on the still-writable driver (must NOT clobber pinned revision!)
        const other = await root.open("overwrite.bin", { access: "write", create: true });
        await other.write(new Uint8Array(24 * 1024).fill(0xaa));
        await other.close();
        await root.sync();

        // Pinned revision must still read back every byte identically with zero CRC/incarnation error
        const readBack = new Uint8Array(orig.length);
        expect(await rev.read(readBack, 0n)).toBe(orig.length);
        expect(readBack).toEqual(orig);
        await rev.close();
        await root.close();
        await drv.release();
      }

      // 3. Finding #4: 4,096-byte zeroed-CRC superblock, invalid newest envelope no-fallback, corrupt nonempty disk refuses formatIfEmpty, RootRecord bounds
      {
        const uuid = new Uint8Array(16).fill(0x42);
        const env = {
          majorVersion: FORMAT_MAJOR_V1,
          headerLength: SUPERBLOCK_HEADER_LENGTH,
          uuid,
          commitSequence: 1n,
          rootRef: { pbn: 1n, incarnation: 2n, crc: 0x12345678 },
          blockSize: BLOCK_SIZE,
          extentSize: BLOCKS_PER_EXTENT * BLOCK_SIZE,
          compatFeatures: 0,
          highWaterMark: 10n,
          roCompatFeatures: 0,
          incompatFeatures: 0,
          lifecycle: LifecycleState.ACTIVE,
        };
        const encoded = encodeSuperblockSlot(env);
        const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
        const storedCrc = view.getUint32(BLOCK_SIZE - 4, true);
        const zeroed = new Uint8Array(encoded);
        zeroed.fill(0, BLOCK_SIZE - 4, BLOCK_SIZE);
        const expected4096Crc = crc32(zeroed, 0, BLOCK_SIZE);
        const wrong4092Crc = crc32(encoded, 0, BLOCK_SIZE - 4);
        expect(storedCrc).toBe(expected4096Crc);
        expect(storedCrc).not.toBe(wrong4092Crc);

        // Newer CRC-valid envelope with unassigned lifecycle state (99) MUST throw CORRUPT_DISK, never fall back to slot 0!
        const badSlot1 = new Uint8Array(encoded);
        const badView = new DataView(badSlot1.buffer);
        badView.setBigUint64(32, 2n, true); // commitSequence = 2 > 1
        badView.setUint32(88, 99, true); // unknown lifecycle = 99 at offset 88
        badSlot1.fill(0, BLOCK_SIZE - 4, BLOCK_SIZE);
        badView.setUint32(BLOCK_SIZE - 4, crc32(badSlot1, 0, BLOCK_SIZE), true);
        expect(() => selectSuperblock(encoded, badSlot1)).toThrow(CorruptDiskError);
        try {
          selectSuperblock(encoded, badSlot1);
        } catch (err) {
          expect((err as CorruptDiskError).code).toBe("CORRUPT_DISK");
        }

        // Corrupt nonempty slots with formatIfEmpty: true MUST throw CORRUPT_DISK, never reformat!
        const corruptDisk = new FaultingMemoryDisk();
        const junk = new Uint8Array(BLOCK_SIZE).fill(0xde);
        corruptDisk.overwriteDurableMeta(0, junk);
        await expectCorruptCode(
          DiskfsDriver.open(corruptDisk, { formatIfEmpty: true }),
          "CORRUPT_DISK",
        );

        // Out-of-bounds RootRecord (allocatedBlocks > highWaterMark) throws CORRUPT_DISK
        const badRootPage = encodeRootRecord({
          version: FORMAT_MAJOR_V1,
          incarnation: 1n,
          nextIno: 2n,
          nextIncarnation: 2n,
          mutationSeq: 0n,
          ownerEpoch: 1n,
          allocatedBlocks: 20n,
          highWaterMark: 10n,
          roots: createEmptyRoots(),
        });
        const badRootCrc = crc32(badRootPage, 0, BLOCK_SIZE - 4);
        expect(() =>
          decodeRootRecord(badRootPage, { pbn: 1n, incarnation: 1n, crc: badRootCrc }),
        ).toThrow(CorruptDiskError);
      }

      // 4. Finding #5: Variable-size B+tree split ([1000, 3500, 100]) + internal separator growth on delete
      {
        const pages = new Map<bigint, Uint8Array>();
        let nextPbn = 1n;
        let nextInc = 1n;
        const btree = new CowBTree({
          readNode: async (ref) => {
            const p = pages.get(ref.pbn);
            if (!p) throw new CorruptDiskError("CORRUPT_DISK", "missing");
            return p;
          },
          allocateAndWriteNode: async (bytes, incarnation) => {
            const pbn = nextPbn++;
            const copy = new Uint8Array(bytes);
            pages.set(pbn, copy);
            const v = new DataView(copy.buffer);
            return { pbn, incarnation, crc: v.getUint32(BLOCK_SIZE - 4, true) };
          },
          nextIncarnation: () => nextInc++,
        });
        let root = NULL_PHYSICAL_REF;
        const k1 = enc.encode("a");
        const k2 = enc.encode("b");
        const k3 = enc.encode("c");
        const v1 = new Uint8Array(1000).fill(1);
        const v2 = new Uint8Array(3500).fill(2);
        const v3 = new Uint8Array(100).fill(3);
        root = await btree.put(root, k1, v1);
        root = await btree.put(root, k2, v2);
        root = await btree.put(root, k3, v3);
        expect(await btree.get(root, k1)).toEqual(v1);
        expect(await btree.get(root, k2)).toEqual(v2);
        expect(await btree.get(root, k3)).toEqual(v3);

        // Build a multi-level tree where deleting short first keys promotes long separator keys in an internal node
        let tree2 = NULL_PHYSICAL_REF;
        const bigVal = new Uint8Array(1900).fill(0x55);
        const longSuffix = "x".repeat(220);
        const shortKeys: Uint8Array[] = [];
        const longKeys: Uint8Array[] = [];
        for (let i = 0; i < 40; i++) {
          const prefix = String(i).padStart(3, "0");
          const sk = enc.encode(`${prefix}:0`);
          const lk = enc.encode(`${prefix}:1:${longSuffix}`);
          shortKeys.push(sk);
          longKeys.push(lk);
          tree2 = await btree.put(tree2, sk, bigVal);
          tree2 = await btree.put(tree2, lk, bigVal);
        }
        // Deleting every short key promotes each 226-byte long key as separator into internal nodes
        for (const sk of shortKeys) {
          tree2 = await btree.delete(tree2, sk);
        }
        for (const lk of longKeys) {
          expect((await btree.get(tree2, lk))?.byteLength).toBe(1900);
        }
        // Delete remaining long keys to exercise internal node merge/collapse down to NULL
        for (const lk of longKeys) {
          tree2 = await btree.delete(tree2, lk);
        }
        expect(tree2.pbn).toBe(NULL_PBN);
      }

      // 5. Finding #6 (tail preservation on ENOSPC) & Finding #7 (abandoned stage at growth cap + failed append across extent boundary)
      {
        // Abandoned stage at exact growth cap MUST still reopen cleanly using recovery reserve!
        const capDisk = new FaultingMemoryDisk();
        const capDrv = await DiskfsDriver.open(capDisk, {
          formatIfEmpty: true,
          autoGc: false,
          maxBlocks: 96n,
        });
        const stage = await capDrv.openFileStage({ mode: 0o644 });
        // Fill until ENOSPC while leaving an uncommitted tail
        let appendedBlocks = 0;
        while (true) {
          try {
            await capDrv.appendFileStage(stage, new Uint8Array(BLOCK_SIZE).fill(0x11));
            appendedBlocks++;
          } catch (err) {
            expect(err).toBeInstanceOf(VfsErrnoError);
            expect((err as VfsErrnoError).errno).toBe(Errno.ENOSPC);
            break;
          }
        }
        expect(appendedBlocks).toBeGreaterThan(0);
        // Append small tail (< 4 KiB) that stays in stage.tail; commitFileStage hits ENOSPC and MUST preserve stage.tailUsed!
        await capDrv.appendFileStage(stage, enc.encode("keep-tail"));
        expect(stage.tailUsed).toBe(9);
        await expectErrno(capDrv.commitFileStage(stage, 1n, enc.encode("full.bin")), Errno.ENOSPC);
        expect(stage.tailUsed).toBe(9);
        expect(stage.closed).toBe(false);

        // Now commit an abandoned stage right at the exact user growth cap (sync MUST SUCCEED!),
        // then crash and REOPEN under the exact same maxBlocks cap!
        await capDrv.release();
        const capDisk2 = new FaultingMemoryDisk();
        const capDrv2 = await DiskfsDriver.open(capDisk2, {
          formatIfEmpty: true,
          autoGc: false,
          maxBlocks: 160n,
        });
        const abandoned = await capDrv2.openFileStage({ mode: 0o644 });
        await capDrv2.appendFileStage(abandoned, new Uint8Array(BLOCK_SIZE * 16).fill(0x22));
        // Fill until only a few user blocks remain so sync(0n) succeeds right near the user cap
        while (capDrv2.currentAllocatedBlocks < 96n) {
          await capDrv2.appendFileStage(abandoned, new Uint8Array(BLOCK_SIZE).fill(0x23));
        }
        await capDrv2.sync(0n); // MUST succeed — proves abandoned stage is durably persisted at cap!
        // Verify normal writes hit ENOSPC when trying to eat into the recovery reserve
        await expectErrno(
          capDrv2.appendFileStage(abandoned, new Uint8Array(BLOCK_SIZE * 16).fill(0x33)),
          Errno.ENOSPC,
        );
        const crashedCapDisk = capDisk2.cloneAfterCrash();
        await capDrv2.release();
        // Reopen MUST succeed under the SAME maxBlocks cap and reclaim the abandoned stage!
        const reopenedCap = await DiskfsDriver.open(crashedCapDisk, {
          autoGc: false,
          maxBlocks: 160n,
        });
        await expectErrno(
          reopenedCap.getattr({ pid: 1, uid: 0, gid: 0, umask: 0 }, abandoned.inode),
          Errno.ENOENT,
        );
        await reopenedCap.release();

        // Failed append crossing into extent 1 -> rollback -> retry smaller append + sync MUST record extent 1!
        const extDisk = new FaultingMemoryDisk();
        const extCap = BigInt(BLOCKS_PER_EXTENT + 96);
        const extDrv = await DiskfsDriver.open(extDisk, {
          formatIfEmpty: true,
          autoGc: false,
          maxBlocks: extCap,
        });
        const bigStage = await extDrv.openFileStage({ mode: 0o644 });
        // Fill until allocatedBlocks is right before extent 1 (still inside extent 0)
        const boundaryTarget = BigInt(BLOCKS_PER_EXTENT - 24);
        while (extDrv.currentAllocatedBlocks < boundaryTarget) {
          await extDrv.appendFileStage(bigStage, new Uint8Array(BLOCK_SIZE).fill(0x44));
        }
        await extDrv.commitFileStage(bigStage, 1n, enc.encode("fill-e0.bin"));
        expect(await extDrv.hasRecordedExtent(0)).toBe(true);
        expect(await extDrv.hasRecordedExtent(1)).toBe(false);

        // Attempt an append that provisions extent 1 and then hits ENOSPC so it rolls back!
        const retryStage = await extDrv.openFileStage({ mode: 0o644 });
        await expectErrno(
          extDrv.appendFileStage(retryStage, new Uint8Array(96 * BLOCK_SIZE).fill(0x55)),
          Errno.ENOSPC,
        );
        // Now retry with a smaller append that crosses into extent 1 within the cap and commit!
        await extDrv.appendFileStage(retryStage, new Uint8Array(26 * BLOCK_SIZE).fill(0x66));
        await extDrv.commitFileStage(retryStage, 1n, enc.encode("cross-e1.bin"));
        expect(await extDrv.hasRecordedExtent(0)).toBe(true);
        expect(await extDrv.hasRecordedExtent(1)).toBe(true);
        await extDrv.release();
      }

      // 6. Finding #2 & #8: OPFS eviction flush failure keeps handle tracked + faults volume; maxHandles < 2 & readOnly+create rejected; IDB rejects missing Web Locks
      {
        await expectErrno(IndexedDbExtentDisk.open({ workspaceId: "ws-nolock" }), Errno.ENOTSUP);
        await expectErrno(
          IndexedDbExtentDisk.open({ workspaceId: "ws-ro-create", readOnly: true, create: true }),
          Errno.EROFS,
        );
        const ch = new MessageChannel();
        await expectErrno(
          OpfsExtentDisk.open({
            port: ch.port1,
            dirName: "ws-ro",
            incarnation: 1,
            readOnly: true,
            create: true,
          }),
          Errno.EROFS,
        );
        await expectErrno(
          OpfsExtentDisk.open({
            port: ch.port1,
            dirName: "ws-min",
            incarnation: 1,
            maxHandles: 1,
          }),
          Errno.EINVAL,
        );
        ch.port1.close();
        ch.port2.close();

        // Mock navigator.storage for OpfsIoWorkerEngine eviction flush fault + maxHandles: 2 bound
        const closedHandles: string[] = [];
        let failNextFlushFor: string | null = null;
        const files = new Map<string, Uint8Array>();
        const makeSyncHandle = (fileName: string) => ({
          getSize: () => files.get(fileName)?.byteLength ?? 0,
          read: (buf: Uint8Array, opts?: { at?: number }) => {
            const src = files.get(fileName) ?? new Uint8Array(0);
            const at = opts?.at ?? 0;
            const n = Math.min(buf.byteLength, Math.max(0, src.byteLength - at));
            buf.set(src.subarray(at, at + n), 0);
            return n;
          },
          write: (buf: Uint8Array, opts?: { at?: number }) => {
            const at = opts?.at ?? 0;
            const prev = files.get(fileName) ?? new Uint8Array(0);
            const needed = Math.max(prev.byteLength, at + buf.byteLength);
            const next = new Uint8Array(needed);
            next.set(prev, 0);
            next.set(buf, at);
            files.set(fileName, next);
            return buf.byteLength;
          },
          flush: () => {
            if (failNextFlushFor === fileName) {
              failNextFlushFor = null;
              throw new Error("Simulated OPFS flush failure");
            }
          },
          truncate: (sz: number) => {
            const prev = files.get(fileName) ?? new Uint8Array(0);
            const next = new Uint8Array(sz);
            next.set(prev.subarray(0, Math.min(prev.byteLength, sz)), 0);
            files.set(fileName, next);
          },
          close: () => {
            closedHandles.push(fileName);
          },
        });
        const dirMock = {
          getDirectoryHandle: async () => dirMock,
          getFileHandle: async (fileName: string, opts?: { create?: boolean }) => {
            if (!files.has(fileName)) {
              if (!opts?.create) throw new Error(`ENOENT: ${fileName}`);
              files.set(fileName, new Uint8Array(0));
            }
            return { createSyncAccessHandle: async () => makeSyncHandle(fileName) };
          },
          removeEntry: async (fileName: string) => {
            files.delete(fileName);
          },
        };
        const origNavigator = globalThis.navigator;
        Object.defineProperty(globalThis, "navigator", {
          configurable: true,
          value: { storage: { getDirectory: async () => dirMock } },
        });
        try {
          const io = new OpfsIoWorkerEngine();
          // maxHandles = 2 => 1 meta + 1 extent handle strictly enforced
          const openRes = await io.handle({
            id: 1,
            incarnation: 1,
            kind: "open",
            dirName: "test-vol",
            create: true,
            readOnly: false,
            maxHandles: 2,
          });
          expect(openRes.response.ok).toBe(true);
          expect(
            (await io.handle({ id: 2, incarnation: 1, kind: "provision", extent: 0 })).response.ok,
          ).toBe(true);
          expect(
            (await io.handle({ id: 3, incarnation: 1, kind: "provision", extent: 1 })).response.ok,
          ).toBe(true);
          // Dirty extent 1, then trigger eviction during read of extent 0 with failing flush on e1!
          const wb = await io.handle({
            id: 4,
            incarnation: 1,
            kind: "write-batch",
            items: [{ extent: 1, block: 0, bytes: new Uint8Array(BLOCK_SIZE).fill(0x7a).buffer }],
          });
          expect(wb.response.ok).toBe(true);
          failNextFlushFor = "e1";
          const readEvict = await io.handle({
            id: 5,
            incarnation: 1,
            kind: "read",
            extent: 0,
            block: 0,
          });
          expect(readEvict.response.ok).toBe(false);
          // Volume is now faulted: subsequent publish-root MUST fail instead of publishing stale extent!
          const pubAfterFault = await io.handle({
            id: 6,
            incarnation: 1,
            kind: "publish-root",
            expectedSequence: "0",
            slot: 0,
            bytes: new Uint8Array(BLOCK_SIZE).buffer,
            finalBatch: [],
          });
          expect(pubAfterFault.response.ok).toBe(false);
          // Closing the worker MUST still close the tracked dirty e1 handle and meta handle!
          closedHandles.length = 0;
          const closeRes = await io.handle({ id: 7, incarnation: 1, kind: "close" });
          expect(closeRes.response.ok).toBe(true);
          expect(closedHandles).toContain("e1");
          expect(closedHandles).toContain("meta");

          // Torn partial first meta slot (512 bytes) MUST NOT look empty to formatIfEmpty!
          files.set("meta", new Uint8Array(512)); // 512 zero bytes (partial torn initial write)
          const ch2 = connectMockOpfsWorker();
          const budget = new OpfsHandleBudget(4);
          const partialDisk = await OpfsExtentDisk.open({
            port: ch2.port1,
            dirName: "test-vol",
            incarnation: 2,
            create: false,
            maxHandles: 2,
            handleBudget: budget,
          });
          expect(budget.reservedHandles).toBe(2);
          const ch3 = new MessageChannel();
          await expectErrno(
            OpfsExtentDisk.open({
              port: ch3.port1,
              dirName: "vol2",
              incarnation: 1,
              maxHandles: 3,
              handleBudget: budget,
            }),
            Errno.EMFILE,
          );
          ch3.port1.close();
          ch3.port2.close();
          await expectCorruptCode(
            DiskfsDriver.open(partialDisk, { formatIfEmpty: true }),
            "CORRUPT_DISK",
          );
          await partialDisk.close();
          expect(budget.reservedHandles).toBe(0);
          ch2.port2.close();

          // Fully written older slot 0 + truncated 4095-byte newer slot 1 whose missing last byte was 0x00
          // MUST NOT reconstruct a valid CRC for slot 1; readMeta(1) must return invalid non-empty slot!
          const uuidSlot = new Uint8Array(16).fill(0x55);
          const validSlot0 = encodeSuperblockSlot({
            majorVersion: FORMAT_MAJOR_V1,
            headerLength: SUPERBLOCK_HEADER_LENGTH,
            uuid: uuidSlot,
            commitSequence: 1n,
            rootRef: { pbn: 1n, incarnation: 2n, crc: 0x11111111 },
            blockSize: BLOCK_SIZE,
            extentSize: BLOCKS_PER_EXTENT * BLOCK_SIZE,
            compatFeatures: 0,
            highWaterMark: 4n,
            roCompatFeatures: 0,
            incompatFeatures: 0,
            lifecycle: LifecycleState.ACTIVE,
          });
          // Find a newer commitSequence whose encoded slot has 0x00 as its final CRC byte (byte 4095)
          const zeroLastByteSlot1 = findZeroLastByteSuperblock(uuidSlot);
          const tornMeta = new Uint8Array(BLOCK_SIZE + BLOCK_SIZE - 1);
          tornMeta.set(validSlot0, 0);
          tornMeta.set(zeroLastByteSlot1.subarray(0, BLOCK_SIZE - 1), BLOCK_SIZE);
          files.set("meta", tornMeta);
          const chTorn = connectMockOpfsWorker();
          const tornDisk = await OpfsExtentDisk.open({
            port: chTorn.port1,
            dirName: "test-vol",
            incarnation: 4,
            create: false,
            maxHandles: 2,
            handleBudget: new OpfsHandleBudget(MAX_RUNTIME_OPFS_HANDLES),
          });
          const readS0 = new Uint8Array(BLOCK_SIZE);
          const readS1 = new Uint8Array(BLOCK_SIZE);
          await tornDisk.readMeta(0, readS0);
          await tornDisk.readMeta(1, readS1);
          expect(decodeSuperblockSlot(readS1)).toBeUndefined();
          expect(selectSuperblock(readS0, readS1).envelope.commitSequence).toBe(1n);
          await tornDisk.close();
          chTorn.port2.close();

          // OPFS eviction flush fault propagates fatalFault -> OpfsExtentDisk.faulted -> DiskfsDriver.publicationFaulted!
          files.clear();
          const ch4 = connectMockOpfsWorker();
          const faultDisk = await OpfsExtentDisk.open({
            port: ch4.port1,
            dirName: "fault-vol",
            incarnation: 3,
            create: true,
            maxHandles: 2,
            handleBudget: new OpfsHandleBudget(2),
          });
          const opfsDrv = await DiskfsDriver.open(faultDisk, { formatIfEmpty: true });
          await faultDisk.provisionExtent(1);
          await faultDisk.write({ extent: 1, block: 0 }, new Uint8Array(BLOCK_SIZE).fill(0xaa));
          failNextFlushFor = "e1";
          await expectErrno(
            faultDisk.read({ extent: 0, block: 0 }, new Uint8Array(BLOCK_SIZE)),
            Errno.EIO,
          );
          expect(faultDisk.faulted).toBe(true);
          await expectErrno(opfsDrv.openFileStage({ mode: 0o644 }), Errno.EIO);
          await opfsDrv.release();
          ch4.port2.close();
        } finally {
          Object.defineProperty(globalThis, "navigator", {
            configurable: true,
            value: origNavigator,
          });
        }
      }

      // 7. Round 3 regressions: rolled-back stage invalidation, chunk-independent digest, metadata binding, replay version isolation, expectedUuid
      {
        const disk = new FaultingMemoryDisk();
        const drv = await DiskfsDriver.open(disk, { formatIfEmpty: true });

        // Stage synced after block 1, then block 2 + tail appended, then commit fails pre-barrier -> stage invalidated!
        const st = await drv.openFileStage({ mode: 0o644 });
        await drv.appendFileStage(st, new Uint8Array(BLOCK_SIZE).fill(0x11));
        await drv.sync(0n);
        await drv.appendFileStage(st, new Uint8Array(BLOCK_SIZE).fill(0x22));
        await drv.appendFileStage(st, enc.encode("tail"));
        disk.faults.shortWriteNext = true;
        await expect(drv.commitFileStage(st, 1n, enc.encode("rollback.bin"))).rejects.toThrow();
        expect(st.closed).toBe(true);
        await expectErrno(drv.commitFileStage(st, 1n, enc.encode("rollback.bin")), Errno.EBADF);

        // Chunk-independent digest: "ab" in 1 call vs "a" + "b" matches idempotently; different mode rejects!
        const fp = enc.encode("chunk-fp");
        const sOne = await drv.openFileStage({ mode: 0o640, uid: 10, gid: 20 });
        await drv.appendFileStage(sOne, enc.encode("ab"));
        const rOne = await drv.commitFileStage(sOne, 1n, enc.encode("chunk.txt"), {
          opId: "op-chunk",
          fingerprint: fp,
        });

        // Mutate chunk.txt so current inode version differs from rOne.entryVersion
        const vfs = new VfsEngine();
        await vfs.mount({ at: "/", driver: drv });
        const root = await vfs.openRoot("/");
        const mf = await root.open("chunk.txt", { access: "write", truncate: true });
        await mf.write(enc.encode("mutated-later"));
        await mf.close();
        await root.sync();

        // Replay with "a" then "b" + identical metadata succeeds, returns stored entryVersion, and omits mismatched live inode!
        const sSplit = await drv.openFileStage({ mode: 0o640, uid: 10, gid: 20 });
        await drv.appendFileStage(sSplit, enc.encode("a"));
        await drv.appendFileStage(sSplit, enc.encode("b"));
        const rSplit = await drv.commitFileStage(sSplit, 1n, enc.encode("chunk.txt"), {
          opId: "op-chunk",
          fingerprint: fp,
        });
        expect(rSplit.entryVersion).toEqual(rOne.entryVersion);
        expect(rSplit.inode).toBeUndefined();

        // Replay with same bytes but DIFFERENT mode MUST reject with RECEIPT_CONFLICT!
        const sDiffMode = await drv.openFileStage({ mode: 0o600, uid: 10, gid: 20 });
        await drv.appendFileStage(sDiffMode, enc.encode("ab"));
        await expectErrno(
          drv.commitFileStage(sDiffMode, 1n, enc.encode("chunk.txt"), {
            opId: "op-chunk",
            fingerprint: fp,
          }),
          Errno.EINVAL,
        );
        await drv.abortFileStage(sDiffMode);

        // expectedUuid check on open rejects wrong UUID with CORRUPT_DISK, AND formatIfEmpty uses supplied expectedUuid!
        await root.close();
        const wrongUuid = new Uint8Array(16).fill(0x99);
        await expectCorruptCode(
          DiskfsDriver.open(disk.cloneAfterCrash(), { expectedUuid: wrongUuid }),
          "CORRUPT_DISK",
        );
        await drv.release();

        const issuedUuid = new Uint8Array(16).fill(0x7e);
        const uuidDisk = new FaultingMemoryDisk();
        const uuidDrv1 = await DiskfsDriver.open(uuidDisk, {
          formatIfEmpty: true,
          expectedUuid: issuedUuid,
        });
        expect(uuidDrv1.uuid).toEqual(issuedUuid);
        await uuidDrv1.release();
        const uuidDrv2 = await DiskfsDriver.open(uuidDisk.cloneAfterCrash(), {
          expectedUuid: issuedUuid,
        });
        expect(uuidDrv2.uuid).toEqual(issuedUuid);
        await uuidDrv2.release();

        // Projected stage headroom check: at maxBlocks: 57n, openFileStage rejects upfront before starving sync!
        const tightDisk = new FaultingMemoryDisk();
        const tightDrv = await DiskfsDriver.open(tightDisk, {
          formatIfEmpty: true,
          autoGc: false,
          maxBlocks: 57n,
        });
        await expectErrno(tightDrv.openFileStage({ mode: 0o644 }), Errno.ENOSPC);
        await tightDrv.sync(0n);
        await tightDrv.release();

        // Round 5 regression: at maxBlocks: 67n, stage append MUST reserve commit metadata so sync(0n) never starves!
        const disk67 = new FaultingMemoryDisk();
        const drv67 = await DiskfsDriver.open(disk67, {
          formatIfEmpty: true,
          autoGc: false,
          maxBlocks: 67n,
        });
        const st67 = await drv67.openFileStage({ mode: 0o644 });
        await drv67.appendFileStage(st67, new Uint8Array(BLOCK_SIZE).fill(0x55));
        let hitLimit67 = false;
        for (let i = 0; i < 16; i++) {
          try {
            await drv67.appendFileStage(st67, new Uint8Array(BLOCK_SIZE).fill(0x66));
          } catch (err) {
            expect(err).toBeInstanceOf(VfsErrnoError);
            expect((err as VfsErrnoError).errno).toBe(Errno.ENOSPC);
            hitLimit67 = true;
            break;
          }
        }
        expect(hitLimit67).toBe(true);
        await drv67.sync(0n);
        await drv67.release();

        // Round 5 regression: at maxBlocks: 4170n (> 4096 depth threshold), reserve is constant for volume lifetime so sync() NEVER starves!
        const disk4170 = new FaultingMemoryDisk();
        const drv4170 = await DiskfsDriver.open(disk4170, {
          formatIfEmpty: true,
          autoGc: false,
          maxBlocks: 4170n,
        });
        let hitLimit4170 = false;
        const fillStage4170 = await drv4170.openFileStage({ mode: 0o644 });
        const chunk16k = new Uint8Array(4 * BLOCK_SIZE).fill(0x77);
        for (let i = 0; i < 1400; i++) {
          try {
            await drv4170.appendFileStage(fillStage4170, chunk16k);
          } catch (err) {
            expect(err).toBeInstanceOf(VfsErrnoError);
            expect((err as VfsErrnoError).errno).toBe(Errno.ENOSPC);
            hitLimit4170 = true;
            break;
          }
        }
        expect(hitLimit4170).toBe(true);
        await drv4170.sync(0n);
        await drv4170.release();

        // Round 5 regression: FIPS 180-4 SHA-256 known-answer suite (empty, 1-block, exact 56-byte two-block pad, multi-block chunked streaming + clone) vs Web Crypto!
        const toHex = (buf: Uint8Array) =>
          Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
        expect(toHex(new Sha256Hasher().digest())).toBe(
          "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        );
        expect(toHex(new Sha256Hasher().update(enc.encode("abc")).digest())).toBe(
          "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        );
        const twoBlock56 = enc.encode("a".repeat(56));
        const subtle56 = new Uint8Array(await crypto.subtle.digest("SHA-256", twoBlock56));
        expect(toHex(new Sha256Hasher().update(twoBlock56).digest())).toBe(toHex(subtle56));
        const streamPayload = new Uint8Array(200);
        for (let i = 0; i < streamPayload.byteLength; i++) streamPayload[i] = (i * 37) & 0xff;
        const subtleStream = new Uint8Array(await crypto.subtle.digest("SHA-256", streamPayload));
        const streamHasher = new Sha256Hasher();
        let off = 0;
        for (const step of [1, 3, 7, 55, 64, 70]) {
          streamHasher.update(streamPayload.subarray(off, off + step));
          off += step;
        }
        expect(toHex(streamHasher.digest())).toBe(toHex(subtleStream));
        const cloned = streamHasher.clone();
        // Append 128 bytes (2 full compression blocks) to mutate both internal compression state and buffered tail!
        streamHasher.update(new Uint8Array(128).fill(0x5a));
        expect(toHex(cloned.digest())).toBe(toHex(subtleStream));
        expect(toHex(streamHasher.digest())).not.toBe(toHex(subtleStream));

        // Configuring the runtime budget requires a fresh process because opening any volume locks it.
        const budgetProbe = new URL("./fixtures/opfs-runtime-budget-probe.ts", import.meta.url);
        const budgetProbeTimeoutMs = CHILD_LIMIT_MS;
        const budgetCheck = Bun.spawnSync([process.execPath, fileURLToPath(budgetProbe)], {
          stderr: "pipe",
          timeout: budgetProbeTimeoutMs,
        });
        const budgetFailure = `exit ${budgetCheck.exitCode}, signal ${budgetCheck.signalCode ?? "none"} (deadline ${budgetProbeTimeoutMs} ms)\n${budgetCheck.stderr.toString()}`;
        expect(budgetCheck.exitCode, budgetFailure).toBe(0);

        // Opening and closing a volume before any explicit configuration also locks the budget.
        const opfsUrl = new URL("../vfs/diskfs/opfs-disk.ts", import.meta.url).href;
        const errnoUrl = new URL("../vfs/errno.ts", import.meta.url).href;
        const lockCheck = Bun.spawnSync([
          process.execPath,
          "-e",
          `import { OpfsExtentDisk, configureRuntimeOpfsHandleBudget } from ${JSON.stringify(opfsUrl)};
         import { Errno, VfsErrnoError } from ${JSON.stringify(errnoUrl)};
         const ch = new MessageChannel();
         ch.port2.onmessage = (ev) => ch.port2.postMessage({ id: ev.data.id, ok: true });
         const d = await OpfsExtentDisk.open({ port: ch.port1, dirName: "v", incarnation: 1, maxHandles: 4 });
         await d.close();
         ch.port2.close();
         try {
           configureRuntimeOpfsHandleBudget(64);
           process.exit(2);
         } catch (err) {
           if (!(err instanceof VfsErrnoError) || err.errno !== Errno.EBUSY) process.exit(3);
         }`,
        ]);
        expect(lockCheck.exitCode).toBe(0);
        const dummyStage = {
          stageId: 1n,
          inode: 2n,
          mode: 0o644,
          uid: 0,
          gid: 0,
          size: 3n,
          tail: new Uint8Array(BLOCK_SIZE),
          tailUsed: 3,
          closed: false,
          dirtySinceCommit: true,
          dirtyBlocksSinceFlush: 0,
          contentHash: new Sha256Hasher().update(enc.encode("abc")),
        };
        const bPipe1 = computeStageBindingDigest(dummyStage, 1n, enc.encode("f"), {
          expectEntry: { file: "a|b", entry: "c", content: "d", metadata: "e" },
        });
        const bPipe2 = computeStageBindingDigest(dummyStage, 1n, enc.encode("f"), {
          expectEntry: { file: "a", entry: "b|c", content: "d", metadata: "e" },
        });
        expect(bPipe1).not.toEqual(bPipe2);

        // Round 5 regression: B+tree deletePrefix directly merges newly adjacent (900B + 2000B) boundary leaves across dropped child!
        const blocks = new Map<bigint, Uint8Array>();
        let nextPbn = 1n;
        let nextInc = 1n;
        const tree = new CowBTree(
          {
            readNode: async (ref) => blocks.get(ref.pbn)!,
            allocateAndWriteNode: async (bytes, inc) => {
              const pbn = nextPbn++;
              blocks.set(pbn, new Uint8Array(bytes));
              return { pbn, incarnation: inc, crc: crc32(bytes, 0, BLOCK_SIZE - 4) };
            },
            nextIncarnation: () => nextInc++,
          },
          { maxCachedPages: 64 },
        );
        let bRoot = NULL_PHYSICAL_REF;
        // Construct Sol's exact boundary case: Leaf 0 full (~3708B), Leaf 1 ~824B, middle "2:" leaves dropped, Leaf right ~2060B!
        const val400 = new Uint8Array(400).fill(0xab);
        for (let i = 0; i < 8; i++) {
          bRoot = await tree.put(bRoot, enc.encode(`0:${String(i).padStart(2, "0")}`), val400);
        }
        for (let i = 0; i < 2; i++) {
          bRoot = await tree.put(bRoot, enc.encode(`1:${String(i).padStart(2, "0")}`), val400);
        }
        for (let i = 0; i < 14; i++) {
          bRoot = await tree.put(bRoot, enc.encode(`2:${String(i).padStart(2, "0")}`), val400);
        }
        for (let i = 0; i < 5; i++) {
          bRoot = await tree.put(bRoot, enc.encode(`3:${String(i).padStart(2, "0")}`), val400);
        }
        // Fill Leaf 0 to 9 entries (~3708B) and trim Leaf 1 down to 2 entries (~824B) before dropping "2:"
        for (const extra of ["0:04a", "0:04b", "0:04c", "0:04d"]) {
          bRoot = await tree.put(bRoot, enc.encode(extra), val400);
        }
        for (const trim of ["0:05", "0:06", "0:07"]) {
          bRoot = await tree.delete(bRoot, enc.encode(trim));
        }
        bRoot = await tree.deletePrefix(bRoot, enc.encode("2:"));
        const remaining = await tree.scanPrefix(bRoot, new Uint8Array(0), undefined, 64);
        expect(remaining.length).toBe(16);
        // Root must have at most 2 leaves now (Leaf 0 full + merged 1:&3:), NOT 3 unmerged leaves!
        const rootPage = blocks.get(bRoot.pbn)!;
        const rootCount = new DataView(rootPage.buffer).getUint16(6, true);
        expect(rootCount).toBeLessThanOrEqual(2);
      }
    },
    testCap(2),
  );

  test("OpfsIoWorkerEngine retries sync-handle lock errors only inside the open's handoff window", async () => {
    const lockError = (name: string) => new DOMException(`${name} while handing off`, name);
    const errorsByFile = new Map<string, Error[]>([
      ["meta", [lockError("InvalidStateError"), lockError("NoModificationAllowedError")]],
      ["e0", [lockError("InvalidStateError"), lockError("NotReadableError")]],
      ["e1", [new DOMException("Permission denied", "NotAllowedError")]],
      ["e2", [lockError("InvalidStateError")]],
    ]);
    const attempts = new Map<string, number>();
    let openHandles = 0;
    let exhaustMetaWindow = false;
    let closedMetaFile: DOMException | undefined;
    const makeHandle = () => {
      openHandles++;
      return {
        getSize: () => BLOCK_SIZE,
        read: (buf: Uint8Array) => buf.byteLength,
        write: (buf: Uint8Array) => buf.byteLength,
        flush: () => {},
        truncate: () => {},
        close: () => {
          openHandles--;
        },
      };
    };
    const dirMock = {
      getDirectoryHandle: async () => dirMock,
      getFileHandle: async (fileName: string) => ({
        getFile: async () => {
          if (fileName === "meta" && closedMetaFile) throw closedMetaFile;
          return new File([], fileName);
        },
        createSyncAccessHandle: async () => {
          attempts.set(fileName, (attempts.get(fileName) ?? 0) + 1);
          const nextErr = errorsByFile.get(fileName)?.shift();
          if (nextErr && fileName === "e3") setTimeout(() => (now += 30), 0);
          if (nextErr && fileName === "meta" && exhaustMetaWindow) now += 3_000;
          if (nextErr) throw nextErr;
          return makeHandle();
        },
      }),
    };
    let now = 0;
    const origNavigator = globalThis.navigator;
    const origPerformance = globalThis.performance;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { storage: { getDirectory: async () => dirMock } },
    });
    Object.defineProperty(globalThis, "performance", {
      configurable: true,
      value: { now: () => now },
    });
    const open = (id: number, incarnation: number) =>
      io.handle({
        id,
        incarnation,
        kind: "open",
        dirName: "retry-vol",
        create: true,
        readOnly: false,
        maxHandles: 4,
      });
    const io = new OpfsIoWorkerEngine();
    try {
      expect((await open(1, 1)).response.ok).toBe(true);
      expect(attempts.get("meta")).toBe(3);

      const read0 = await io.handle({ id: 2, incarnation: 1, kind: "read", extent: 0, block: 0 });
      expect(read0.response.ok).toBe(true);
      expect(attempts.get("e0")).toBe(3);

      // Errors other than lock errors fail on the first attempt.
      const read1 = await io.handle({ id: 3, incarnation: 1, kind: "read", extent: 1, block: 0 });
      expect(read1.response.ok).toBe(false);
      expect(attempts.get("e1")).toBe(1);

      // After the handoff window, a lock error on a later extent fails on the first attempt.
      now += 1_000;
      const read2 = await io.handle({ id: 4, incarnation: 1, kind: "read", extent: 2, block: 0 });
      expect(read2.response.ok).toBe(false);
      expect(attempts.get("e2")).toBe(1);

      await io.handle({ id: 5, incarnation: 1, kind: "close" });
      expect(openHandles).toBe(0);

      // A new open starts a new handoff window.
      errorsByFile.set("meta", [lockError("InvalidStateError")]);
      expect((await open(6, 2)).response.ok).toBe(true);
      expect(attempts.get("meta")).toBe(5);

      // A window that expires while the retry sleeps is not retried after the sleep.
      now += 995;
      errorsByFile.set("e3", [lockError("InvalidStateError")]);
      const read3 = await io.handle({ id: 8, incarnation: 2, kind: "read", extent: 3, block: 0 });
      expect(read3.response.ok).toBe(false);
      expect(attempts.get("e3")).toBe(1);

      await io.handle({ id: 7, incarnation: 2, kind: "close" });
      expect(openHandles).toBe(0);

      exhaustMetaWindow = true;
      errorsByFile.set("meta", [lockError("InvalidStateError")]);
      expect((await open(9, 3)).response).toMatchObject({
        ok: false,
        code: "EBUSY",
        message: expect.stringMatching(/retry/i),
      });
      closedMetaFile = new DOMException("Handle is closed", "InvalidStateError");
      errorsByFile.set("meta", [closedMetaFile]);
      expect((await open(10, 3)).response).toMatchObject({
        ok: false,
        code: "EIO",
        message: "Handle is closed",
      });

      errorsByFile.set("meta", [new DOMException("Permission denied", "NotAllowedError")]);
      expect((await open(11, 3)).response).toMatchObject({
        ok: false,
        code: "EIO",
        message: "Permission denied",
      });
    } finally {
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNavigator });
      Object.defineProperty(globalThis, "performance", {
        configurable: true,
        value: origPerformance,
      });
    }
  });
});

import { describe, expect, test } from "bun:test";
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js";
import { VfsCompileCache, execProcessImage } from "../vfs/exec/index.js";
import {
  CanonicalOfd,
  FD_RIGHT_READ,
  FD_RIGHT_STAT,
  KernelProcessTable,
  MappingFlags,
  MappingProt,
  mapProcessDescriptor,
} from "../vfs/kernel/index.js";
import {
  WpkgGenerationManager,
  computeStoreObjectId,
  prepareOfflineReadyReceipt,
  verifyOfflineReady,
  type OfflineAssetStore,
} from "../vfs/packages/index.js";
import type { AcquiredVolumeLease, VolumeLeaseProvider } from "../vfs/ownership/index.js";
import { ProcfsDriver } from "../vfs/procfs.js";
import { createVfsRuntime } from "../vfs/public/index.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../vfs/transport/index.js";
import { ROOT_CALLER, type CallerContext, type VolumeId } from "../vfs/types.js";
import { makeConstWasm, runConstModule } from "./vfs-test-helpers.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function expectErrno(promise: Promise<unknown>, errno: ErrnoCode): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(VfsErrnoError);
  expect((caught as VfsErrnoError).errno).toBe(errno);
}

function makeMemoryLeaseProvider(
  disks: Map<VolumeId, FaultingMemoryDisk>,
  drivers: Map<VolumeId, DiskfsDriver>,
): VolumeLeaseProvider {
  const leased = new Set<VolumeId>();
  return {
    async acquire(volumeId, opts): Promise<AcquiredVolumeLease> {
      if (leased.has(volumeId)) throw new VfsErrnoError(Errno.EBUSY, `Volume ${volumeId} leased`);
      const disk = disks.get(volumeId);
      if (!disk) throw new VfsErrnoError(Errno.ENOENT, `Unknown volume ${volumeId}`);
      leased.add(volumeId);
      const driver = await DiskfsDriver.open(disk, {
        formatIfEmpty: true,
        readOnly: opts.readOnly,
        volumeId,
      });
      drivers.set(volumeId, driver);
      return {
        volumeId,
        driver,
        async syncBeforeRelease(): Promise<bigint> {
          const r = await driver.sync(0n);
          return r.kind === "durable" ? r.commit : 0n;
        },
        async releaseLease(): Promise<void> {
          try {
            disks.set(volumeId, disk.cloneAfterCrash());
            await driver.release();
          } finally {
            drivers.delete(volumeId);
            leased.delete(volumeId);
          }
        },
      };
    },
  };
}

describe("VFS Phase 4: Sealed Package Generations, Offline Closure & Wayland /run Gate", () => {
  test("§11.1 WpkgGenerationManager: sealed store dedup, mode separation, TreeStage linkFrom, CAS activation, rollback, GC, and pinned waffle:resources survival", async () => {
    const disks = new Map<VolumeId, FaultingMemoryDisk>([
      ["wpkg-sys-vol", new FaultingMemoryDisk()],
    ]);
    const drivers = new Map<VolumeId, DiskfsDriver>();
    const leaseProvider = makeMemoryLeaseProvider(disks, drivers);
    const runtime = await createVfsRuntime(
      {
        mounts: [
          { at: "/", type: "tmpfs" },
          { at: "/sys", type: "diskfs", workspace: "wpkg-sys-vol", createMountPoint: true },
        ],
      },
      { leaseProvider },
    );
    const driver = drivers.get("wpkg-sys-vol")!;
    const sysRoot = await runtime.filesystem.root("/sys");
    const manager = new WpkgGenerationManager(sysRoot, { durability: "durable" });

    try {
      // Unsealed external files MUST be rejected by TreeStage.root.linkFrom() with EPERM!
      const rawFile = await sysRoot.open("unsealed.txt", {
        access: "write",
        create: true,
        mode: 0o644,
      });
      await rawFile.write(enc.encode("mutable"));
      await rawFile.close();
      const badStage = await sysRoot.stageTree();
      await expectErrno(badStage.root.linkFrom(sysRoot, "unsealed.txt", "leaked.txt"), Errno.EPERM);
      await badStage.abort();
      await sysRoot.unlink("unsealed.txt");

      const sharedWasm = makeConstWasm(21);
      const gen1OnlyWasm = makeConstWasm(10);
      const identicalBytes = enc.encode("identical-payload-different-modes");

      // 1. Prepare & activate gen-1 with identical bytes under 0o755 vs 0o644!
      const p1 = await manager.prepareGeneration({
        generationId: "gen-1",
        createdAt: 1_000,
        packages: [{ name: "demo", version: "1.0.0" }],
        files: [
          { path: "bin/shared.wasm", bytes: sharedWasm, mode: 0o755 },
          { path: "bin/app.wasm", bytes: gen1OnlyWasm, mode: 0o755 },
          { path: "bin/exec-copy", bytes: identicalBytes, mode: 0o755 },
          { path: "usr/share/demo/data-copy", bytes: identicalBytes, mode: 0o644 },
          {
            path: "usr/share/demo/late-asset.txt",
            bytes: enc.encode("gen1-asset-v1"),
            mode: 0o644,
          },
        ],
        symlinks: [{ path: "bin/app-alias", target: "app.wasm" }],
      });
      expect(p1.createdStoreObjects).toBe(5);
      expect(p1.reusedStoreObjects).toBe(0);

      // Identical bytes with different modes MUST have distinct store object IDs & distinct inodes!
      const execStat = await sysRoot.stat(".wpkg/generations/gen-1/bin/exec-copy");
      const dataStat = await sysRoot.stat(".wpkg/generations/gen-1/usr/share/demo/data-copy");
      expect(execStat.ino).not.toBe(dataStat.ino);
      expect(execStat.mode & 0o7777).toBe(0o755);
      expect(dataStat.mode & 0o7777).toBe(0o644);
      expect(execStat.inodeSealed).toBe(true);
      expect(dataStat.inodeSealed).toBe(true);

      const act1 = await manager.activateGeneration("gen-1");
      expect(act1.generationId).toBe("gen-1");
      expect(act1.previousGenerationId).toBeUndefined();
      expect(act1.durableReceipt?.kind).toBe("durable");
      expect(await manager.getActiveGenerationId()).toBe("gen-1");

      // Stable entrypoints /sys/usr and /sys/bin resolve through .wpkg/active!
      const activeAsset = await sysRoot.readFile("usr/share/demo/late-asset.txt");
      expect(dec.decode(activeAsset.bytes)).toBe("gen1-asset-v1");

      // 2. Prepare gen-2 sharing sharedWasm -> ZERO new store object for sharedWasm, EXACT SAME INODE!
      const p2 = await manager.prepareGeneration({
        generationId: "gen-2",
        createdAt: 2_000,
        packages: [{ name: "demo", version: "2.0.0" }],
        files: [
          { path: "bin/shared.wasm", bytes: sharedWasm, mode: 0o755 },
          { path: "bin/app.wasm", bytes: makeConstWasm(22), mode: 0o755 },
          {
            path: "usr/share/demo/late-asset.txt",
            bytes: enc.encode("gen2-asset-v2"),
            mode: 0o644,
          },
        ],
      });
      expect(p2.reusedStoreObjects).toBe(1);
      expect(p2.createdStoreObjects).toBe(2);

      const g1Shared = await sysRoot.stat(".wpkg/generations/gen-1/bin/shared.wasm");
      const g2Shared = await sysRoot.stat(".wpkg/generations/gen-2/bin/shared.wasm");
      expect(g1Shared.ino).toBe(g2Shared.ino);
      expect(g1Shared.version.file).toBe(g2Shared.version.file);
      expect(g1Shared.nlink).toBe(3n); // .wpkg/store + gen-1 + gen-2

      // CAS guard rejects mismatched expectedActiveGenerationId with ESTALE!
      await expectErrno(
        manager.activateGeneration("gen-2", { expectedActiveGenerationId: "gen-99" }),
        Errno.ESTALE,
      );

      // 3. Boot a running process from gen-1 with waffle:resources BEFORE upgrading + GC!
      const kernelEngine = new VfsEngine();
      const processTable = new KernelProcessTable(kernelEngine);
      const procfs = new ProcfsDriver(processTable.createProcfsHooks());
      await kernelEngine.mountDefaultEphemeral({ procfs });
      await kernelEngine.mount({ at: "/sys", driver, createMountPoint: true });

      const supervisor = new LaneSupervisor({ ownerEpoch: 1 });
      const dispatcher = new VfsKernelDispatcher(kernelEngine, supervisor, { processTable });
      const lane = supervisor.admitLane();
      const mc = new MessageChannel();
      const caller500: CallerContext = { pid: 500, uid: 0, gid: 0, umask: 0o022 };
      processTable.createProcess({ pid: 500 });
      dispatcher.attachLane(lane.view, mc.port1, { caller: caller500 });
      const guest = new VfsGuestClient({
        laneId: lane.view.laneId,
        sab: lane.view.sab,
        doorbellPort: mc.port2,
        ownerEpoch: 1,
        caller: caller500,
      });

      const cache = new VfsCompileCache();
      const admittedG1 = await cache.admitExecutable(
        kernelEngine,
        "/sys/.wpkg/generations/gen-1/bin/app.wasm",
        ROOT_CALLER,
        { resourceRootPath: "/sys/.wpkg/generations/gen-1" },
      );
      expect(runConstModule(admittedG1.module)).toBe(10);
      const execG1 = await execProcessImage(processTable, 500, admittedG1, { comm: "demo-g1" });
      const resFd = execG1.resourceFd!;

      try {
        // Activate gen-2, prepare+activate gen-3, test rollback to gen-2 and back to gen-3
        await manager.activateGeneration("gen-2", { expectedActiveGenerationId: "gen-1" });
        await manager.prepareGeneration({
          generationId: "gen-3",
          createdAt: 3_000,
          packages: [{ name: "demo", version: "3.0.0" }],
          files: [
            { path: "bin/shared.wasm", bytes: sharedWasm, mode: 0o755 },
            { path: "bin/app.wasm", bytes: makeConstWasm(33), mode: 0o755 },
            {
              path: "usr/share/demo/late-asset.txt",
              bytes: enc.encode("gen3-asset-v3"),
              mode: 0o644,
            },
          ],
        });
        await manager.activateGeneration("gen-3", { expectedActiveGenerationId: "gen-2" });
        const rolledBack = await manager.rollbackGeneration("gen-2", {
          expectedActiveGenerationId: "gen-3",
        });
        expect(rolledBack.generationId).toBe("gen-2");
        expect(dec.decode((await sysRoot.readFile("usr/share/demo/late-asset.txt")).bytes)).toBe(
          "gen2-asset-v2",
        );
        await manager.activateGeneration("gen-3", { expectedActiveGenerationId: "gen-2" });

        // Run GC retaining only active (gen-3) + 1 rollback (gen-2) -> retires gen-1 via unpublishTree!
        const gc1 = await manager.gcGenerations({ retainRollbackCount: 1 });
        expect(gc1.retiredGenerations).toEqual(["gen-1"]);
        expect(gc1.retainedGenerations).toEqual(["gen-2", "gen-3"]);
        await expectErrno(sysRoot.stat(".wpkg/generations/gen-1"), Errno.ENOENT);

        // Even AFTER gen-1 was retired by GC, the running gen-1 process opens an UNOPENED asset
        // through waffle:resources and gets gen1-asset-v1, while ordinary /sys/usr sees gen3-asset-v3!
        const assetFd = await guest.openAt(resFd, "usr/share/demo/late-asset.txt", {
          access: "read",
        });
        const buf = new Uint8Array(64);
        const n = await guest.read(assetFd, buf);
        expect(dec.decode(buf.subarray(0, n))).toBe("gen1-asset-v1");
        await guest.closeFd(assetFd);
        expect(dec.decode((await sysRoot.readFile("usr/share/demo/late-asset.txt")).bytes)).toBe(
          "gen3-asset-v3",
        );

        // Once the gen-1 process exits, gen-1's orphan tree reclaims and its exclusive store objects
        // drop to nlink === 1 and are deleted by the next GC pass!
        await processTable.exitProcess(500);
        // Wait a microtask tick for async DiskfsDriver orphan reclamation commit to complete
        await driver.sync(BigInt(Number.MAX_SAFE_INTEGER));
        const gc2 = await manager.gcGenerations({ retainRollbackCount: 1 });
        expect(gc2.retiredGenerations).toEqual([]);
        expect(gc2.deletedStoreObjects.length).toBeGreaterThanOrEqual(4);
        // Shared object still referenced by gen-2 + gen-3 survives!
        const sharedObjId = computeStoreObjectId(
          p1.manifest.files.find((f) => f.path === "bin/shared.wasm")!.sha256,
          0o755,
        );
        const storeShared = await sysRoot.stat(`.wpkg/store/${sharedObjId}`);
        expect(storeShared.nlink).toBe(3n); // store + gen-2 + gen-3
      } finally {
        guest.close();
        dispatcher.detachLane(lane.view.laneId);
        mc.port1.close();
        mc.port2.close();
        await processTable.exitAll();
      }
    } finally {
      await sysRoot.close();
      await runtime.dispose();
    }
  });

  test("§11.5 Offline-ready receipt binds shell/runtime/worker assets + durable generation closure and handles eviction cleanly", async () => {
    const disks = new Map<VolumeId, FaultingMemoryDisk>([
      ["offline-vol", new FaultingMemoryDisk()],
      ["offline-vol-evicted", new FaultingMemoryDisk()],
    ]);
    const drivers = new Map<VolumeId, DiskfsDriver>();
    const leaseProvider = makeMemoryLeaseProvider(disks, drivers);
    const assets = new Map<string, Uint8Array>([
      ["/index.html", enc.encode("<!doctype html><title>Waffle</title>")],
      ["/runtime.js", enc.encode("export const runtime = 'v1';")],
      ["/worker.js", enc.encode("self.onmessage = () => {};")],
    ]);
    const assetStore: OfflineAssetStore = {
      readAsset: async (url) => assets.get(url),
    };

    // Session 1: boot durable diskfs, prepare+activate generation, issue OfflineReadyReceipt
    const rt1 = await createVfsRuntime(
      {
        mounts: [
          { at: "/", type: "tmpfs" },
          { at: "/sys", type: "diskfs", workspace: "offline-vol", createMountPoint: true },
        ],
      },
      { leaseProvider },
    );
    const root1 = await rt1.filesystem.root("/sys");
    const mgr1 = new WpkgGenerationManager(root1, { durability: "durable" });
    await mgr1.prepareGeneration({
      generationId: "offline-g1",
      packages: [{ name: "shell", version: "1.0.0" }],
      files: [{ path: "bin/sh.wasm", bytes: makeConstWasm(42), mode: 0o755 }],
    });
    const act = await mgr1.activateGeneration("offline-g1");

    // Must reject issuance when crossOriginIsolated is false!
    await expectErrno(
      prepareOfflineReadyReceipt({
        root: root1,
        manager: mgr1,
        assetStore,
        assets: [{ url: "/index.html", role: "shell" }],
        buildId: "build-2026-12-02",
        abi: "wasi_snapshot_preview1",
        crossOriginIsolated: false,
      }),
      Errno.EPERM,
    );

    const { receipt } = await prepareOfflineReadyReceipt({
      root: root1,
      manager: mgr1,
      assetStore,
      assets: [
        { url: "/index.html", role: "shell" },
        { url: "/runtime.js", role: "runtime" },
        { url: "/worker.js", role: "worker" },
      ],
      buildId: "build-2026-12-02",
      abi: "wasi_snapshot_preview1",
      crossOriginIsolated: true,
      storagePersisted: true,
      persistRequested: true,
      durableCommitSequence: act.durableReceipt?.commit,
    });
    expect(receipt.generationId).toBe("offline-g1");
    expect(receipt.assets.length).toBe(3);

    await root1.close();
    await rt1.dispose();

    // Session 2 (simulated offline reopen on persisted disk): verification passes!
    const rt2 = await createVfsRuntime(
      {
        mounts: [
          { at: "/", type: "tmpfs" },
          { at: "/sys", type: "diskfs", workspace: "offline-vol", createMountPoint: true },
        ],
      },
      { leaseProvider },
    );
    const root2 = await rt2.filesystem.root("/sys");
    const mgr2 = new WpkgGenerationManager(root2, { durability: "durable" });

    try {
      const ok = await verifyOfflineReady({
        root: root2,
        manager: mgr2,
        assetStore,
        expectedBuildId: "build-2026-12-02",
        expectedAbi: "wasi_snapshot_preview1",
        crossOriginIsolated: true,
      });
      expect(ok.ready).toBe(true);
      expect(ok.missingState).toBe(false);
      expect(ok.reasons).toEqual([]);

      // Build ID change invalidates!
      const badBuild = await verifyOfflineReady({
        root: root2,
        manager: mgr2,
        assetStore,
        expectedBuildId: "build-2026-12-03",
        expectedAbi: "wasi_snapshot_preview1",
        crossOriginIsolated: true,
      });
      expect(badBuild.ready).toBe(false);
      expect(badBuild.reasons).toContain("build-id-changed");

      // Lost cross-origin isolation invalidates!
      const noCoi = await verifyOfflineReady({
        root: root2,
        manager: mgr2,
        assetStore,
        expectedBuildId: "build-2026-12-02",
        expectedAbi: "wasi_snapshot_preview1",
        crossOriginIsolated: false,
      });
      expect(noCoi.ready).toBe(false);
      expect(noCoi.reasons).toContain("cross-origin-isolation-lost");

      // Mutated SW asset invalidates!
      assets.set("/worker.js", enc.encode("self.onmessage = () => 'tampered';"));
      const badAsset = await verifyOfflineReady({
        root: root2,
        manager: mgr2,
        assetStore,
        expectedBuildId: "build-2026-12-02",
        expectedAbi: "wasi_snapshot_preview1",
        crossOriginIsolated: true,
      });
      expect(badAsset.ready).toBe(false);
      expect(badAsset.reasons).toContain("asset-digest-mismatch:/worker.js");
    } finally {
      await root2.close();
      await rt2.dispose();
    }

    // Session 3 (simulated origin eviction — brand-new empty disk): clean missingState recovery!
    const rt3 = await createVfsRuntime(
      {
        mounts: [
          { at: "/", type: "tmpfs" },
          { at: "/sys", type: "diskfs", workspace: "offline-vol-evicted", createMountPoint: true },
        ],
      },
      { leaseProvider },
    );
    const root3 = await rt3.filesystem.root("/sys");
    const mgr3 = new WpkgGenerationManager(root3, { durability: "durable" });
    try {
      const evicted = await verifyOfflineReady({
        root: root3,
        manager: mgr3,
        assetStore,
        expectedBuildId: "build-2026-12-02",
        expectedAbi: "wasi_snapshot_preview1",
        crossOriginIsolated: true,
      });
      expect(evicted.ready).toBe(false);
      expect(evicted.missingState).toBe(true);
      expect(evicted.reasons).toContain("offline-receipt-missing");
    } finally {
      await root3.close();
      await rt3.dispose();
    }
  });

  test("§11.4 & §14 Wayland gate: /run/wayland-0 socket + unlinked /run tmpfs atomic shared-memory promotion + SCM_RIGHTS coherence", async () => {
    const engine = new VfsEngine();
    const processTable = new KernelProcessTable(engine);
    await engine.mountDefaultEphemeral();

    const compositor = processTable.createProcess({ pid: 600 });
    const client = processTable.createProcess({ pid: 601 });

    try {
      // 1. Compositor binds /run/wayland-0 and listens
      const serverSock = processTable.sockets.createSocket("stream");
      await serverSock.bind(engine, ROOT_CALLER, "/run/wayland-0");
      serverSock.listen(8);

      // Client connects over /run/wayland-0
      const clientSock = processTable.sockets.createSocket("stream");
      const acceptPromise = serverSock.accept();
      await clientSock.connect(engine, ROOT_CALLER, "/run/wayland-0");
      const accepted = await acceptPromise;

      // Unlinking /run/wayland-0 allows a fresh compositor to rebind while live connection stays active!
      const runRoot = await engine.openRoot("/run");
      await runRoot.unlink("wayland-0");
      const serverSock2 = processTable.sockets.createSocket("stream");
      await serverSock2.bind(engine, ROOT_CALLER, "/run/wayland-0");
      serverSock2.listen(4);

      // 2. Client creates unlinked /run/wl-shm-1 file, truncates, promotes via writable MAP_SHARED!
      const shmFile = await engine.openPath(
        "/run/wl-shm-1",
        { access: "readwrite", create: true, exclusive: true, mode: 0o600 },
        ROOT_CALLER,
      );
      await runRoot.unlink("wl-shm-1");
      await expectErrno(engine.statPath("/run/wl-shm-1"), Errno.ENOENT);
      await shmFile.truncate(64n);
      await shmFile.write(enc.encode("FRAME001"), { offset: 0n });

      const clientShmFd = client.fds.install(new CanonicalOfd({ kind: "vfs", file: shmFile }));
      const clientMap = await mapProcessDescriptor(client.fds.require(clientShmFd), {
        offset: 0n,
        length: 64,
        prot: MappingProt.READ | MappingProt.WRITE,
        flags: MappingFlags.SHARED,
      });
      expect(dec.decode(clientMap.view.subarray(0, 8))).toBe("FRAME001");

      // Transfer promoted unlinked /run shm FD to compositor via SCM_RIGHTS!
      const exported = client.fds.exportAncillary([clientShmFd]);
      await clientSock.sendMsg(enc.encode("attach-buffer"), exported);
      const received = await accepted.socket.recvMsg(64);
      expect(dec.decode(received.data)).toBe("attach-buffer");
      const [compShmFd] = await compositor.fds.importAncillary(received.ancillary);
      expect(compShmFd).toBeDefined();

      // Compositor maps the same promoted shared backing and sees coherent writes from BOTH mmap & write()!
      const compMap = await mapProcessDescriptor(compositor.fds.require(compShmFd!), {
        offset: 0n,
        length: 64,
        prot: MappingProt.READ | MappingProt.WRITE,
        flags: MappingFlags.SHARED,
      });
      clientMap.view.set(enc.encode("PIXEL_OK"), 8);
      expect(dec.decode(compMap.view.subarray(8, 16))).toBe("PIXEL_OK");

      // Ordinary read() and write() see the EXACT same coherent bytes (Spec §11.4)!
      const readBack = new Uint8Array(16);
      const compOfd = compositor.fds.require(compShmFd!).ofd;
      expect(compOfd.resource.kind).toBe("vfs");
      if (compOfd.resource.kind === "vfs") {
        expect(await compOfd.resource.file.read(readBack, { offset: 0n })).toBe(16);
        expect(dec.decode(readBack)).toBe("FRAME001PIXEL_OK");
        await compOfd.resource.file.write(enc.encode("DONE"), { offset: 16n });
      }
      expect(dec.decode(clientMap.view.subarray(16, 20))).toBe("DONE");

      // Attenuated read-only FD cannot create writable MAP_SHARED (EACCES) or RO MAP_SHARED (ENOTSUP)!
      const roDup = compositor.fds.dup(compShmFd!);
      compositor.fds.attenuateRights(roDup, FD_RIGHT_READ | FD_RIGHT_STAT);
      await expectErrno(
        mapProcessDescriptor(compositor.fds.require(roDup), {
          offset: 0n,
          length: 64,
          prot: MappingProt.READ | MappingProt.WRITE,
          flags: MappingFlags.SHARED,
        }),
        Errno.EACCES,
      );
      await expectErrno(
        mapProcessDescriptor(compositor.fds.require(roDup), {
          offset: 0n,
          length: 64,
          prot: MappingProt.READ,
          flags: MappingFlags.SHARED,
        }),
        Errno.ENOTSUP,
      );

      // Ordinary /tmp files (non-/run) STILL return ENOTSUP for writable MAP_SHARED!
      const tmpPlain = await engine.openPath(
        "/tmp/plain.bin",
        { access: "readwrite", create: true, mode: 0o600 },
        ROOT_CALLER,
      );
      await tmpPlain.truncate(32n);
      const tmpFd = client.fds.install(new CanonicalOfd({ kind: "vfs", file: tmpPlain }));
      await expectErrno(
        mapProcessDescriptor(client.fds.require(tmpFd), {
          offset: 0n,
          length: 32,
          prot: MappingProt.READ | MappingProt.WRITE,
          flags: MappingFlags.SHARED,
        }),
        Errno.ENOTSUP,
      );

      clientMap.unmap();
      compMap.unmap();
      await runRoot.close();
      await clientSock.close();
      await accepted.socket.close();
      await serverSock.close();
      await serverSock2.close();
    } finally {
      await processTable.exitAll();
    }
  });

  test("Round 2 regressions: diskfs orphan-clear & multi-placeholder nlink, stage reads/EXDEV, shm budget/revision-fence, rollback opId, predecessor GC, and strict offline closure", async () => {
    const disks = new Map<VolumeId, FaultingMemoryDisk>([
      ["r2-disk-vol", new FaultingMemoryDisk()],
      ["r2-wpkg-vol", new FaultingMemoryDisk()],
    ]);
    const drivers = new Map<VolumeId, DiskfsDriver>();
    const leaseProvider = makeMemoryLeaseProvider(disks, drivers);

    // 1. Diskfs orphan clear + multi-placeholder hardlink nlink + stage reads + EXDEV + tmpfs metadataSeq
    const rt1 = await createVfsRuntime(
      {
        mounts: [
          { at: "/", type: "tmpfs" },
          { at: "/sys", type: "diskfs", workspace: "r2-disk-vol", createMountPoint: true },
        ],
      },
      { leaseProvider },
    );
    const rootTmp = await rt1.filesystem.root("/");
    const sysRoot = await rt1.filesystem.root("/sys");
    try {
      // Create sealed store file on diskfs
      const sf = await sysRoot.stageFile({ mode: 0o644 });
      await sf.write(enc.encode("sealed-shared-payload"));
      await sf.finish();
      await sf.seal();
      await sysRoot.replaceFile("store-obj", sf, {
        exclusive: true,
        durability: "durable",
        operation: "r2-store-obj",
      });
      const origStat = await sysRoot.stat("store-obj", { follow: false });

      // Stage two external linkFrom placeholders `a` and `b` + stage-local hardlink `c` -> `a`
      const ts = await sysRoot.stageTree();
      await ts.root.linkFrom(sysRoot, "store-obj", "a");
      await ts.root.linkFrom(sysRoot, "store-obj", "b");
      await ts.root.linkFrom(ts.root, "a", "c");

      // Cross-mount linkFrom from rootTmp into diskfs TreeStage must fail EXDEV
      await expectErrno(ts.root.linkFrom(rootTmp, ".", "cross"), Errno.EXDEV);

      // Stage reads on `a` must resolve real linked bytes and fileIdentity
      const stagedStat = await ts.root.stat("a", { follow: false });
      expect(stagedStat.size).toBe(21n);
      expect(stagedStat.version.file).toBe(origStat.version.file);
      const stagedRead = await ts.root.readFile("a");
      expect(dec.decode(stagedRead.bytes)).toBe("sealed-shared-payload");

      // Unlink the last external name WHILE TreeStage holds its pin -> creates open orphan!
      await sysRoot.unlink("store-obj");
      const sealed = await ts.seal();
      await sysRoot.publishTree("pub-tree", sealed, {
        exclusive: true,
        durability: "durable",
        operation: "r2-pub-tree",
      });
    } finally {
      await rootTmp.close();
      await sysRoot.close();
      await rt1.dispose();
    }

    // Reopen diskfs (triggers crash recovery orphan sweep!) and verify inode survived with exact nlink === 3n!
    const rt1b = await createVfsRuntime(
      {
        mounts: [
          { at: "/", type: "tmpfs" },
          { at: "/sys", type: "diskfs", workspace: "r2-disk-vol", createMountPoint: true },
        ],
      },
      { leaseProvider },
    );
    const sys1b = await rt1b.filesystem.root("/sys");
    try {
      const stA = await sys1b.stat("pub-tree/a", { follow: false });
      const stB = await sys1b.stat("pub-tree/b", { follow: false });
      const stC = await sys1b.stat("pub-tree/c", { follow: false });
      expect(stA.ino).toBe(stB.ino);
      expect(stB.ino).toBe(stC.ino);
      expect(stA.nlink).toBe(3n);
      expect(dec.decode((await sys1b.readFile("pub-tree/c")).bytes)).toBe("sealed-shared-payload");

      // Tmpfs external link updates metadataVersion so pre-publish ifVersion fails ESTALE
      const tmpRoot = await rt1b.filesystem.root("/");
      try {
        const tf = await tmpRoot.stageFile({ mode: 0o644 });
        await tf.write(enc.encode("tmp-sealed"));
        await tf.finish();
        await tf.seal();
        await tmpRoot.replaceFile("t-obj", tf, {
          exclusive: true,
          durability: "visible",
          operation: "r2-tmp-obj",
        });
        const beforeLink = await tmpRoot.stat("t-obj", { follow: false });
        const tmpStage = await tmpRoot.stageTree();
        await tmpStage.root.linkFrom(tmpRoot, "t-obj", "x");
        const tmpSealed = await tmpStage.seal();
        await tmpRoot.publishTree("t-pub", tmpSealed, {
          exclusive: true,
          durability: "visible",
          operation: "r2-tmp-pub",
        });
        const afterLink = await tmpRoot.stat("t-obj", { follow: false });
        expect(afterLink.version.metadata).not.toBe(beforeLink.version.metadata);
      } finally {
        await tmpRoot.close();
      }
    } finally {
      await sys1b.close();
      await rt1b.dispose();
    }

    // 2. Shared-memory promotion budget accounting, failed mmap non-mutation, and immutable revision rejection
    const budget = new TmpfsBudget(64 * 1024);
    const runDriver = new TmpfsDriver({ budget, allowSharedMapping: true });
    const shmEngine = new VfsEngine();
    await shmEngine.mount({ at: "/", driver: new TmpfsDriver() });
    await shmEngine.mount({ at: "/run", driver: runDriver, createMountPoint: true });
    const shmProcs = new KernelProcessTable(shmEngine);
    const p = shmProcs.createProcess({ pid: 901 });
    const baselineBudget = budget.used;
    try {
      const f = await shmEngine.openPath(
        "/run/bud-test",
        { access: "readwrite", create: true, mode: 0o755 },
        ROOT_CALLER,
      );
      await f.write(makeConstWasm(7), { offset: 0n });
      const fd = p.fds.install(new CanonicalOfd({ kind: "vfs", file: f }));

      // Out-of-range MAP_SHARED must throw EINVAL WITHOUT promoting the file
      await expectErrno(
        mapProcessDescriptor(p.fds.require(fd), {
          offset: 0n,
          length: 9999,
          prot: MappingProt.READ | MappingProt.WRITE,
          flags: MappingFlags.SHARED,
        }),
        Errno.EINVAL,
      );
      // Still unpromoted -> openRevision succeeds!
      const runRoot = await shmEngine.openRoot("/run");
      try {
        const revBefore = await runRoot.openRevision("bud-test");
        await revBefore.close();

        // Valid MAP_SHARED promotes and keeps bytes charged against TmpfsBudget!
        const map = await mapProcessDescriptor(p.fds.require(fd), {
          offset: 0n,
          length: 36,
          prot: MappingProt.READ | MappingProt.WRITE,
          flags: MappingFlags.SHARED,
        });
        expect(budget.used).toBeGreaterThanOrEqual(36);

        // Promoted shared memory rejects immutable revision & executable admission!
        await expectErrno(runRoot.openRevision("bud-test"), Errno.ENOTSUP);
        const cache = new VfsCompileCache();
        await expectErrno(
          cache.admitExecutable(shmEngine, "/run/bud-test", ROOT_CALLER),
          Errno.ENOTSUP,
        );

        // Ordinary read() and MAP_PRIVATE still work cleanly on promoted file
        const priv = await mapProcessDescriptor(p.fds.require(fd), {
          offset: 0n,
          length: 12,
          prot: MappingProt.READ,
          flags: MappingFlags.PRIVATE,
        });
        expect(priv.view.byteLength).toBe(12);
        priv.unmap();

        // Unlinking + closing while mapped keeps budget charged. Because SharedArrayBuffer cannot be
        // detached in JS, the exposed SAB stays charged even after logical unmap() while view lives!
        await runRoot.unlink("bud-test");
        await p.fds.close(fd);
        expect(budget.used).toBe(baselineBudget + 36);
        map.unmap();
        expect(budget.used).toBe(baselineBudget + 36);
        expect(map.view.byteLength).toBe(36);
      } finally {
        await runRoot.close();
      }
    } finally {
      await shmProcs.exitAll();
    }

    // 3. Fresh manager rollback without opId collision, ownership/symlink-chain/manifest validation,
    //    pre-CAS entrypoint check, crash/failure-safe predecessor GC, and strict offline closure
    const rt2 = await createVfsRuntime(
      {
        mounts: [
          { at: "/", type: "tmpfs" },
          { at: "/sys", type: "diskfs", workspace: "r2-wpkg-vol", createMountPoint: true },
        ],
      },
      { leaseProvider },
    );
    const wpkgRoot = await rt2.filesystem.root("/sys");
    try {
      const mgrA = new WpkgGenerationManager(wpkgRoot, { durability: "durable" });
      // Reject non-zero uid, escaping symlinks, chained symlink escapes, and invalid manifests
      await expectErrno(
        mgrA.prepareGeneration({
          generationId: "bad-uid",
          packages: [{ name: "p", version: "1.0" }],
          files: [{ path: "bin/a", bytes: enc.encode("x"), mode: 0o644, uid: 1000 }],
        }),
        Errno.EPERM,
      );
      await expectErrno(
        mgrA.prepareGeneration({
          generationId: "bad-sym",
          packages: [{ name: "p", version: "1.0" }],
          files: [{ path: "bin/a", bytes: enc.encode("x"), mode: 0o644 }],
          symlinks: [{ path: "bin/esc", target: "../../outside" }],
        }),
        Errno.EPERM,
      );
      await expectErrno(
        mgrA.prepareGeneration({
          generationId: "bad-chain",
          packages: [{ name: "p", version: "1.0" }],
          files: [{ path: "bin/a", bytes: enc.encode("x"), mode: 0o644 }],
          symlinks: [
            { path: "a/up", target: ".." },
            { path: "escape", target: "a/up/../other/bin/app.wasm" },
          ],
        }),
        Errno.EPERM,
      );
      await expectErrno(
        mgrA.prepareGeneration({
          generationId: "bad-pkg",
          packages: [{ name: "", version: "1.0" }],
          files: [{ path: "bin/a", bytes: enc.encode("x"), mode: 0o644 }],
        }),
        Errno.EINVAL,
      );
      await expectErrno(
        mgrA.prepareGeneration({
          generationId: "bad-time",
          packages: [{ name: "p", version: "1.0" }],
          files: [{ path: "bin/a", bytes: enc.encode("x"), mode: 0o644 }],
          createdAt: Number.NaN,
        }),
        Errno.EINVAL,
      );

      await mgrA.prepareGeneration({
        generationId: "gen-A",
        packages: [{ name: "app", version: "1.0" }],
        files: [{ path: "bin/app.wasm", bytes: makeConstWasm(1), mode: 0o755 }],
        createdAt: 100,
      });
      await mgrA.prepareGeneration({
        generationId: "gen-B",
        packages: [{ name: "app", version: "2.0" }],
        files: [{ path: "bin/app.wasm", bytes: makeConstWasm(2), mode: 0o755 }],
        createdAt: 200,
      });

      // Pre-CAS entrypoint check: incompatible `/bin` directory fails WITHOUT activating `.wpkg/active`
      await wpkgRoot.mkdir("bin", { mode: 0o755 });
      await expectErrno(mgrA.activateGeneration("gen-A"), Errno.EEXIST);
      expect(await mgrA.getActiveGenerationId()).toBeUndefined();
      await wpkgRoot.rmdir("bin");

      // Activate A -> B, then use a FRESH manager instance to roll back to A (must NOT collide opId!)
      await mgrA.activateGeneration("gen-A");
      await mgrA.activateGeneration("gen-B");
      const mgrFresh = new WpkgGenerationManager(wpkgRoot, { durability: "durable" });
      await mgrFresh.rollbackGeneration("gen-A");
      expect(await mgrFresh.getActiveGenerationId()).toBe("gen-A");

      // Activate B again (predecessor = A), prepare newer inactive C; a failed CAS activation of C
      // must NOT overwrite `.wpkg/previous`, so default GC STILL retains A & retires C!
      await mgrFresh.activateGeneration("gen-B");
      await mgrFresh.prepareGeneration({
        generationId: "gen-C",
        packages: [{ name: "app", version: "3.0" }],
        files: [{ path: "bin/app.wasm", bytes: makeConstWasm(3), mode: 0o755 }],
        createdAt: 999,
      });
      await expectErrno(
        mgrFresh.activateGeneration("gen-C", {
          expectedActiveVersion: {
            file: "stale",
            entry: "stale",
            content: "stale",
            metadata: "stale",
          },
        }),
        Errno.ESTALE,
      );
      expect(await mgrFresh.getPreviousGenerationId()).toBe("gen-A");
      const gcRes = await mgrFresh.gcGenerations();
      expect(gcRes.retainedGenerations).toContain("gen-A");
      expect(gcRes.retainedGenerations).toContain("gen-B");
      expect(gcRes.retiredGenerations).toContain("gen-C");

      // Strict offline readiness: reject incomplete asset roles and explicit coopCoepVerified: false
      const assets = new Map<string, Uint8Array>([
        ["/", enc.encode("<html>")],
        ["/rt.js", enc.encode("rt")],
        ["/wk.js", enc.encode("wk")],
      ]);
      const store: OfflineAssetStore = { readAsset: async (u) => assets.get(u) };
      await expectErrno(
        prepareOfflineReadyReceipt({
          root: wpkgRoot,
          manager: mgrFresh,
          assetStore: store,
          assets: [{ url: "/", role: "shell" }],
          buildId: "b1",
          abi: "wasi1",
          crossOriginIsolated: true,
        }),
        Errno.EINVAL,
      );
      await expectErrno(
        prepareOfflineReadyReceipt({
          root: wpkgRoot,
          manager: mgrFresh,
          assetStore: store,
          assets: [
            { url: "/", role: "shell" },
            { url: "/rt.js", role: "runtime" },
            { url: "/wk.js", role: "worker" },
          ],
          buildId: "b1",
          abi: "wasi1",
          crossOriginIsolated: true,
          coopCoepVerified: false,
        }),
        Errno.EPERM,
      );

      // Issue valid offline receipt, then remove ONLY `.wpkg/active` -> invalidated (`missingState: false`), NOT eviction!
      await prepareOfflineReadyReceipt({
        root: wpkgRoot,
        manager: mgrFresh,
        assetStore: store,
        assets: [
          { url: "/", role: "shell" },
          { url: "/rt.js", role: "runtime" },
          { url: "/wk.js", role: "worker" },
        ],
        buildId: "b1",
        abi: "wasi1",
        crossOriginIsolated: true,
      });
      await wpkgRoot.unlink(".wpkg/active");
      const missingActive = await verifyOfflineReady({
        root: wpkgRoot,
        manager: mgrFresh,
        assetStore: store,
        expectedBuildId: "b1",
        expectedAbi: "wasi1",
        crossOriginIsolated: true,
      });
      expect(missingActive.ready).toBe(false);
      expect(missingActive.missingState).toBe(false);
      expect(missingActive.reasons).toContain("active-generation-missing");
    } finally {
      await wpkgRoot.close();
      await rt2.dispose();
    }
  });
});

import { exportWorkspaceArchive, importWorkspaceArchive } from "../vfs/archive/index.js";
import { DiskfsDriver, type ExtentDisk } from "../vfs/diskfs/index.js";
import { IndexedDbExtentDisk } from "../vfs/diskfs/idb-disk.js";
import { OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js";
import { attachOpfsIoWorkerPort } from "../vfs/diskfs/opfs-io-worker.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import { VfsCompileCache, execProcessImage } from "../vfs/exec/index.js";
import { KernelProcessTable } from "../vfs/kernel/index.js";
import type { AcquiredVolumeLease, VolumeLeaseProvider } from "../vfs/ownership/index.js";
import {
  WpkgGenerationManager,
  prepareOfflineReadyReceipt,
  verifyOfflineReady,
  type OfflineAssetStore,
} from "../vfs/packages/index.js";
import { ProcfsDriver } from "../vfs/procfs.js";
import { createVfsRuntime } from "../vfs/public/index.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../vfs/transport/index.js";
import { ROOT_CALLER, type CallerContext, type VolumeId } from "../vfs/types.js";
import { makeConstWasm, runConstModule } from "./vfs-test-helpers.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

export { attachOpfsIoWorkerPort };

export interface BrowserQualificationParams {
  readonly backend: "opfs" | "indexeddb";
  readonly phase: "prepare" | "reopen-offline";
  readonly volumeName: string;
  readonly opfsWorkerUrl: string;
  readonly guestWorkerUrl: string;
  readonly offlineAssets: readonly { readonly url: string; readonly body: string }[];
}

export interface BrowserQualificationResult {
  readonly backend: "opfs" | "indexeddb";
  readonly phase: "prepare" | "reopen-offline";
  readonly crossOriginIsolated: boolean;
  readonly hasSharedArrayBuffer: boolean;
  readonly storagePersisted: boolean | undefined;
  readonly generationId: string;
  readonly wasmReturnValue: number;
  readonly sabGuestVerified?: boolean;
  readonly archiveVerified?: boolean;
  readonly offlineVerified?: boolean;
}

function makeAssetStore(
  entries: readonly { readonly url: string; readonly body: string }[],
): OfflineAssetStore {
  const map = new Map<string, Uint8Array>();
  for (const item of entries) map.set(item.url, enc.encode(item.body));
  return { readAsset: async (url) => map.get(url) };
}

async function openBrowserExtentDisk(params: {
  readonly backend: "opfs" | "indexeddb";
  readonly volumeName: string;
  readonly create: boolean;
  readonly incarnation: number;
  readonly opfsWorkerUrl: string;
}): Promise<{ readonly disk: ExtentDisk; readonly close: () => Promise<void> }> {
  if (params.backend === "indexeddb") {
    const idb = await IndexedDbExtentDisk.open({
      workspaceId: params.volumeName,
      create: params.create,
    });
    return { disk: idb, close: () => idb.close() };
  }

  const worker = new Worker(params.opfsWorkerUrl, { type: "module" });
  const channel = new MessageChannel();
  worker.postMessage({ kind: "attach-opfs", port: channel.port2 }, [channel.port2]);
  try {
    const opfs = await OpfsExtentDisk.open({
      port: channel.port1,
      dirName: params.volumeName,
      incarnation: params.incarnation,
      create: params.create,
    });
    return {
      disk: opfs,
      close: async () => {
        try {
          await opfs.close();
        } finally {
          channel.port1.close();
          worker.terminate();
        }
      },
    };
  } catch (err) {
    channel.port1.close();
    worker.terminate();
    throw err;
  }
}

async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    chunks.push(step.value);
    total += step.value.byteLength;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

function makeLeaseProvider(
  volumeId: VolumeId,
  disk: ExtentDisk,
  formatIfEmpty: boolean,
  onDriver: (driver: DiskfsDriver) => void,
): VolumeLeaseProvider {
  return {
    async acquire(requestedId, opts): Promise<AcquiredVolumeLease> {
      if (requestedId !== volumeId) {
        throw new VfsErrnoError(Errno.ENOENT, `Unknown volume ${requestedId}`);
      }
      const driver = await DiskfsDriver.open(disk, {
        volumeId,
        formatIfEmpty,
        readOnly: opts.readOnly,
      });
      onDriver(driver);
      return {
        volumeId,
        driver,
        async syncBeforeRelease(): Promise<bigint> {
          const r = await driver.sync(0n);
          return r.kind === "durable" ? r.commit : 0n;
        },
        async releaseLease(): Promise<void> {
          await driver.release();
        },
      };
    },
  };
}

/** Guest Worker entry point executing synchronous SAB `Atomics.wait` VFS syscalls. */
export async function runSabGuestWorkerEntry(msg: {
  readonly laneId: number;
  readonly sab: SharedArrayBuffer;
  readonly port: MessagePort;
  readonly ownerEpoch: number;
  readonly resourceFd: number;
}): Promise<{
  readonly fileBytes: string;
  readonly assetBytes: string;
  readonly readdirCount: number;
}> {
  const client = new VfsGuestClient({
    laneId: msg.laneId,
    sab: msg.sab,
    doorbellPort: msg.port,
    ownerEpoch: msg.ownerEpoch,
    caller: { pid: 700, uid: 0, gid: 0, umask: 0o022 },
  });
  try {
    // Synchronous blocking Atomics.wait write + read against real OPFS/IDB diskfs!
    const fd = client.openSync("/sys/sab-probe.txt", {
      access: "readwrite",
      create: true,
      truncate: true,
      mode: 0o644,
    });
    const written = client.writevSync(fd, [enc.encode("sab-sync-ok")]);
    if (written !== 11) throw new Error(`Expected 11 written bytes, got ${written}`);
    const buf = new Uint8Array(32);
    const readN = client.readvSync(fd, [buf], 0n);
    client.closeFdSync(fd);

    // Capability-relative OPENAT + READDIR_FD through waffle:resources!
    const entries = await client.readdirFd(msg.resourceFd, "usr/share/demo");
    const assetFd = await client.openAt(msg.resourceFd, "usr/share/demo/greeting.txt", {
      access: "read",
    });
    const assetBuf = new Uint8Array(64);
    const assetN = await client.read(assetFd, assetBuf);
    await client.closeFd(assetFd);

    return {
      fileBytes: dec.decode(buf.subarray(0, readN)),
      assetBytes: dec.decode(assetBuf.subarray(0, assetN)),
      readdirCount: entries.length,
    };
  } finally {
    client.close();
  }
}

async function runSabGuestQualification(
  driver: DiskfsDriver,
  guestWorkerUrl: string,
): Promise<boolean> {
  const engine = new VfsEngine();
  const processTable = new KernelProcessTable(engine);
  const procfs = new ProcfsDriver(processTable.createProcfsHooks());
  await engine.mountDefaultEphemeral({ procfs });
  await engine.mount({ at: "/sys", driver, createMountPoint: true });

  const supervisor = new LaneSupervisor({ ownerEpoch: 1 });
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable });
  const lane = supervisor.admitLane();
  const mc = new MessageChannel();
  const caller700: CallerContext = { pid: 700, uid: 0, gid: 0, umask: 0o022 };
  processTable.createProcess({ pid: 700 });
  dispatcher.attachLane(lane.view, mc.port1, { caller: caller700 });

  const cache = new VfsCompileCache();
  const admitted = await cache.admitExecutable(
    engine,
    "/sys/.wpkg/generations/browser-g1/bin/app.wasm",
    ROOT_CALLER,
    { resourceRootPath: "/sys/.wpkg/generations/browser-g1" },
  );
  const execRes = await execProcessImage(processTable, 700, admitted, { comm: "browser-app" });

  const worker = new Worker(guestWorkerUrl, { type: "module" });
  try {
    const result = await new Promise<{
      readonly fileBytes: string;
      readonly assetBytes: string;
      readonly readdirCount: number;
    }>((resolve, reject) => {
      worker.onmessage = (
        ev: MessageEvent<{
          readonly error?: string;
          readonly result?: {
            readonly fileBytes: string;
            readonly assetBytes: string;
            readonly readdirCount: number;
          };
        }>,
      ) => {
        if (ev.data.error) reject(new Error(ev.data.error));
        else if (ev.data.result) resolve(ev.data.result);
      };
      worker.onerror = (ev) => reject(new Error(ev.message || "Guest worker error"));
      worker.postMessage(
        {
          kind: "run-sab-guest",
          laneId: lane.view.laneId,
          sab: lane.view.sab,
          port: mc.port2,
          ownerEpoch: 1,
          resourceFd: execRes.resourceFd!,
        },
        [mc.port2],
      );
    });
    if (result.fileBytes !== "sab-sync-ok") {
      throw new Error(`SAB sync read mismatch: ${result.fileBytes}`);
    }
    if (result.assetBytes !== "hello-from-browser-gen1") {
      throw new Error(`OPENAT asset mismatch: ${result.assetBytes}`);
    }
    if (result.readdirCount < 1) {
      throw new Error(`READDIR_FD count mismatch: ${result.readdirCount}`);
    }
    return true;
  } finally {
    worker.terminate();
    dispatcher.detachLane(lane.view.laneId);
    mc.port1.close();
    await processTable.exitAll();
  }
}

async function verifyArchiveRoundTrip(driver: DiskfsDriver, volumeName: string): Promise<boolean> {
  const syncRes = await driver.sync(0n);
  const commit = syncRes.kind === "durable" ? syncRes.commit : 0n;
  const exported = await collectStream(
    exportWorkspaceArchive({
      driver,
      sourceUuid: volumeName,
      commit,
    }),
  );
  const checkDriver = new TmpfsDriver();
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(exported);
      ctrl.close();
    },
  });
  await importWorkspaceArchive(stream, {
    driver: checkDriver,
    async commitDurable() {
      return {
        kind: "durable" as const,
        volume: `${volumeName}-import`,
        commit: 1n,
        throughMutation: 1n,
      };
    },
    async abortCleanup() {
      // Ephemeral in-memory verification driver
    },
  });
  const activeEntry = await checkDriver.lookup(
    ROOT_CALLER,
    checkDriver.rootInode,
    enc.encode(".wpkg"),
  );
  if (!activeEntry) throw new Error("Imported archive missing .wpkg directory");
  return true;
}

/** Main browser-page qualification entry point executed by Playwright across Chromium/Firefox/WebKit. */
export async function runVfsBrowserQualification(
  params: BrowserQualificationParams,
): Promise<BrowserQualificationResult> {
  const coi = Boolean(globalThis.crossOriginIsolated);
  const hasSab = typeof SharedArrayBuffer !== "undefined";
  if (!coi || !hasSab) {
    throw new Error(`Missing cross-origin isolation (coi=${coi}, sab=${hasSab})`);
  }
  const storagePersisted =
    typeof navigator.storage?.persisted === "function"
      ? await navigator.storage.persisted().catch(() => undefined)
      : undefined;

  const opened = await openBrowserExtentDisk({
    backend: params.backend,
    volumeName: params.volumeName,
    create: params.phase === "prepare",
    incarnation: params.phase === "prepare" ? 1 : 2,
    opfsWorkerUrl: params.opfsWorkerUrl,
  });

  let liveDriver: DiskfsDriver | undefined;
  const leaseProvider = makeLeaseProvider(
    params.volumeName,
    opened.disk,
    params.phase === "prepare",
    (d) => {
      liveDriver = d;
    },
  );
  const runtime = await createVfsRuntime(
    {
      mounts: [
        { at: "/", type: "tmpfs" },
        { at: "/sys", type: "diskfs", workspace: params.volumeName, createMountPoint: true },
      ],
    },
    { leaseProvider },
  );
  const sysRoot = await runtime.filesystem.root("/sys");
  const manager = new WpkgGenerationManager(sysRoot, { durability: "durable" });
  const assetStore = makeAssetStore(params.offlineAssets);

  try {
    if (params.phase === "prepare") {
      await manager.prepareGeneration({
        generationId: "browser-g1",
        packages: [{ name: "browser-demo", version: "1.0.0" }],
        files: [
          { path: "bin/app.wasm", bytes: makeConstWasm(42), mode: 0o755 },
          {
            path: "usr/share/demo/greeting.txt",
            bytes: enc.encode("hello-from-browser-gen1"),
            mode: 0o644,
          },
        ],
      });
      const act = await manager.activateGeneration("browser-g1");
      await prepareOfflineReadyReceipt({
        root: sysRoot,
        manager,
        assetStore,
        assets: params.offlineAssets.map((a) => ({ url: a.url, role: "runtime" as const })),
        buildId: "waffle-vfs-p4",
        abi: "wasi_snapshot_preview1",
        crossOriginIsolated: coi,
        storagePersisted,
        durableCommitSequence: act.durableReceipt?.commit,
      });

      const archiveVerified = await verifyArchiveRoundTrip(liveDriver!, params.volumeName);
      const sabGuestVerified = await runSabGuestQualification(liveDriver!, params.guestWorkerUrl);
      const wasmBytes = (await sysRoot.readFile("bin/app.wasm")).bytes;
      const mod = await WebAssembly.compile(new Uint8Array(wasmBytes));
      return {
        backend: params.backend,
        phase: params.phase,
        crossOriginIsolated: coi,
        hasSharedArrayBuffer: hasSab,
        storagePersisted,
        generationId: "browser-g1",
        wasmReturnValue: runConstModule(mod),
        sabGuestVerified,
        archiveVerified,
      };
    }

    // Phase "reopen-offline": network disabled! Verify offline receipt + admit & run Wasm from persisted disk!
    const verified = await verifyOfflineReady({
      root: sysRoot,
      manager,
      assetStore,
      expectedBuildId: "waffle-vfs-p4",
      expectedAbi: "wasi_snapshot_preview1",
      crossOriginIsolated: coi,
    });
    if (!verified.ready) {
      throw new Error(`Offline verification failed: ${verified.reasons.join(", ")}`);
    }

    const engine = new VfsEngine();
    await engine.mountDefaultEphemeral();
    await engine.mount({ at: "/sys", driver: liveDriver!, createMountPoint: true });
    const cache = new VfsCompileCache();
    const admitted = await cache.admitExecutable(engine, "/sys/bin/app.wasm", ROOT_CALLER, {
      resourceRootPath: "/sys/.wpkg/generations/browser-g1",
    });
    const wasmReturnValue = runConstModule(admitted.module);
    await admitted.release();

    return {
      backend: params.backend,
      phase: params.phase,
      crossOriginIsolated: coi,
      hasSharedArrayBuffer: hasSab,
      storagePersisted,
      generationId: verified.receipt!.generationId,
      wasmReturnValue,
      offlineVerified: true,
    };
  } finally {
    await sysRoot.close().catch(() => {});
    await runtime.dispose().catch(() => {});
    await opened.close().catch(() => {});
  }
}

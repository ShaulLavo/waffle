import { exportWorkspaceArchive, importWorkspaceArchive } from "../vfs/archive/index.js";
import { DiskfsDriver, type ExtentDisk } from "../vfs/diskfs/index.js";
import { IndexedDbExtentDisk } from "../vfs/diskfs/idb-disk.js";
import { OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js";
import { attachOpfsIoWorkerPort } from "../vfs/diskfs/opfs-io-worker.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import { VfsCompileCache, execProcessImage } from "../vfs/exec/index.js";
import {
  CanonicalOfd,
  KernelProcessTable,
  MappingFlags,
  MappingProt,
  mapProcessDescriptor,
} from "../vfs/kernel/index.js";
import type { AcquiredVolumeLease, VolumeLeaseProvider } from "../vfs/ownership/index.js";
import {
  WpkgGenerationManager,
  prepareOfflineReadyReceipt,
  verifyOfflineReady,
  type OfflineAssetStore,
} from "../vfs/packages/index.js";
import { ProcfsDriver } from "../vfs/procfs.js";
import { getOwnedRootedInternals } from "../vfs/public/handles.js";
import { createVfsRuntime, type VfsRuntime } from "../vfs/public/index.js";
import { TmpfsDriver } from "../vfs/tmpfs.js";
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../vfs/transport/index.js";
import { ROOT_CALLER, type CallerContext, type VolumeId } from "../vfs/types.js";
import { makeConstWasm, runConstModule } from "./vfs-test-helpers.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const CACHE_NAME = "waffle-vfs-qual-v1";
const WORKER_URL = "/vfs-qual-worker.js";

export { attachOpfsIoWorkerPort };

export interface BrowserQualificationParams {
  readonly backend: "opfs" | "indexeddb";
  readonly phase: "prepare" | "reopen-offline";
  readonly volumeName: string;
}

export interface BrowserQualificationResult {
  readonly backend: "opfs" | "indexeddb";
  readonly phase: "prepare" | "reopen-offline";
  readonly crossOriginIsolated: boolean;
  readonly hasSharedArrayBuffer: boolean;
  readonly serviceWorkerControlled: boolean;
  readonly storagePersisted: boolean | undefined;
  readonly generationId: string;
  readonly wasmReturnValue: number;
  readonly sabGuestVerified?: boolean;
  readonly waylandRunShmVerified?: boolean;
  readonly archiveVerified?: boolean;
  readonly offlineVerified?: boolean;
}

function makeCacheStorageAssetStore(): OfflineAssetStore {
  return {
    async readAsset(url: string): Promise<Uint8Array | undefined> {
      const cache = await caches.open(CACHE_NAME);
      const match = await cache.match(url);
      if (!match) return undefined;
      return new Uint8Array(await match.arrayBuffer());
    },
  };
}

function waitForServiceWorkerController(reg: ServiceWorkerRegistration): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timed out waiting for SW controller")),
      10_000,
    );
    const onChange = () => {
      clearTimeout(timer);
      navigator.serviceWorker.removeEventListener("controllerchange", onChange);
      resolve();
    };
    navigator.serviceWorker.addEventListener("controllerchange", onChange);
    if (reg.waiting) reg.waiting.postMessage({ kind: "skip-waiting" });
  });
}

async function ensureServiceWorkerReady(): Promise<boolean> {
  if (!("serviceWorker" in navigator)) {
    throw new Error("Service Worker API unavailable");
  }
  const reg = await navigator.serviceWorker.register("/vfs-qual-sw.js", { scope: "/" });
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) {
    await waitForServiceWorkerController(reg);
  }
  const cache = await caches.open(CACHE_NAME);
  for (const url of ["/", "/vfs-qual.js", WORKER_URL]) {
    if (!(await cache.match(url))) {
      throw new Error(`Service Worker cache missing ${url}`);
    }
  }
  return Boolean(navigator.serviceWorker.controller);
}

async function openBrowserExtentDisk(params: {
  readonly backend: "opfs" | "indexeddb";
  readonly volumeName: string;
  readonly create: boolean;
  readonly incarnation: number;
}): Promise<{ readonly disk: ExtentDisk; readonly close: () => Promise<void> }> {
  if (params.backend === "indexeddb") {
    const idb = await IndexedDbExtentDisk.open({
      workspaceId: params.volumeName,
      create: params.create,
    });
    return { disk: idb, close: () => idb.close() };
  }

  const worker = new Worker(WORKER_URL, { type: "module" });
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

/** Guest Worker entry point executing synchronous SAB `Atomics.wait` VFS syscalls + `/run` shm creation. */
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
  readonly runShmFd: number;
}> {
  const client = new VfsGuestClient({
    laneId: msg.laneId,
    sab: msg.sab,
    doorbellPort: msg.port,
    ownerEpoch: msg.ownerEpoch,
    caller: { pid: 700, uid: 0, gid: 0, umask: 0o022 },
  });
  try {
    // Synchronous blocking Atomics.wait write + read against real OPFS/IDB diskfs.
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

    // Capability-relative OPENAT + READDIR_FD through waffle:resources.
    const entries = await client.readdirFd(msg.resourceFd, "usr/share/demo");
    const assetFd = await client.openAt(msg.resourceFd, "usr/share/demo/greeting.txt", {
      access: "read",
    });
    const assetBuf = new Uint8Array(64);
    const assetN = await client.read(assetFd, assetBuf);
    await client.closeFd(assetFd);

    // Wayland guest pattern: create file in `/run`, seed payload, unlink while FD remains open.
    const runShmFd = client.openSync("/run/wl-guest-buffer", {
      access: "readwrite",
      create: true,
      truncate: true,
      mode: 0o600,
    });
    client.writevSync(runShmFd, [enc.encode("wl-frame-0000")]);
    await client.unlink("/run/wl-guest-buffer");

    return {
      fileBytes: dec.decode(buf.subarray(0, readN)),
      assetBytes: dec.decode(assetBuf.subarray(0, assetN)),
      readdirCount: entries.length,
      runShmFd,
    };
  } finally {
    client.close();
  }
}

function postToGuestWorker<T>(
  worker: Worker,
  message: unknown,
  transfer: Transferable[] = [],
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent<{ readonly error?: string; readonly result?: T }>) => {
      if (ev.data.error) reject(new Error(ev.data.error));
      else if (ev.data.result !== undefined) resolve(ev.data.result);
    };
    worker.onerror = (ev) => reject(new Error(ev.message || "Guest worker error"));
    worker.postMessage(message, transfer);
  });
}

async function verifyGuestWaylandRunShm(
  engine: VfsEngine,
  processTable: KernelProcessTable,
  guestWorker: Worker,
  guestPid: number,
  runShmFd: number,
): Promise<boolean> {
  const compositor = processTable.createProcess({ pid: 701 });
  const listener = processTable.sockets.createSocket("stream");
  await listener.bind(engine, ROOT_CALLER, "/run/wayland-0");
  listener.listen(4);
  const clientSock = processTable.sockets.createSocket("stream");
  const acceptPromise = listener.accept();
  await clientSock.connect(engine, ROOT_CALLER, "/run/wayland-0");
  const accepted = await acceptPromise;
  let guestMap: Awaited<ReturnType<typeof mapProcessDescriptor>> | undefined;
  let compMap: Awaited<ReturnType<typeof mapProcessDescriptor>> | undefined;
  try {
    const guestTable = processTable.requireProcess(guestPid).fds;
    const guestEntry = guestTable.require(runShmFd);
    guestMap = await mapProcessDescriptor(guestEntry, {
      offset: 0n,
      length: 13,
      prot: MappingProt.READ | MappingProt.WRITE,
      flags: MappingFlags.SHARED,
    });
    const ancillary = guestTable.exportAncillary([runShmFd]);
    await clientSock.sendMsg(enc.encode("commit"), ancillary);
    const recv = await accepted.socket.recvMsg(16);
    if (dec.decode(recv.data) !== "commit" || recv.ancillary.length !== 1) {
      throw new Error("Wayland SCM_RIGHTS transfer failed");
    }
    const [compFd] = await compositor.fds.importAncillary(recv.ancillary);
    if (compFd === undefined) throw new Error("Failed to import Wayland SCM_RIGHTS FD");
    const compEntry = compositor.fds.require(compFd);
    compMap = await mapProcessDescriptor(compEntry, {
      offset: 0n,
      length: 13,
      prot: MappingProt.READ | MappingProt.WRITE,
      flags: MappingFlags.SHARED,
    });
    // Have the GUEST WORKER itself write directly into the promoted SharedArrayBuffer mapping!
    await postToGuestWorker<boolean>(guestWorker, {
      kind: "write-wl-shm",
      sab: guestMap.view.buffer,
      byteOffset: guestMap.view.byteOffset,
      text: "wl-frame-9999",
    });
    const observed = dec.decode(compMap.view.slice());
    if (observed !== "wl-frame-9999") {
      throw new Error(`Wayland shared-map coherence mismatch: ${observed}`);
    }
    const compRes = compEntry.ofd.resource;
    if (compRes.kind !== "vfs") throw new Error("Expected VFS resource on transferred FD");
    const readBack = new Uint8Array(13);
    await compRes.file.read(readBack, { offset: 0n });
    if (dec.decode(readBack) !== "wl-frame-9999") {
      throw new Error(`Wayland read() coherence mismatch: ${dec.decode(readBack)}`);
    }
    return true;
  } finally {
    compMap?.unmap();
    guestMap?.unmap();
    await clientSock.close();
    await accepted.socket.close();
    await listener.close();
  }
}

async function runSabGuestQualification(
  driver: DiskfsDriver,
): Promise<{ readonly sabGuestVerified: boolean; readonly waylandRunShmVerified: boolean }> {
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

  const worker = new Worker(WORKER_URL, { type: "module" });
  try {
    const result = await postToGuestWorker<{
      readonly fileBytes: string;
      readonly assetBytes: string;
      readonly readdirCount: number;
      readonly runShmFd: number;
    }>(
      worker,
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
    if (result.fileBytes !== "sab-sync-ok") {
      throw new Error(`SAB sync read mismatch: ${result.fileBytes}`);
    }
    if (result.assetBytes !== "hello-from-browser-gen1") {
      throw new Error(`OPENAT asset mismatch: ${result.assetBytes}`);
    }
    if (result.readdirCount < 1) {
      throw new Error(`READDIR_FD count mismatch: ${result.readdirCount}`);
    }
    const waylandRunShmVerified = await verifyGuestWaylandRunShm(
      engine,
      processTable,
      worker,
      700,
      result.runShmFd,
    );
    return { sabGuestVerified: true, waylandRunShmVerified };
  } finally {
    // Single awaited shutdown path: fences/wakes all lanes, closes all FDs/processes, awaits in-flight ops.
    try {
      await dispatcher.close();
    } finally {
      worker.terminate();
    }
  }
}

async function verifyPublicRuntimeRunPromotion(runtime: VfsRuntime): Promise<void> {
  const runRoot = await runtime.filesystem.root("/run");
  const internals = getOwnedRootedInternals(runRoot);
  const procs = new KernelProcessTable(internals.engine);
  const p = procs.createProcess({ pid: 880 });
  let map: Awaited<ReturnType<typeof mapProcessDescriptor>> | undefined;
  let file: Awaited<ReturnType<VfsEngine["openPath"]>> | undefined;
  let fileInstalled = false;
  try {
    file = await internals.engine.openPath(
      "/run/public-rt-shm",
      { access: "readwrite", create: true, truncate: true, mode: 0o600 },
      ROOT_CALLER,
    );
    await file.write(enc.encode("rt-run-ok"), { offset: 0n });
    await runRoot.unlink("public-rt-shm");
    const fd = p.fds.install(new CanonicalOfd({ kind: "vfs", file }));
    fileInstalled = true;
    // Fails with ENOTSUP if createVfsRuntime failed to enable allowSharedMapping on `/run`!
    map = await mapProcessDescriptor(p.fds.require(fd), {
      offset: 0n,
      length: 9,
      prot: MappingProt.READ | MappingProt.WRITE,
      flags: MappingFlags.SHARED,
    });
    map.view.set(enc.encode("RT-RUN-OK"), 0);
    const buf = new Uint8Array(9);
    await file.read(buf, { offset: 0n });
    if (dec.decode(buf) !== "RT-RUN-OK") {
      throw new Error(`Public runtime /run promotion coherence mismatch: ${dec.decode(buf)}`);
    }
  } finally {
    map?.unmap();
    if (file && !fileInstalled) await file.close().catch(() => {});
    await procs.exitAll();
    await runRoot.close();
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

  const serviceWorkerControlled =
    params.phase === "prepare"
      ? await ensureServiceWorkerReady()
      : Boolean(navigator.serviceWorker?.controller);
  if (!serviceWorkerControlled) {
    throw new Error(`Expected Service Worker controller in phase ${params.phase}`);
  }

  const opened = await openBrowserExtentDisk({
    backend: params.backend,
    volumeName: params.volumeName,
    create: params.phase === "prepare",
    incarnation: params.phase === "prepare" ? 1 : 2,
  });

  let runtime: VfsRuntime | undefined;
  let sysRoot: Awaited<ReturnType<VfsRuntime["filesystem"]["root"]>> | undefined;
  try {
    let liveDriver: DiskfsDriver | undefined;
    const leaseProvider = makeLeaseProvider(
      params.volumeName,
      opened.disk,
      params.phase === "prepare",
      (d) => {
        liveDriver = d;
      },
    );
    runtime = await createVfsRuntime(
      {
        mounts: [
          { at: "/", type: "tmpfs" },
          { at: "/run", type: "tmpfs", createMountPoint: true },
          { at: "/sys", type: "diskfs", workspace: params.volumeName, createMountPoint: true },
        ],
      },
      { leaseProvider },
    );
    await verifyPublicRuntimeRunPromotion(runtime);
    sysRoot = await runtime.filesystem.root("/sys");
    const manager = new WpkgGenerationManager(sysRoot, { durability: "durable" });
    const assetStore = makeCacheStorageAssetStore();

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
        assets: [
          { url: "/", role: "shell" },
          { url: "/vfs-qual.js", role: "runtime" },
          { url: WORKER_URL, role: "worker" },
        ],
        buildId: "waffle-vfs-p4",
        abi: "wasi_snapshot_preview1",
        crossOriginIsolated: coi,
        coopCoepVerified: coi,
        storagePersisted,
        durableCommitSequence: act.durableReceipt?.commit,
      });

      const archiveVerified = await verifyArchiveRoundTrip(liveDriver!, params.volumeName);
      const guestRes = await runSabGuestQualification(liveDriver!);
      const wasmBytes = (await sysRoot.readFile("bin/app.wasm")).bytes;
      const mod = await WebAssembly.compile(new Uint8Array(wasmBytes));
      return {
        backend: params.backend,
        phase: params.phase,
        crossOriginIsolated: coi,
        hasSharedArrayBuffer: hasSab,
        serviceWorkerControlled,
        storagePersisted,
        generationId: "browser-g1",
        wasmReturnValue: runConstModule(mod),
        sabGuestVerified: guestRes.sabGuestVerified,
        waylandRunShmVerified: guestRes.waylandRunShmVerified,
        archiveVerified,
      };
    }

    // Phase "reopen-offline": freshly navigated offline page booted from Service Worker Cache API!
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
      serviceWorkerControlled,
      storagePersisted,
      generationId: verified.receipt!.generationId,
      wasmReturnValue,
      offlineVerified: true,
    };
  } finally {
    if (sysRoot) await sysRoot.close().catch(() => {});
    if (runtime) await runtime.dispose().catch(() => {});
    await opened.close().catch(() => {});
  }
}

import { encodeBytePath } from "../bytes.js";
import { DevfsDriver } from "../devfs.js";
import { Errno, VfsErrnoError } from "../errno.js";
import { VfsEngine } from "../engine.js";
import { RuntimeViewClient, RuntimeViewHost } from "../ownership/runtime-view.js";
import {
  VolumeCoordinator,
  parseUuidBytes,
  type PersistentVolumeSpec,
  type VolumeLeaseProvider,
} from "../ownership/volume-coordinator.js";
import { ProcfsDriver } from "../procfs.js";
import { TmpfsBudget, TmpfsDriver } from "../tmpfs.js";
import { LaneSupervisor } from "../transport/supervisor.js";
import {
  DEFAULT_TMPFS_MAX_BYTES,
  ROOT_CALLER,
  type BytePath,
  type FilesystemDriver,
  type MountInfo,
  type RootOptions,
  type SyncResult,
  type VolumeId,
} from "../types.js";
import { PublicRootedHandle, getOwnedRootedInternals } from "./handles.js";
import type {
  Filesystem,
  FilesystemRuntimeOptions,
  MountManager,
  MountSpec,
  OperationId,
  OperationReceipt,
  ReconcileResult,
  RootedFilesystem,
  RuntimeView,
  RuntimeViewGrants,
  VfsRuntime,
  WorkspaceId,
} from "./types.js";

/**
 * Page-wide single-runtime guard (Spec §12): reserved synchronously BEFORE the first `await`
 * in `createVfsRuntime()`, released on init failure or `dispose()`.
 */
let activeRuntimeGuard = false;

export function isVfsRuntimeActive(): boolean {
  return activeRuntimeGuard;
}

export interface VfsRuntimeBootstrapDeps {
  readonly leaseProvider?: VolumeLeaseProvider;
  readonly resolveWorkspaceUuid?: (workspace: WorkspaceId) => Uint8Array;
}

const DEFAULT_BOOT_MOUNTS: readonly MountSpec[] = [
  { at: "/", type: "tmpfs", rootMode: 0o755 },
  { at: "/tmp", type: "tmpfs", rootMode: 0o1777, createMountPoint: true },
  { at: "/run", type: "tmpfs", rootMode: 0o755, createMountPoint: true },
  { at: "/proc", type: "procfs", createMountPoint: true },
  { at: "/dev", type: "devfs", createMountPoint: true },
];

export async function createVfsRuntime(
  options: FilesystemRuntimeOptions = {},
  deps: VfsRuntimeBootstrapDeps = {},
): Promise<VfsRuntime> {
  // Synchronously reserve the single-runtime guard BEFORE the first `await`!
  if (activeRuntimeGuard) {
    throw new VfsErrnoError(
      Errno.EBUSY,
      "A Waffle runtime is already active on this page; dispose it before creating another",
    );
  }
  activeRuntimeGuard = true;

  const ownerId = Symbol("waffle-vfs-runtime");
  const aggregateTmpfsBytes = options.filesystemBudget?.tmpfsBytes ?? DEFAULT_TMPFS_MAX_BYTES;
  const engine = new VfsEngine({ tmpfsBudget: new TmpfsBudget(aggregateTmpfsBytes) });
  const supervisor = new LaneSupervisor();
  const viewHost = new RuntimeViewHost(engine, supervisor);
  const receiptsByVolume = new Map<VolumeId, Map<OperationId, OperationReceipt>>();
  const driversByMountId = new Map<string, FilesystemDriver>();
  const driversByVolumeId = new Map<VolumeId, FilesystemDriver>();
  const openRoots = new Set<RootedFilesystem>();

  const coordinator = deps.leaseProvider
    ? new VolumeCoordinator(engine, deps.leaseProvider)
    : undefined;

  const installedMountIds: string[] = [];
  let disposed = false;

  const getReceiptMap = (vol: VolumeId): Map<OperationId, OperationReceipt> => {
    let map = receiptsByVolume.get(vol);
    if (!map) {
      map = new Map();
      receiptsByVolume.set(vol, map);
    }
    return map;
  };

  const resolveUuid = (workspace: WorkspaceId): Uint8Array => {
    if (deps.resolveWorkspaceUuid) return deps.resolveWorkspaceUuid(workspace);
    const hex = workspace.replace(/-/g, "");
    if (hex.length === 32 && /^[0-9a-fA-F]{32}$/.test(hex)) {
      return parseUuidBytes(workspace);
    }
    const out = new Uint8Array(16);
    const enc = encodeBytePath(workspace);
    for (let i = 0; i < enc.byteLength; i++) {
      out[i & 15] = (out[i & 15]! + enc[i]!) & 0xff;
    }
    return out;
  };

  const installNonDiskMount = async (spec: MountSpec): Promise<MountInfo> => {
    if (spec.type === "diskfs") {
      throw new VfsErrnoError(Errno.EINVAL, "Internal error: diskfs handled by VolumeCoordinator");
    }
    let driver: FilesystemDriver;
    if (spec.type === "tmpfs") {
      const budget =
        spec.maxBytes !== undefined
          ? new TmpfsBudget(Math.min(spec.maxBytes, aggregateTmpfsBytes))
          : engine.tmpfsBudget;
      driver = new TmpfsDriver({ budget, rootMode: spec.rootMode ?? 0o755 });
    } else if (spec.type === "procfs") {
      driver = new ProcfsDriver({
        listPids: () => [],
        getProcess: () => undefined,
      });
    } else {
      driver = new DevfsDriver();
    }
    const info = await engine.mount({
      at: spec.at,
      driver,
      ...(spec.createMountPoint !== undefined ? { createMountPoint: spec.createMountPoint } : {}),
    });
    driversByMountId.set(info.id, driver);
    if (info.volume) driversByVolumeId.set(info.volume, driver);
    installedMountIds.push(info.id);
    return info;
  };

  try {
    const specs = options.mounts ? orderRootFirst(options.mounts) : DEFAULT_BOOT_MOUNTS;
    if (specs.length === 0 || normalizeMountTarget(specs[0]!.at) !== "/") {
      throw new VfsErrnoError(Errno.EINVAL, "Runtime mounts must include root '/'");
    }

    const diskSpecs = specs.filter(
      (s): s is Extract<MountSpec, { readonly type: "diskfs" }> => s.type === "diskfs",
    );
    const tryOnly = options.workspaceOwnership?.onBusy !== "wait";

    const registerMountDriver = (info: MountInfo): void => {
      const drv = engine.getDriverForMount(info.id);
      if (!drv) return;
      driversByMountId.set(info.id, drv);
      if (info.volume) driversByVolumeId.set(info.volume, drv);
    };

    const installInitialMounts = async (): Promise<void> => {
      if (diskSpecs.length === 0) {
        for (const spec of specs) await installNonDiskMount(spec);
        return;
      }
      if (!coordinator) {
        throw new VfsErrnoError(
          Errno.ENOTSUP,
          "diskfs mount requested without a configured workspace leaseProvider",
        );
      }
      const persistentSpecs: PersistentVolumeSpec[] = diskSpecs.map((s) => ({
        volumeId: s.workspace,
        uuidBytes: resolveUuid(s.workspace),
        mountAt: s.at,
        ...(s.readOnly !== undefined ? { readOnly: s.readOnly } : {}),
        ...(s.noexec !== undefined ? { noexec: s.noexec } : {}),
        ...(s.nodev !== undefined ? { nodev: s.nodev } : {}),
        ...(s.createMountPoint !== undefined ? { createMountPoint: s.createMountPoint } : {}),
      }));
      const rootSpec = specs[0]!;
      if (rootSpec.type !== "diskfs") {
        await installNonDiskMount(rootSpec);
      }
      const mountedDisk = await coordinator.mountInitialVolumes(persistentSpecs, { tryOnly });
      for (const info of mountedDisk) registerMountDriver(info);
      for (const spec of specs) {
        if (spec.type === "diskfs" || spec === rootSpec) continue;
        await installNonDiskMount(spec);
      }
    };

    await installInitialMounts();
  } catch (err) {
    // Unwind mounts and leases in reverse order and release the single-runtime guard!
    for (let i = installedMountIds.length - 1; i >= 0; i--) {
      try {
        await engine.unmount(installedMountIds[i]!, { detach: true });
      } catch {
        // Best-effort unwind
      }
    }
    if (coordinator) {
      try {
        await coordinator.drainAndReleaseAll();
      } catch {
        // Best-effort unwind
      }
    }
    supervisor.terminateOwner("Runtime bootstrap failed");
    activeRuntimeGuard = false;
    throw err;
  }

  let viewCounter = 0;

  const filesystem: Filesystem = {
    async root(path: BytePath, rootOpts?: RootOptions): Promise<RootedFilesystem> {
      assertNotDisposed(disposed);
      const inner = await engine.openRoot(path, rootOpts);
      const driver = driversByMountId.get(inner.mountId) ?? engine.getDriverForMount(inner.mountId);
      if (!driver) {
        await inner.close();
        throw new VfsErrnoError(Errno.ENOENT, `Mount driver unavailable for ${inner.mountId}`);
      }
      const handle = new PublicRootedHandle(
        ownerId,
        engine,
        inner,
        driver,
        getReceiptMap(inner.volume),
        path,
      );
      openRoots.add(handle);
      const origClose = handle.close.bind(handle);
      handle.close = async () => {
        openRoots.delete(handle);
        await origClose();
      };
      return handle;
    },
    async sync(): Promise<readonly SyncResult[]> {
      assertNotDisposed(disposed);
      const results: SyncResult[] = [];
      for (const info of engine.listMounts()) {
        if (info.type === "bind") continue;
        const root = await engine.openRoot(info.at);
        try {
          results.push(await root.sync());
        } finally {
          await root.close();
        }
      }
      return results;
    },
    async reconcile(volume: VolumeId, operation: OperationId): Promise<ReconcileResult> {
      assertNotDisposed(disposed);
      const stored = receiptsByVolume.get(volume)?.get(operation);
      if (stored) return { status: "committed", receipt: stored };
      const driver = driversByVolumeId.get(volume);
      if (!driver) return { status: "unknown", reason: "unavailable" };
      const rootInfo = engine.listMounts().find((m) => m.volume === volume);
      if (!rootInfo) return { status: "unknown", reason: "unavailable" };
      const root = await filesystem.root(rootInfo.at);
      try {
        return await root.reconcile(operation);
      } finally {
        await root.close();
      }
    },
  };

  const mounts: MountManager = {
    list(): readonly MountInfo[] {
      return engine.listMounts();
    },
    async mount(spec: MountSpec): Promise<MountInfo> {
      assertNotDisposed(disposed);
      if (spec.type !== "diskfs") return installNonDiskMount(spec);
      if (!coordinator) {
        throw new VfsErrnoError(Errno.ENOTSUP, "diskfs mount requires a workspace leaseProvider");
      }
      const info = await coordinator.mountDynamicVolume({
        volumeId: spec.workspace,
        uuidBytes: resolveUuid(spec.workspace),
        mountAt: spec.at,
        ...(spec.readOnly !== undefined ? { readOnly: spec.readOnly } : {}),
        ...(spec.noexec !== undefined ? { noexec: spec.noexec } : {}),
        ...(spec.nodev !== undefined ? { nodev: spec.nodev } : {}),
        ...(spec.createMountPoint !== undefined ? { createMountPoint: spec.createMountPoint } : {}),
      });
      const drv = engine.getDriverForMount(info.id);
      if (drv) {
        driversByMountId.set(info.id, drv);
        if (info.volume) driversByVolumeId.set(info.volume, drv);
      }
      return info;
    },
    async bind(
      source: RootedFilesystem,
      at: BytePath,
      bindOptions: { readonly readOnly: boolean },
    ): Promise<MountInfo> {
      assertNotDisposed(disposed);
      const internals = getOwnedRootedInternals(source, ownerId);
      const info = await engine.bindMount(internals.inner, at, bindOptions);
      driversByMountId.set(info.id, internals.driver);
      return info;
    },
    async unmount(id: string, unmountOptions?: { readonly detach?: boolean }): Promise<void> {
      assertNotDisposed(disposed);
      await engine.unmount(id, unmountOptions);
      driversByMountId.delete(id);
    },
  };

  return {
    filesystem,
    mounts,
    createViewPort(grants: RuntimeViewGrants): MessagePort {
      assertNotDisposed(disposed);
      let fsGrant: { readonly rootPath: BytePath; readonly writable: boolean } | undefined;
      if (grants.filesystem) {
        const internals = getOwnedRootedInternals(grants.filesystem.root, ownerId);
        fsGrant = { rootPath: internals.getRootPath(), writable: grants.filesystem.writable };
      }
      const channel = new MessageChannel();
      const viewId = `view-${++viewCounter}`;
      const terminals = (grants.terminals ?? []).map((t) => ({ id: t.id }));
      const surfaces = (grants.surfaces ?? []).map((s) => ({ id: s.id }));

      void (async () => {
        if (!fsGrant) {
          channel.port1.postMessage({ kind: "view-init", terminals, surfaces, hasFs: false });
          return;
        }
        try {
          const { clientPort } = await viewHost.openScopedView({
            viewId,
            rootPath: fsGrant.rootPath,
            readOnly: !fsGrant.writable,
            caller: ROOT_CALLER,
            absoluteSymlinks: "reject",
          });
          channel.port1.postMessage(
            { kind: "view-init", terminals, surfaces, hasFs: true, fsPort: clientPort },
            [clientPort],
          );
        } catch (err) {
          channel.port1.postMessage({
            kind: "view-error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      })();
      return channel.port2;
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      try {
        await viewHost.revokeAll();
        for (const handle of Array.from(openRoots)) {
          try {
            await handle.close();
          } catch {
            // Best-effort close of caller-retained roots during runtime disposal
          }
        }
        openRoots.clear();
        supervisor.terminateOwner("Runtime disposed");
        // Unmount non-diskfs child mounts deepest-first BEFORE draining diskfs volumes so child
        // mounts (e.g. /tmp, /proc, /dev mounted atop a diskfs root) never block volume release!
        const nonDiskMounts = engine
          .listMounts()
          .filter((m) => m.type !== "diskfs")
          .toSorted((a, b) => b.at.byteLength - a.at.byteLength);
        for (const info of nonDiskMounts) {
          try {
            await engine.unmount(info.id, { detach: true });
          } catch {
            // Best-effort cleanup during dispose
          }
        }
        if (coordinator) {
          await coordinator.drainAndReleaseAll();
        }
        for (const info of engine.listMounts().toReversed()) {
          try {
            await engine.unmount(info.id, { detach: true });
          } catch {
            // Best-effort cleanup during dispose
          }
        }
      } finally {
        activeRuntimeGuard = false;
      }
    },
  };
}

/** Connect a `MessagePort` issued by `runtime.createViewPort()` into a `RuntimeView`. */
export function connectVfsRuntimeView(port: MessagePort): Promise<RuntimeView> {
  return new Promise<RuntimeView>((resolve, reject) => {
    const onMessage = (ev: MessageEvent): void => {
      const msg = ev.data as
        | {
            readonly kind: "view-init";
            readonly terminals: readonly { readonly id: string }[];
            readonly surfaces: readonly { readonly id: string }[];
            readonly hasFs: boolean;
            readonly fsPort?: MessagePort;
          }
        | { readonly kind: "view-error"; readonly message: string };
      port.onmessage = null;
      if (msg.kind === "view-error") {
        port.close();
        reject(new VfsErrnoError(Errno.EACCES, msg.message));
        return;
      }
      const fsClient = msg.hasFs && msg.fsPort ? new RuntimeViewClient(msg.fsPort) : undefined;
      const fsView = fsClient ? createRemoteViewRootedFilesystem(fsClient) : undefined;
      resolve({
        ...(fsView ? { filesystem: fsView } : {}),
        terminals: msg.terminals,
        surfaces: msg.surfaces,
        disconnect(): void {
          fsClient?.close();
          port.close();
        },
      });
    };
    port.onmessage = onMessage;
  });
}

function createRemoteViewRootedFilesystem(client: RuntimeViewClient): RootedFilesystem {
  const unsupported = (name: string): Promise<never> =>
    Promise.reject(
      new VfsErrnoError(Errno.ENOTSUP, `${name} is not exposed on scoped RuntimeView`),
    );

  return {
    volume: "runtime-view",
    stat: (path, opts) => client.stat(path, opts?.follow ?? true),
    open: () => unsupported("open"),
    openRevision: () => unsupported("openRevision"),
    readFile: (path, opts) => client.readFile(path, opts?.maxBytes),
    mkdir: async (path, opts) => {
      await client.mkdir(path, opts?.mode);
    },
    link: () => unsupported("link"),
    linkFrom: () => unsupported("linkFrom"),
    symlink: () => unsupported("symlink"),
    readlink: () => unsupported("readlink"),
    chmod: () => unsupported("chmod"),
    setTimes: () => unsupported("setTimes"),
    stageFile: () => unsupported("stageFile"),
    stageTree: () => unsupported("stageTree"),
    replaceFile: () => unsupported("replaceFile"),
    replaceContent: () => unsupported("replaceContent"),
    replaceSymlink: () => unsupported("replaceSymlink"),
    publishTree: () => unsupported("publishTree"),
    unpublishTree: () => unsupported("unpublishTree"),
    rename: () => unsupported("rename"),
    unlink: (path) => client.unlink(path),
    rmdir: () => unsupported("rmdir"),
    async *readdir(path, opts) {
      const entries = await client.readdir(path, opts?.pageEntries);
      if (entries.length > 0) yield entries;
    },
    watch() {
      return {
        [Symbol.asyncIterator]() {
          return {
            next: () => unsupported("watch"),
          };
        },
      };
    },
    reconcile: () => unsupported("reconcile"),
    sync: () => unsupported("sync"),
    close: async () => {
      client.close();
    },
  };
}

function orderRootFirst(specs: readonly MountSpec[]): readonly MountSpec[] {
  const rootIdx = specs.findIndex((s) => normalizeMountTarget(s.at) === "/");
  if (rootIdx <= 0) return specs;
  return [specs[rootIdx]!].concat(specs.slice(0, rootIdx), specs.slice(rootIdx + 1));
}

const utf8Decoder = new TextDecoder();

function normalizeMountTarget(path: BytePath): string {
  const str = utf8Decoder.decode(encodeBytePath(path));
  if (str === "" || str === "/") return "/";
  return str.replace(/\/+$/, "") || "/";
}

function assertNotDisposed(disposed: boolean): void {
  if (disposed) {
    throw new VfsErrnoError(Errno.EBADF, "Runtime has been disposed");
  }
}

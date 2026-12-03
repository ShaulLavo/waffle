import { encodeBytePath } from "../bytes.js";
import { DevfsDriver } from "../devfs.js";
import { Sha256Hasher } from "../diskfs/crc32.js";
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
import {
  PublicRootedHandle,
  getOwnedRootedInternals,
  reconcileOperationOnDriver,
} from "./handles.js";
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
 * in `createVfsRuntime()`, released on any sync/async init failure or `dispose()`.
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

  let supervisor: LaneSupervisor | undefined;
  let engine: VfsEngine | undefined;
  let coordinator: VolumeCoordinator | undefined;

  try {
    const ownerId = Symbol("waffle-vfs-runtime");
    const aggregateTmpfsBytes = options.filesystemBudget?.tmpfsBytes ?? DEFAULT_TMPFS_MAX_BYTES;
    engine = new VfsEngine({ tmpfsBudget: new TmpfsBudget(aggregateTmpfsBytes) });
    supervisor = new LaneSupervisor();
    const viewHost = new RuntimeViewHost(engine, supervisor);
    const receiptsByVolume = new Map<VolumeId, Map<OperationId, OperationReceipt>>();
    const driversByMountId = new Map<string, FilesystemDriver>();
    const driversByVolumeId = new Map<VolumeId, FilesystemDriver>();
    const openRoots = new Set<RootedFilesystem>();

    coordinator = deps.leaseProvider
      ? new VolumeCoordinator(engine, deps.leaseProvider)
      : undefined;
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
      // Collision-resistant SHA-256 prefix for non-UUID workspace identifiers.
      const hasher = new Sha256Hasher();
      hasher.update(encodeBytePath(workspace));
      return hasher.digest().subarray(0, 16);
    };

    const registerMountDriver = (info: MountInfo, driver: FilesystemDriver): void => {
      driversByMountId.set(info.id, driver);
      if (info.volume) driversByVolumeId.set(info.volume, driver);
    };

    const unregisterMountDriver = (id: string): void => {
      const removed = driversByMountId.get(id);
      driversByMountId.delete(id);
      const volume = removed?.volumeId;
      if (!volume) return;
      for (const info of engine!.listMounts()) {
        if (info.volume === volume) return;
      }
      driversByVolumeId.delete(volume);
    };

    const installNonDiskMount = async (spec: MountSpec): Promise<MountInfo> => {
      if (spec.type === "diskfs") {
        throw new VfsErrnoError(
          Errno.EINVAL,
          "Internal error: diskfs handled by VolumeCoordinator",
        );
      }
      let driver: FilesystemDriver;
      if (spec.type === "tmpfs") {
        const budget =
          spec.maxBytes !== undefined
            ? new TmpfsBudget(Math.min(spec.maxBytes, aggregateTmpfsBytes))
            : engine!.tmpfsBudget;
        const mountPathText =
          typeof spec.at === "string" ? spec.at : new TextDecoder().decode(spec.at);
        const isRunMount = mountPathText.replace(/\/+$/u, "") === "/run";
        driver = new TmpfsDriver({
          budget,
          rootMode: spec.rootMode ?? 0o755,
          allowSharedMapping: spec.allowSharedMapping ?? isRunMount,
        });
      } else if (spec.type === "procfs") {
        driver = new ProcfsDriver({
          listPids: () => [],
          getProcess: () => undefined,
        });
      } else {
        driver = new DevfsDriver();
      }
      const info = await engine!.mount({
        at: spec.at,
        driver,
        ...(spec.createMountPoint !== undefined ? { createMountPoint: spec.createMountPoint } : {}),
      });
      registerMountDriver(info, driver);
      return info;
    };

    const toPersistentSpec = (
      s: Extract<MountSpec, { readonly type: "diskfs" }>,
    ): PersistentVolumeSpec => ({
      volumeId: s.workspace,
      uuidBytes: resolveUuid(s.workspace),
      mountAt: s.at,
      ...(s.readOnly !== undefined ? { readOnly: s.readOnly } : {}),
      ...(s.noexec !== undefined ? { noexec: s.noexec } : {}),
      ...(s.nodev !== undefined ? { nodev: s.nodev } : {}),
      ...(s.createMountPoint !== undefined ? { createMountPoint: s.createMountPoint } : {}),
    });

    const specs = options.mounts ? orderRootFirst(options.mounts) : DEFAULT_BOOT_MOUNTS;
    if (specs.length === 0 || !isRootMountPath(specs[0]!.at)) {
      throw new VfsErrnoError(Errno.EINVAL, "Runtime mounts must include root '/'");
    }

    const diskSpecs = specs.filter(
      (s): s is Extract<MountSpec, { readonly type: "diskfs" }> => s.type === "diskfs",
    );
    const tryOnly = options.workspaceOwnership?.onBusy !== "wait";

    // Step 1 (§12): Acquire deduplicated initial diskfs leases FIRST in canonical UUID order.
    if (diskSpecs.length > 0) {
      if (!coordinator) {
        throw new VfsErrnoError(
          Errno.ENOTSUP,
          "diskfs mount requested without a configured workspace leaseProvider",
        );
      }
      await coordinator.acquireInitialLeases(diskSpecs.map(toPersistentSpec), { tryOnly });
    }

    const installInitialMount = async (spec: MountSpec): Promise<void> => {
      if (spec.type !== "diskfs") {
        await installNonDiskMount(spec);
        return;
      }
      const info = await coordinator!.attachAcquiredVolume(toPersistentSpec(spec));
      const drv = engine!.getDriverForMount(info.id);
      if (drv) registerMountDriver(info, drv);
    };

    // Step 2 (§12): Install EVERY mount strictly in caller order (with `/` first)!
    for (const spec of specs) {
      await installInitialMount(spec);
    }

    let viewCounter = 0;

    const filesystem: Filesystem = {
      async root(path: BytePath, rootOpts?: RootOptions): Promise<RootedFilesystem> {
        assertNotDisposed(disposed);
        const inner = await engine!.openRoot(path, rootOpts);
        const driver =
          driversByMountId.get(inner.mountId) ?? engine!.getDriverForMount(inner.mountId);
        if (!driver) {
          await inner.close();
          throw new VfsErrnoError(Errno.ENOENT, `Mount driver unavailable for ${inner.mountId}`);
        }
        const handle = new PublicRootedHandle(
          ownerId,
          engine!,
          inner,
          driver,
          getReceiptMap(inner.volume),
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
        for (const info of engine!.listMounts()) {
          if (info.type === "bind") continue;
          const root = await engine!.openRoot(info.at);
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
        // Query the volume's driver directly so stacked mounts at the same path cannot shadow it!
        return reconcileOperationOnDriver(volume, driver, operation);
      },
    };

    const mounts: MountManager = {
      list(): readonly MountInfo[] {
        return engine!.listMounts();
      },
      async mount(spec: MountSpec): Promise<MountInfo> {
        assertNotDisposed(disposed);
        if (spec.type !== "diskfs") return installNonDiskMount(spec);
        if (!coordinator) {
          throw new VfsErrnoError(Errno.ENOTSUP, "diskfs mount requires a workspace leaseProvider");
        }
        const info = await coordinator.mountDynamicVolume(toPersistentSpec(spec));
        const drv = engine!.getDriverForMount(info.id);
        if (drv) registerMountDriver(info, drv);
        return info;
      },
      async bind(
        source: RootedFilesystem,
        at: BytePath,
        bindOptions: { readonly readOnly: boolean },
      ): Promise<MountInfo> {
        assertNotDisposed(disposed);
        const internals = getOwnedRootedInternals(source, ownerId);
        if (internals.engine !== engine) {
          throw new VfsErrnoError(
            Errno.EBADF,
            "Cannot bind a root from a staging or foreign engine",
          );
        }
        const info = await engine!.bindMount(internals.inner, at, bindOptions);
        driversByMountId.set(info.id, internals.driver);
        return info;
      },
      async unmount(id: string, unmountOptions?: { readonly detach?: boolean }): Promise<void> {
        assertNotDisposed(disposed);
        if (coordinator) {
          const handled = await coordinator.unmountMountById(id, unmountOptions);
          if (handled) {
            unregisterMountDriver(id);
            return;
          }
        }
        await engine!.unmount(id, unmountOptions);
        unregisterMountDriver(id);
      },
    };

    return {
      filesystem,
      mounts,
      createViewPort(grants: RuntimeViewGrants): MessagePort {
        assertNotDisposed(disposed);
        const channel = new MessageChannel();
        const viewId = `view-${++viewCounter}`;
        const terminals = (grants.terminals ?? []).map((t) => ({ id: t.id }));
        const surfaces = (grants.surfaces ?? []).map((s) => ({ id: s.id }));

        if (!grants.filesystem) {
          channel.port1.postMessage({ kind: "view-init", terminals, surfaces, hasFs: false });
          return channel.port2;
        }

        const internals = getOwnedRootedInternals(grants.filesystem.root, ownerId);
        if (internals.engine !== engine) {
          channel.port1.close();
          channel.port2.close();
          throw new VfsErrnoError(
            Errno.EBADF,
            "Cannot grant a RuntimeView from a staging or foreign RootedFilesystem",
          );
        }
        if (internals.isClosed()) {
          channel.port1.close();
          channel.port2.close();
          throw new VfsErrnoError(Errno.EBADF, "Cannot grant a RuntimeView from a closed root");
        }

        // Bind DIRECTLY to the granted capability without re-resolving any path string!
        const { clientPort } = viewHost.openScopedViewFromRoot(viewId, internals.inner, {
          readOnly: !grants.filesystem.writable,
          caller: ROOT_CALLER,
        });
        internals.onClose(() => {
          void viewHost.revokeView(viewId);
        });
        channel.port1.postMessage(
          { kind: "view-init", terminals, surfaces, hasFs: true, fsPort: clientPort },
          [clientPort],
        );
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
          supervisor!.terminateOwner("Runtime disposed");
          await unmountAllReverse(engine!, coordinator);
          driversByMountId.clear();
          driversByVolumeId.clear();
        } finally {
          activeRuntimeGuard = false;
        }
      },
    };
  } catch (err) {
    if (engine) {
      await unmountAllReverse(engine, coordinator).catch(() => undefined);
    } else if (coordinator) {
      await coordinator.drainAndReleaseAll().catch(() => undefined);
    }
    supervisor?.terminateOwner("Runtime bootstrap failed");
    activeRuntimeGuard = false;
    throw err;
  }
}

/**
 * Unmount every active mount in reverse attachment order so children always unmount before
 * their parents (even when mounted through shorter symlinked paths) and every diskfs lease
 * drains and releases cleanly.
 */
async function unmountAllReverse(
  engine: VfsEngine,
  coordinator: VolumeCoordinator | undefined,
): Promise<void> {
  const ordered = engine.listMounts().toReversed();
  for (const info of ordered) {
    try {
      if (coordinator && (await coordinator.unmountMountById(info.id, { detach: true }))) {
        continue;
      }
      await engine.unmount(info.id, { detach: true });
    } catch {
      // Best-effort cleanup across remaining mounts
    }
  }
  if (coordinator) {
    await coordinator.drainAndReleaseAll();
  }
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
    unlink: (path, options) => client.unlink(path, options),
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
  const rootIdx = specs.findIndex((s) => isRootMountPath(s.at));
  if (rootIdx <= 0) return specs;
  return [specs[rootIdx]!].concat(specs.slice(0, rootIdx), specs.slice(rootIdx + 1));
}

function isRootMountPath(path: BytePath): boolean {
  const raw = encodeBytePath(path);
  if (raw.byteLength === 0) return true;
  for (let i = 0; i < raw.byteLength; i++) {
    if (raw[i] !== 0x2f) return false;
  }
  return true;
}

function assertNotDisposed(disposed: boolean): void {
  if (disposed) {
    throw new VfsErrnoError(Errno.EBADF, "Runtime has been disposed");
  }
}

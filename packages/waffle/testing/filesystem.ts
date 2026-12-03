/**
 * An in-process filesystem for consumer unit tests in Bun or Node: no browser, no Worker. It runs
 * the real VFS engine and drivers, so its roots behave like `runtime.filesystem` roots, errno codes
 * included. Nothing in the runtime or the kernel Worker imports this module.
 */
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js";
import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import { VfsEngine } from "../vfs/engine.js";
import { PublicRootedHandle, reconcileOperationOnDriver } from "../vfs/public/handles.js";
import type {
  Filesystem,
  OperationId,
  OperationReceipt,
  RootedFilesystem,
} from "../vfs/public/types.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import { DEFAULT_GUEST_GID, DEFAULT_GUEST_UID, type FilesystemDriver } from "../vfs/types.js";

export interface TestFilesystemOptions {
  /**
   * `"memory"` (the default) mounts tmpfs at `/`, like a runtime with `storage: "memory"`. `"disk"`
   * mounts diskfs over an in-memory disk: the format IndexedDB and OPFS workspaces use, with
   * durable publication receipts and `reconcile`.
   */
  readonly storage?: "memory" | "disk";
  /** Byte budget for `storage: "memory"`, 64 MiB by default. A write past it fails with `ENOSPC`. */
  readonly maxBytes?: number;
}

export interface TestFilesystem extends Filesystem {
  /** Close every root this filesystem handed out and release its storage. */
  dispose(): Promise<void>;
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

function openDriver(options: TestFilesystemOptions): Promise<FilesystemDriver> | FilesystemDriver {
  if (options.storage === "disk") {
    return DiskfsDriver.open(new FaultingMemoryDisk(), {
      formatIfEmpty: true,
      uid: DEFAULT_GUEST_UID,
      gid: DEFAULT_GUEST_GID,
    });
  }
  const budget = new TmpfsBudget(options.maxBytes ?? DEFAULT_MAX_BYTES);
  return new TmpfsDriver({ budget, rootMode: 0o755 });
}

/** Create an empty filesystem. Open roots with `root(path, options)`, as on `runtime.filesystem`. */
export async function createTestFilesystem(
  options: TestFilesystemOptions = {},
): Promise<TestFilesystem> {
  const engine = new VfsEngine();
  const driver = await openDriver(options);
  const mount = await engine.mount({ at: "/", driver });
  const ownerId = Symbol("test-filesystem");
  const receipts = new Map<OperationId, OperationReceipt>();
  const roots = new Set<RootedFilesystem>();
  return {
    async root(path, rootOptions) {
      const inner = await engine.openRoot(path, rootOptions ?? {});
      const root = new PublicRootedHandle(ownerId, engine, inner, driver, receipts);
      roots.add(root);
      return root;
    },
    sync: () => engine.syncAll(),
    async reconcile(volume, operation) {
      if (volume !== driver.volumeId) return { status: "unknown", reason: "unavailable" };
      const stored = receipts.get(operation);
      if (stored) return { status: "committed", receipt: stored };
      return reconcileOperationOnDriver(volume, driver, operation);
    },
    async dispose() {
      for (const root of roots) await root.close();
      roots.clear();
      await engine.unmount(mount.id, { detach: true });
    },
  };
}

import type { ParsedBytePath } from "../bytes.js";
import type { DiskfsDriver } from "../diskfs/engine.js";
import type { VfsEngine } from "../engine.js";
import { ROOT_CALLER, type MountInfo } from "../types.js";
import { readCatalogRow } from "../diskfs/workspace-catalog.js";
import { acquireWorkspaceLock, hasWebLocks } from "../diskfs/workspace-lock.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { KernelWorkerInitConfig, KernelWorkerMountConfig } from "./protocol.js";

const MAX_WORKSPACE_ID_BYTES = 1024;
const workspaceIdEncoder = new TextEncoder();

export function diskWorkspaceId(spec: KernelWorkerMountConfig): string {
  const id = spec.workspace ?? "waffle-workspace";
  if (
    id.length > MAX_WORKSPACE_ID_BYTES ||
    workspaceIdEncoder.encode(id).byteLength > MAX_WORKSPACE_ID_BYTES
  ) {
    throw new VfsErrnoError(
      Errno.ENAMETOOLONG,
      `Workspace ID exceeds ${MAX_WORKSPACE_ID_BYTES} UTF-8 bytes`,
    );
  }
  return id;
}

/** Where a diskfs mount's volume lives, and whether the mount may format it. */
interface DiskTarget {
  readonly backend: "opfs" | "indexeddb";
  readonly create: boolean;
}

/**
 * A workspace the catalog issued opens its existing volume on the backend its row records, and
 * only while the row is published: `workspaces.create` alone formats one. A removed or unknown
 * catalog id fails ENOENT. Only a named root volume outside the catalog is formatted on mount.
 */
export async function diskTarget(
  workspace: string,
  spec: KernelWorkerMountConfig,
): Promise<DiskTarget> {
  const row = await readCatalogRow(workspace, { listFirst: !spec.catalog });
  if (row?.slots) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${workspace} was removed`);
  if (row?.state === "draft") {
    throw new VfsErrnoError(Errno.ENOENT, `Workspace ${workspace} is still being created`);
  }
  if (row) return { backend: row.info.backend, create: false };
  if (spec.catalog) {
    throw new VfsErrnoError(Errno.ENOENT, `Workspace ${workspace} is not in the workspace catalog`);
  }
  return { backend: spec.backend ?? "opfs", create: !spec.readOnly };
}

/**
 * Hold the exclusive workspace lock for a mount, or undefined where Web Locks are missing. The
 * release is safe to call more than once. `onBusy: "wait"` waits until `cancelled`; `onBusy:
 * "error"` with a reload grace waits that long for a reloading page's owner to let go, then fails
 * busy. Scoped strictly to lock acquisition so post-lock storage errors are never `EBUSY`.
 */
export async function lockWorkspaceDisk(
  workspace: string,
  config: KernelWorkerInitConfig,
  cancelled: AbortSignal,
): Promise<(() => void) | undefined> {
  if (!hasWebLocks()) return undefined;
  const release = await acquireDiskLock(workspace, config, cancelled);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
  };
}

async function acquireDiskLock(
  workspace: string,
  config: KernelWorkerInitConfig,
  cancelled: AbortSignal,
): Promise<() => void> {
  if (config.onBusy === "wait") return acquireWorkspaceLock(workspace, "wait", cancelled);
  const grace = config.reloadGraceMs ?? 0;
  if (grace <= 0) return acquireWorkspaceLock(workspace, "error", cancelled);
  const expired = AbortSignal.timeout(grace);
  try {
    return await acquireWorkspaceLock(workspace, "wait", AbortSignal.any([cancelled, expired]));
  } catch (error) {
    if (cancelled.aborted || !expired.aborted) throw error;
    throw new VfsErrnoError(Errno.EBUSY, "Workspace is open in another owner");
  }
}

export function attachDiskfs(
  engine: VfsEngine,
  spec: KernelWorkerMountConfig,
  driver: DiskfsDriver,
  parsed: ParsedBytePath,
): Promise<MountInfo> {
  return engine.mount(
    {
      at: spec.at,
      driver,
      type: "diskfs",
      readOnly: spec.readOnly ?? false,
      noexec: spec.noexec ?? false,
      nodev: spec.nodev ?? false,
      createMountPoint: false,
    },
    ROOT_CALLER,
    parsed,
  );
}

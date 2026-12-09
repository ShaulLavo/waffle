import { readCatalogRow } from "../diskfs/workspace-catalog.js";
import { acquireWorkspaceLock, hasWebLocks, WorkspaceBusy } from "../diskfs/workspace-lock.js";
import { Errno, VfsErrnoError } from "../errno.js";
import { raceAbort } from "./legacy-format.js";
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
async function diskTarget(workspace: string, spec: KernelWorkerMountConfig): Promise<DiskTarget> {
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
 * Take the workspace lock for a mount the catalog allows. The first catalog read refuses an
 * unknown or removed workspace before the mount requests, or waits on, the lock. The second runs
 * under the lock, which `workspaces.remove` holds while it tombstones a row, so a removal can never
 * land between the check and the open. A refused recheck releases the lock.
 */
export async function lockEligibleDisk(
  workspace: string,
  spec: KernelWorkerMountConfig,
  config: KernelWorkerInitConfig,
  cancelled: AbortSignal,
): Promise<{ readonly target: DiskTarget; readonly releaseLock: (() => void) | undefined }> {
  await raceAbort(diskTarget(workspace, spec), cancelled, "Diskfs open cancelled");
  const releaseLock = await lockWorkspaceDisk(workspace, config, cancelled);
  try {
    const target = await raceAbort(diskTarget(workspace, spec), cancelled, "Diskfs open cancelled");
    return { target, releaseLock };
  } catch (error) {
    releaseLock?.();
    throw error;
  }
}

/**
 * Hold the exclusive workspace lock for a mount, or undefined where Web Locks are missing. The
 * release is safe to call more than once. `onBusy: "wait"` waits until `cancelled`; `onBusy:
 * "error"` with a reload grace waits that long for a reloading page's owner to let go, then fails
 * busy. Scoped strictly to lock acquisition so post-lock storage errors are never `EBUSY`.
 */
async function lockWorkspaceDisk(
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
  if (config.onBusy === WorkspaceBusy.WAIT) {
    return acquireWorkspaceLock(workspace, WorkspaceBusy.WAIT, cancelled);
  }
  const grace = config.reloadGraceMs ?? 0;
  if (grace <= 0) return acquireWorkspaceLock(workspace, WorkspaceBusy.ERROR, cancelled);
  const expired = AbortSignal.timeout(grace);
  try {
    return await acquireWorkspaceLock(
      workspace,
      WorkspaceBusy.WAIT,
      AbortSignal.any([cancelled, expired]),
    );
  } catch (error) {
    if (cancelled.aborted || !expired.aborted) throw error;
    throw new VfsErrnoError(Errno.EBUSY, "Workspace is open in another owner");
  }
}

/** The kernel's end of the page's OPFS I/O Worker control channel. */
export interface PageOpfsControl {
  /**
   * Ask the page to stop its I/O Worker. A Worker that never confirmed its handles closed may
   * still hold one, so that retirement settles only once the page confirms the stop, and the
   * workspace lock stays held until then. A page that is gone took this kernel Worker, and the
   * lock, with it.
   */
  retire(handlesClosed: boolean): Promise<void>;
}

/** Report "lost" from the page as Worker loss and remember the page's "retired" confirmation. */
export function pageOpfsControl(port: MessagePort, onLost: () => void): PageOpfsControl {
  const stopped = Promise.withResolvers<void>();
  port.onmessage = (event: MessageEvent<unknown>) => {
    if (event.data === "retired") stopped.resolve();
    else onLost();
  };
  return {
    async retire(handlesClosed) {
      try {
        port.postMessage("retire");
        if (!handlesClosed) await stopped.promise;
      } finally {
        port.close();
      }
    },
  };
}

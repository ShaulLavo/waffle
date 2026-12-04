import { VfsEngine } from "../engine.js";
import type { MountId } from "../types.js";
import { PublicRootedHandle } from "./handles.js";
import type { OperationId, OperationReceipt, WorkspaceInfo, WorkspaceSession } from "./types.js";
import type { AcquiredVolumeLease } from "./workspaces.js";

interface MountedWorkspace {
  readonly engine: VfsEngine;
  readonly mountId: MountId;
  readonly rooted: PublicRootedHandle;
}

async function mountLease(
  ownerId: symbol,
  lease: AcquiredVolumeLease,
  readOnly: boolean,
): Promise<MountedWorkspace> {
  const engine = new VfsEngine();
  await engine.mount({ at: "/", driver: lease.driver, readOnly });
  const inner = await engine.openRoot("/");
  const receipts = new Map<OperationId, OperationReceipt>();
  const rooted = new PublicRootedHandle(ownerId, engine, inner, lease.driver, receipts);
  return { engine, mountId: inner.mountId, rooted };
}

/** Mount an acquired lease into a private VFS until the workspace session closes. */
export async function openWorkspaceSession(
  ownerId: symbol,
  info: WorkspaceInfo,
  lease: AcquiredVolumeLease,
  readOnly: boolean,
): Promise<WorkspaceSession> {
  let mounted: MountedWorkspace;
  try {
    mounted = await mountLease(ownerId, lease, readOnly);
  } catch (error) {
    await lease.releaseLease();
    throw error;
  }
  const { engine, mountId, rooted } = mounted;
  let closed = false;
  return {
    filesystem: rooted,
    info,
    volume: info.id,
    reconcile: (operation) => rooted.reconcile(operation),
    async close() {
      if (closed) return;
      closed = true;
      try {
        await rooted.close();
        if (!readOnly) await lease.syncBeforeRelease?.();
        await engine.unmount(mountId, { detach: true });
      } finally {
        await lease.releaseLease();
      }
    },
  };
}

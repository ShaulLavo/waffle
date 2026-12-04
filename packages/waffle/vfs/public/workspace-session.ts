import { VfsEngine } from "../engine.js";
import { PublicRootedHandle } from "./handles.js";
import type { OperationId, OperationReceipt, WorkspaceInfo, WorkspaceSession } from "./types.js";
import type { AcquiredVolumeLease } from "./workspaces.js";

/** Mount an acquired lease into a private VFS until the workspace session closes. */
export async function openWorkspaceSession(
  ownerId: symbol,
  info: WorkspaceInfo,
  lease: AcquiredVolumeLease,
  readOnly: boolean,
): Promise<WorkspaceSession> {
  try {
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver: lease.driver, readOnly });
    const inner = await engine.openRoot("/");
    const receipts = new Map<OperationId, OperationReceipt>();
    const rooted = new PublicRootedHandle(ownerId, engine, inner, lease.driver, receipts);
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
          await engine.unmount(inner.mountId, { detach: true });
        } finally {
          await lease.releaseLease();
        }
      },
    };
  } catch (error) {
    await lease.releaseLease();
    throw error;
  }
}

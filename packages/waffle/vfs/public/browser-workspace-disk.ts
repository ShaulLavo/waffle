import { DiskfsDriver } from "../diskfs/engine.js";
import { IndexedDbExtentDisk } from "../diskfs/idb-disk.js";
import { WorkspaceBusy } from "../diskfs/workspace-lock.js";

// Removal reads the control record from the same chunk an open loads.
export { refuseNewerSchemaRemoval } from "../diskfs/idb-disk.js";
import { DEFAULT_GUEST_GID, DEFAULT_GUEST_UID } from "../types.js";
import type { WorkspaceId } from "./types.js";

export async function openWorkspaceDisk(
  id: WorkspaceId,
  options: {
    readonly create: boolean;
    readonly readOnly: boolean;
    readonly wait: boolean;
    /** Withdraws the request while it waits for the workspace lock or the database. */
    readonly signal?: AbortSignal;
  },
): Promise<DiskfsDriver> {
  const disk = await IndexedDbExtentDisk.open({
    workspaceId: id,
    create: options.create,
    readOnly: options.readOnly,
    onBusy: options.wait ? WorkspaceBusy.WAIT : WorkspaceBusy.ERROR,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  try {
    return await DiskfsDriver.open(disk, {
      volumeId: id,
      readOnly: options.readOnly,
      formatIfEmpty: options.create,
      uid: DEFAULT_GUEST_UID,
      gid: DEFAULT_GUEST_GID,
    });
  } catch (error) {
    await disk.close();
    throw error;
  }
}

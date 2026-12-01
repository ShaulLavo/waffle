import { Errno, VfsErrnoError } from "../errno.js";
import type { VolumeId } from "../types.js";

export type RemovalLifecycleState = "active" | "deleting" | "deleted";

export type RemovalSlotStates = readonly [RemovalLifecycleState, RemovalLifecycleState];

/**
 * Storage-backend handle for two-slot tombstoned workspace removal (Spec Section 9.3).
 * Implemented by both OPFS and IndexedDB volume backends without coupling to diskfs internals.
 */
export interface TombstoneRemovalBackend {
  /**
   * Open an issued workspace with `create: false` and acquire exclusive physical authority.
   * Rejects with ENOENT if missing (never reformats) or EBUSY if currently mounted/locked.
   */
  openExclusiveExisting(volumeId: VolumeId): Promise<TombstoneVolumeSession>;
}

export interface TombstoneVolumeSession {
  readonly volumeId: VolumeId;
  /** Durable lifecycle states of BOTH meta slots `[slot0, slot1]`. */
  readLifecycleSlots(): Promise<RemovalSlotStates>;
  /**
   * Publish an inline lifecycle tombstone record (independently valid without a data root)
   * into the specified meta slot (0 or 1) with an ordered durability barrier.
   */
  publishLifecycleSlot(slot: 0 | 1, state: "deleting" | "deleted"): Promise<void>;
  /** List remaining extent IDs / payload partitions to delete idempotently. */
  listExtentIds(): Promise<readonly number[]>;
  /** Remove one extent/payload partition idempotently while holding exclusive meta authority. */
  removeExtent(extentId: number): Promise<void>;
  /** Close meta handle LAST, retaining the tombstoned UUID anchor so the UUID is never reused. */
  closeRetainingAnchor(): Promise<void>;
}

export interface WorkspaceCatalogSink {
  markDeleting?(volumeId: VolumeId): Promise<void>;
  markDeleted?(volumeId: VolumeId): Promise<void>;
}

export interface RemovalResult {
  readonly volumeId: VolumeId;
  readonly state: "deleted";
  readonly removedExtents: number;
  readonly resumedFromDeleting: boolean;
}

/**
 * Execute Spec Section 9.3 two-slot tombstoned workspace removal:
 * 1. Refuse if mounted in current runtime (caller must detach first).
 * 2. Open with create:false and exclusive authority.
 * 3. Require proof that BOTH meta slots are durably DELETED before returning early; a partial
 *    final publication (e.g. slot 0 DELETED, slot 1 DELETING) finishes publishing the missing
 *    DELETED slot before updating the catalog.
 * 4. Publish inline DELETING into BOTH meta slots BEFORE touching any extent.
 * 5. Remove extent files individually and idempotently while holding meta.
 * 6. Publish inline DELETED into BOTH meta slots, update catalog, and close meta LAST.
 */
export async function removeWorkspaceTombstoned(
  volumeId: VolumeId,
  backend: TombstoneRemovalBackend,
  options: {
    readonly isMountedInRuntime?: (volumeId: VolumeId) => boolean;
    readonly catalog?: WorkspaceCatalogSink;
  } = {},
): Promise<RemovalResult> {
  if (options.isMountedInRuntime?.(volumeId)) {
    throw new VfsErrnoError(
      Errno.EBUSY,
      `Workspace ${volumeId} is currently mounted; detach before removing`,
    );
  }
  const session = await backend.openExclusiveExisting(volumeId);
  try {
    const [slot0, slot1] = await session.readLifecycleSlots();
    if (slot0 === "deleted" && slot1 === "deleted") {
      await options.catalog?.markDeleted?.(volumeId);
      return { volumeId, state: "deleted", removedExtents: 0, resumedFromDeleting: false };
    }
    const resumedFromDeleting = slot0 !== "active" || slot1 !== "active";

    // Step 3: Ensure BOTH slots are durably non-active before touching any extent.
    if (slot0 === "active") await session.publishLifecycleSlot(0, "deleting");
    if (slot1 === "active") await session.publishLifecycleSlot(1, "deleting");
    await options.catalog?.markDeleting?.(volumeId);

    // Step 4: Remove remaining extents individually and idempotently while holding meta.
    const extents = await session.listExtentIds();
    let removedExtents = 0;
    for (const extId of extents) {
      await session.removeExtent(extId);
      removedExtents++;
    }

    // Step 5: Ensure BOTH meta slots are durably DELETED before catalog cleanup & close.
    if (slot0 !== "deleted") await session.publishLifecycleSlot(0, "deleted");
    if (slot1 !== "deleted") await session.publishLifecycleSlot(1, "deleted");
    await options.catalog?.markDeleted?.(volumeId);

    return { volumeId, state: "deleted", removedExtents, resumedFromDeleting };
  } finally {
    await session.closeRetainingAnchor();
  }
}

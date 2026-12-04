import { Errno, VfsErrnoError } from "../errno.js";
import type { VolumeId } from "../types.js";

export type RemovalLifecycleState = "active" | "deleting" | "deleted";

export type RemovalSlotStates = readonly [RemovalLifecycleState, RemovalLifecycleState];

/**
 * Whether both indexed slots read DELETED, the only proof a removal finished. A stored array
 * missing a slot never qualifies, whatever the slots it does hold.
 */
export const removalFinished = (slots: RemovalSlotStates): boolean =>
  slots[0] === "deleted" && slots[1] === "deleted";

/** Whether a removal started on these slots and has not yet published DELETED in both. */
export const removalPending = (slots: RemovalSlotStates): boolean =>
  (slots[0] !== "active" || slots[1] !== "active") && !removalFinished(slots);

/**
 * Storage-backend handle for two-slot tombstoned workspace removal (Spec Section 9.3).
 * Implemented by both OPFS and IndexedDB volume backends without coupling to diskfs internals.
 */
export interface TombstoneRemovalBackend {
  /**
   * Open an issued workspace with `create: false` and acquire exclusive physical authority.
   * Rejects with ENOENT if missing (never reformats) or EBUSY if currently mounted/locked.
   * Calls `onLocked` as soon as it holds exclusive authority, before any other I/O.
   */
  openExclusiveExisting(volumeId: VolumeId, onLocked?: () => void): Promise<TombstoneVolumeSession>;
}

export interface RemoveExtentContext {
  /** Signal that deleting this extent is blocked or exceeded its bound; removal continues in background. */
  readonly onBlocked?: () => void;
  readonly timeoutMs?: number;
}

/** @public A package entry exports it because public signatures name it. */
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
  removeExtent(extentId: number, context?: RemoveExtentContext): Promise<void>;
  /** Close meta handle LAST, retaining the tombstoned UUID anchor so the UUID is never reused. */
  closeRetainingAnchor(): Promise<void>;
}

export interface WorkspaceCatalogSink {
  markDeleting?(volumeId: VolumeId): Promise<void>;
  markDeleted?(volumeId: VolumeId): Promise<void>;
}

export interface RemovalResult {
  readonly volumeId: VolumeId;
  readonly state: "deleted" | "queued";
  readonly removedExtents: number;
  readonly resumedFromDeleting: boolean;
  /** Present when `state === "queued"`; resolves once native deletion finishes and locks release. */
  readonly settled?: Promise<void>;
}

async function finishRemoval(
  volumeId: VolumeId,
  session: TombstoneVolumeSession,
  options: {
    readonly catalog?: WorkspaceCatalogSink;
    readonly timeoutMs?: number;
    readonly onQueued: (removedExtents: number, resumedFromDeleting: boolean) => void;
  },
): Promise<RemovalResult> {
  try {
    const slots = await session.readLifecycleSlots();
    if (removalFinished(slots)) {
      await options.catalog?.markDeleted?.(volumeId);
      return { volumeId, state: "deleted", removedExtents: 0, resumedFromDeleting: false };
    }
    const [slot0, slot1] = slots;
    const resumedFromDeleting = slot0 !== "active" || slot1 !== "active";

    // Step 3: Ensure BOTH slots are durably non-active before touching any extent.
    if (slot0 === "active") await session.publishLifecycleSlot(0, "deleting");
    if (slot1 === "active") await session.publishLifecycleSlot(1, "deleting");
    await options.catalog?.markDeleting?.(volumeId);

    // Step 4: Remove remaining extents individually and idempotently while holding meta.
    const extents = await session.listExtentIds();
    let removedExtents = 0;
    const context: RemoveExtentContext = {
      onBlocked: () => options.onQueued(removedExtents, resumedFromDeleting),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    };
    for (const extId of extents) {
      await session.removeExtent(extId, context);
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

/**
 * Execute Spec Section 9.3 two-slot tombstoned workspace removal:
 * 1. Refuse if mounted in current runtime (caller must detach first).
 * 2. Open with create:false and exclusive authority.
 * 3. Require proof that BOTH meta slots are durably DELETED before returning early; a partial
 *    final publication (e.g. slot 0 DELETED, slot 1 DELETING) finishes publishing the missing
 *    DELETED slot before updating the catalog.
 * 4. Publish inline DELETING into BOTH meta slots BEFORE touching any extent.
 * 5. Remove extent files individually and idempotently while holding meta. If a browser backend
 *    signals blocked/timed-out native deletion, return `state: "queued"` with `settled` while
 *    keeping exclusive authority held until deletion finishes.
 * 6. Publish inline DELETED into BOTH meta slots, update catalog, and close meta LAST.
 */
export async function removeWorkspaceTombstoned(
  volumeId: VolumeId,
  backend: TombstoneRemovalBackend,
  options: {
    readonly isMountedInRuntime?: (volumeId: VolumeId) => boolean;
    readonly catalog?: WorkspaceCatalogSink;
    readonly timeoutMs?: number;
    /** Called once the backend holds exclusive authority, before it reads anything. */
    readonly onLocked?: () => void;
  } = {},
): Promise<RemovalResult> {
  if (options.isMountedInRuntime?.(volumeId)) {
    throw new VfsErrnoError(
      Errno.EBUSY,
      `Workspace ${volumeId} is currently mounted; detach before removing`,
    );
  }
  const session = await backend.openExclusiveExisting(volumeId, options.onLocked);
  const outcome = Promise.withResolvers<RemovalResult>();
  const deferred = Promise.withResolvers<void>();
  let queued = false;
  const completion = finishRemoval(volumeId, session, {
    ...(options.catalog ? { catalog: options.catalog } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    onQueued(removedExtents, resumedFromDeleting) {
      if (queued) return;
      queued = true;
      // Callers observe deferred errors through `settled`; attach a handler so ignored rejections stay silent.
      void deferred.promise.catch(() => {});
      outcome.resolve({
        volumeId,
        state: "queued",
        removedExtents,
        resumedFromDeleting,
        settled: deferred.promise,
      });
    },
  });
  void completion.then(
    (result) => {
      deferred.resolve();
      if (!queued) outcome.resolve(result);
    },
    (error) => {
      if (queued) deferred.reject(error);
      else outcome.reject(error);
    },
  );
  return outcome.promise;
}

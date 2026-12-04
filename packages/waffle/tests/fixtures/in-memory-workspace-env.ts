import { FaultingMemoryDisk } from "../../vfs/diskfs/disk.js";
import { DiskfsDriver } from "../../vfs/diskfs/engine.js";
import { Errno, VfsErrnoError } from "../../vfs/errno.js";
import type {
  CoordinationChannel,
  CoordinationMessage,
  RemovalLifecycleState,
  RemovalSlotStates,
  TombstoneRemovalBackend,
} from "../../vfs/ownership/index.js";
import { removalPending } from "../../vfs/ownership/removal.js";
import type {
  AcquiredVolumeLease,
  VolumeLeaseProvider,
  WorkspaceTakeoverDeps,
} from "../../vfs/public/workspaces.js";
import type { VolumeId } from "../../vfs/types.js";
import type {
  WorkspaceCatalogListing,
  WorkspaceCatalogStore,
  WorkspaceInfo,
} from "../../workspaces.js";

export function makeInMemoryWorkspaceEnv() {
  const disks = new Map<string, FaultingMemoryDisk>();
  const leased = new Set<string>();
  const published = new Map<string, WorkspaceInfo>();
  const drafts = new Map<string, WorkspaceInfo>();
  const slotStates = new Map<string, [RemovalLifecycleState, RemovalLifecycleState]>();
  const extents = new Map<string, Set<number>>();
  let seq = 1;

  const makeUuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  const catalog: WorkspaceCatalogStore = {
    async createRecord(name: string, metadata = {}): Promise<WorkspaceInfo> {
      const id = makeUuid(seq++);
      const info: WorkspaceInfo = {
        id,
        name,
        backend: "opfs",
        format: "waffle-diskfs-v1",
        retention: "persistent",
        metadata,
        metadataVersion: 1,
      };
      const disk = new FaultingMemoryDisk();
      const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, volumeId: id });
      await driver.release();
      disks.set(id, disk.cloneAfterCrash());
      slotStates.set(id, ["active", "active"]);
      extents.set(id, new Set([0, 1]));
      published.set(id, info);
      return info;
    },
    async createDraftRecord(name: string): Promise<WorkspaceInfo> {
      const id = makeUuid(seq++);
      const info: WorkspaceInfo = {
        id,
        name,
        backend: "opfs",
        format: "waffle-diskfs-v1",
        retention: "persistent",
        metadata: {},
        metadataVersion: 1,
      };
      disks.set(id, new FaultingMemoryDisk());
      slotStates.set(id, ["active", "active"]);
      extents.set(id, new Set([0]));
      drafts.set(id, info);
      return info;
    },
    async listRecords(): Promise<WorkspaceCatalogListing> {
      return {
        records: Array.from(published.values()),
        pendingRemovals: Array.from(slotStates)
          .filter(([, slots]) => removalPending(slots))
          .map(([id]) => id),
      };
    },
    async getRecord(id: string): Promise<WorkspaceInfo | undefined> {
      return published.get(id);
    },
    async updateRecord(id, change): Promise<WorkspaceInfo> {
      const info = published.get(id);
      if (!info) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`);
      const next = change(info);
      published.set(id, next);
      return next;
    },
    async publishImportedRecord(info: WorkspaceInfo): Promise<void> {
      drafts.delete(info.id);
      published.set(info.id, info);
    },
    async deleteDraftRecord(id: string): Promise<void> {
      drafts.delete(id);
      disks.delete(id);
    },
    async markDeleted(volumeId: VolumeId): Promise<void> {
      published.delete(volumeId);
    },
  };

  const leaseProvider: VolumeLeaseProvider = {
    async acquire(volumeId, opts): Promise<AcquiredVolumeLease> {
      if (leased.has(volumeId)) {
        throw new VfsErrnoError(Errno.EBUSY, `Volume ${volumeId} is leased`);
      }
      const disk = disks.get(volumeId);
      if (!disk) throw new VfsErrnoError(Errno.ENOENT, `Unknown volume ${volumeId}`);
      leased.add(volumeId);
      try {
        const driver = await DiskfsDriver.open(disk, {
          formatIfEmpty: true,
          readOnly: opts.readOnly,
          volumeId,
        });
        return {
          volumeId,
          driver,
          async syncBeforeRelease(): Promise<bigint> {
            const r = await driver.sync(0n);
            return r.kind === "durable" ? r.commit : 0n;
          },
          async releaseLease(): Promise<void> {
            try {
              // Persist durable image across handle close (mirrors OPFS reopening durable files)
              disks.set(volumeId, disk.cloneAfterCrash());
              await driver.release();
            } finally {
              leased.delete(volumeId);
            }
          },
        };
      } catch (err) {
        leased.delete(volumeId);
        throw err;
      }
    },
  };

  const removalBackend: TombstoneRemovalBackend = {
    async openExclusiveExisting(volumeId: VolumeId, onLocked?: () => void) {
      if (leased.has(volumeId)) throw new VfsErrnoError(Errno.EBUSY, "Busy");
      leased.add(volumeId);
      onLocked?.();
      const slots = slotStates.get(volumeId) ?? ["active", "active"];
      const exts = extents.get(volumeId) ?? new Set<number>();
      return {
        volumeId,
        readLifecycleSlots: async (): Promise<RemovalSlotStates> => [slots[0], slots[1]],
        publishLifecycleSlot: async (slot: 0 | 1, state: "deleting" | "deleted") => {
          slots[slot] = state;
        },
        listExtentIds: async () => Array.from(exts),
        removeExtent: async (extId: number) => {
          exts.delete(extId);
        },
        closeRetainingAnchor: async () => {
          leased.delete(volumeId);
        },
      };
    },
  };

  const listeners = new Set<(msg: CoordinationMessage) => void>();
  const coordinationChannel: CoordinationChannel = {
    postMessage(msg) {
      for (const l of listeners) queueMicrotask(() => l(msg));
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      listeners.clear();
    },
  };

  const takeover: WorkspaceTakeoverDeps = {
    channel: coordinationChannel,
    async probeFree(volumeId) {
      if (leased.has(volumeId))
        throw new VfsErrnoError(Errno.EBUSY, `Volume ${volumeId} is leased`);
    },
  };

  return {
    catalog,
    leaseProvider,
    removalBackend,
    coordinationChannel,
    takeover,
    disks,
    leased,
    published,
    drafts,
  };
}

export async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function source(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

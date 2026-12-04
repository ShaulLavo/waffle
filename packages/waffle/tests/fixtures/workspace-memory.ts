import { FaultingMemoryDisk } from "../../vfs/diskfs/disk.js";
import { DiskfsDriver } from "../../vfs/diskfs/engine.js";
import { Errno, VfsErrnoError } from "../../vfs/errno.js";
import {
  createWorkspacesApi,
  type WorkspaceCatalogStore,
  type WorkspaceInfo,
  type WorkspacesApi,
} from "../../workspaces.js";
import type { AcquiredVolumeLease, VolumeLeaseProvider } from "../../vfs/public/workspaces.js";

/** Counters observed on every diskfs driver the workspace leases hand out. */
interface DriverProbe {
  acquires: number;
  readPages: number;
  captured: number;
  released: number;
  /** Runs inside every page read, while the exporter's pull is in flight. */
  onReadPages?: () => void;
}

export interface MemoryWorkspaces {
  readonly workspaces: WorkspacesApi;
  readonly leased: ReadonlySet<string>;
  readonly drafts: ReadonlyMap<string, WorkspaceInfo>;
  readonly probe: DriverProbe;
}

function workspaceInfo(id: string, name: string, metadata = {}): WorkspaceInfo {
  return {
    id,
    name,
    backend: "opfs",
    format: "waffle-diskfs-v1",
    retention: "persistent",
    metadata,
    metadataVersion: 1,
  };
}

function instrument(driver: DiskfsDriver, probe: DriverProbe): void {
  const readPages = driver.readPages.bind(driver);
  const capture = driver.captureRevision.bind(driver);
  const release = driver.releaseRevision.bind(driver);
  driver.readPages = (revision, start, count) => {
    probe.readPages++;
    probe.onReadPages?.();
    return readPages(revision, start, count);
  };
  driver.captureRevision = (context, inode) => {
    probe.captured++;
    return capture(context, inode);
  };
  driver.releaseRevision = (revision) => {
    probe.released++;
    release(revision);
  };
}

/**
 * Standalone workspaces API over in-memory diskfs volumes. A lease is exclusive per volume, and
 * releasing it keeps only the durable image, as reopening an OPFS workspace would.
 */
export function memoryWorkspaces(): MemoryWorkspaces {
  const disks = new Map<string, FaultingMemoryDisk>();
  const leased = new Set<string>();
  const published = new Map<string, WorkspaceInfo>();
  const drafts = new Map<string, WorkspaceInfo>();
  const probe: DriverProbe = { acquires: 0, readPages: 0, captured: 0, released: 0 };
  let sequence = 1;
  const nextId = (): string => `00000000-0000-4000-8000-${String(sequence++).padStart(12, "0")}`;

  const catalog: WorkspaceCatalogStore = {
    async createRecord(name, metadata) {
      const info = workspaceInfo(nextId(), name, metadata);
      const disk = new FaultingMemoryDisk();
      const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, volumeId: info.id });
      await driver.release();
      disks.set(info.id, disk.cloneAfterCrash());
      published.set(info.id, info);
      return info;
    },
    async createDraftRecord(name) {
      const info = workspaceInfo(nextId(), name);
      disks.set(info.id, new FaultingMemoryDisk());
      drafts.set(info.id, info);
      return info;
    },
    async listRecords() {
      return Array.from(published.values());
    },
    // No removal backend, so no removal can stop halfway.
    pendingRemovals: async () => [],
    async getRecord(id) {
      return published.get(id);
    },
    async updateRecord(id, change) {
      const info = published.get(id);
      if (!info) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`);
      const next = change(info);
      published.set(id, next);
      return next;
    },
    async publishImportedRecord(info) {
      drafts.delete(info.id);
      published.set(info.id, info);
    },
    async deleteDraftRecord(id) {
      drafts.delete(id);
      disks.delete(id);
    },
    async markDeleted(id) {
      published.delete(id);
    },
  };

  const openLease = async (
    volumeId: string,
    disk: FaultingMemoryDisk,
    readOnly: boolean,
  ): Promise<AcquiredVolumeLease> => {
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, readOnly, volumeId });
    instrument(driver, probe);
    return {
      volumeId,
      driver,
      async syncBeforeRelease() {
        const result = await driver.sync(0n);
        return result.kind === "durable" ? result.commit : 0n;
      },
      async releaseLease() {
        try {
          disks.set(volumeId, disk.cloneAfterCrash());
          await driver.release();
        } finally {
          leased.delete(volumeId);
        }
      },
    };
  };

  const leaseProvider: VolumeLeaseProvider = {
    async acquire(volumeId, options) {
      probe.acquires++;
      if (leased.has(volumeId)) throw new VfsErrnoError(Errno.EBUSY, `${volumeId} is leased`);
      const disk = disks.get(volumeId);
      if (!disk) throw new VfsErrnoError(Errno.ENOENT, `Unknown volume ${volumeId}`);
      leased.add(volumeId);
      try {
        return await openLease(volumeId, disk, options.readOnly);
      } catch (error) {
        leased.delete(volumeId);
        throw error;
      }
    },
  };

  return { workspaces: createWorkspacesApi({ catalog, leaseProvider }), leased, drafts, probe };
}

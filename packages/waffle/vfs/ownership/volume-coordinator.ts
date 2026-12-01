import { compareBytes } from "../bytes.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { VfsEngine } from "../engine.js";
import type { BytePath, FilesystemDriver, MountId, MountInfo, VolumeId } from "../types.js";

/** Parse canonical UUID string into 16 unsigned bytes for lexicographic lock ordering (§9.1). */
export function parseUuidBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, "");
  if (hex.length !== 32 || !/^[0-9a-fA-F]{32}$/.test(hex)) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid canonical UUID: ${uuid}`);
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export interface PersistentVolumeSpec {
  readonly volumeId: VolumeId;
  readonly uuidBytes: Uint8Array;
  readonly mountAt: BytePath;
  readonly readOnly?: boolean;
  readonly noexec?: boolean;
  readonly nodev?: boolean;
  readonly createMountPoint?: boolean;
  readonly estimatedHandles?: number;
}

export interface AcquiredVolumeLease {
  readonly volumeId: VolumeId;
  readonly driver: FilesystemDriver;
  /** Durable commit watermark / sync hook invoked during cooperative drain. */
  syncBeforeRelease?(): Promise<bigint>;
  /** Release underlying exclusive authority (closes extents first, meta last). */
  releaseLease(): Promise<void>;
}

export interface VolumeLeaseProvider {
  acquire(
    volumeId: VolumeId,
    options: { readonly tryOnly: boolean; readonly readOnly: boolean },
  ): Promise<AcquiredVolumeLease>;
}

export interface HandleBudget {
  reserve(count: number): void;
  release(count: number): void;
}

interface OwnedVolumeRecord {
  readonly volumeId: VolumeId;
  readonly uuidBytes: Uint8Array;
  readonly lease: AcquiredVolumeLease;
  readonly reservedHandles: number;
  readonly mountIds: Set<MountId>;
}

/**
 * Multi-volume ownership & mount coordinator (Spec Section 9.1):
 * - Deduplicates initial volumes and acquires exclusive leases in unsigned lexicographic
 *   UUID-byte order across backends (preventing X-then-Y / Y-then-X circular deadlocks).
 * - Reserves handle/memory admission strictly BEFORE acquiring storage leases.
 * - Installs mounts in caller namespace order with root `/` first.
 * - Unwinds leases in reverse acquisition order on any failure.
 * - Enforces dynamic try-only whenever this runtime already owns >= 1 persistent volume.
 */
export class VolumeCoordinator {
  private readonly owned = new Map<VolumeId, OwnedVolumeRecord>();
  private readonly acquisitionOrder: VolumeId[] = [];
  private draining = false;

  constructor(
    private readonly engine: VfsEngine,
    private readonly provider: VolumeLeaseProvider,
    private readonly handleBudget?: HandleBudget,
  ) {}

  get ownedVolumeCount(): number {
    return this.owned.size;
  }

  get isDraining(): boolean {
    return this.draining;
  }

  hasVolume(volumeId: VolumeId): boolean {
    return this.owned.has(volumeId);
  }

  listOwnedVolumes(): readonly VolumeId[] {
    return Array.from(this.owned.keys());
  }

  /**
   * Boot-time multi-volume mount: deduplicates UUIDs, sorts in unsigned UUID-byte order,
   * reserves handles first, acquires leases, and mounts in caller order (root `/` first).
   */
  async mountInitialVolumes(
    specs: readonly PersistentVolumeSpec[],
    options: { readonly tryOnly?: boolean } = {},
  ): Promise<readonly MountInfo[]> {
    if (this.draining) throw new VfsErrnoError(Errno.EBUSY, "Runtime is draining");
    if (specs.length === 0) return [];
    const mustTryOnly = Boolean(options.tryOnly) || this.owned.size > 0;

    // Deduplicate by volumeId; if any attachment needs read-write, lease is read-write.
    const unique = new Map<
      VolumeId,
      {
        readonly volumeId: VolumeId;
        readonly uuidBytes: Uint8Array;
        readOnly: boolean;
        handles: number;
      }
    >();
    for (const spec of specs) {
      if (spec.uuidBytes.byteLength !== 16) {
        throw new VfsErrnoError(Errno.EINVAL, "Volume UUID must be 16 bytes");
      }
      const prev = unique.get(spec.volumeId);
      if (!prev) {
        unique.set(spec.volumeId, {
          volumeId: spec.volumeId,
          uuidBytes: new Uint8Array(spec.uuidBytes),
          readOnly: Boolean(spec.readOnly),
          handles: Math.max(1, spec.estimatedHandles ?? 2),
        });
      } else if (!spec.readOnly) {
        prev.readOnly = false;
      }
    }

    const toAcquire = Array.from(unique.values())
      .filter((item) => !this.owned.has(item.volumeId))
      .sort((a, b) => compareBytes(a.uuidBytes, b.uuidBytes));

    // Step 1: Reserve handle admission BEFORE touching storage locks (§9.1).
    let totalHandles = 0;
    for (const item of toAcquire) totalHandles += item.handles;
    if (totalHandles > 0) this.handleBudget?.reserve(totalHandles);

    const newlyAcquired: OwnedVolumeRecord[] = [];
    const mountedIds: MountId[] = [];
    try {
      // Step 2: Acquire leases in canonical unsigned UUID-byte order.
      for (const item of toAcquire) {
        const lease = await this.provider.acquire(item.volumeId, {
          tryOnly: mustTryOnly,
          readOnly: item.readOnly,
        });
        const rec: OwnedVolumeRecord = {
          volumeId: item.volumeId,
          uuidBytes: item.uuidBytes,
          lease,
          reservedHandles: item.handles,
          mountIds: new Set(),
        };
        newlyAcquired.push(rec);
        this.owned.set(item.volumeId, rec);
        this.acquisitionOrder.push(item.volumeId);
      }

      // Step 3: Install mounts in caller order with root `/` first.
      const orderedMounts = orderRootFirst(specs);
      const infos: MountInfo[] = [];
      for (const spec of orderedMounts) {
        const rec = this.owned.get(spec.volumeId)!;
        const info = await this.engine.mount({
          at: spec.mountAt,
          driver: rec.lease.driver,
          readOnly: Boolean(spec.readOnly),
          noexec: Boolean(spec.noexec),
          nodev: Boolean(spec.nodev),
          createMountPoint: Boolean(spec.createMountPoint),
        });
        rec.mountIds.add(info.id);
        mountedIds.push(info.id);
        infos.push(info);
      }
      return infos;
    } catch (err) {
      // Unwind installed mounts in reverse order, then release newly acquired leases in reverse order.
      for (let i = mountedIds.length - 1; i >= 0; i--) {
        await this.engine.unmount(mountedIds[i]!, { detach: true }).catch(() => {});
      }
      for (let i = newlyAcquired.length - 1; i >= 0; i--) {
        const rec = newlyAcquired[i]!;
        this.owned.delete(rec.volumeId);
        const ordIdx = this.acquisitionOrder.lastIndexOf(rec.volumeId);
        if (ordIdx >= 0) this.acquisitionOrder.splice(ordIdx, 1);
        await rec.lease.releaseLease().catch(() => {});
      }
      if (totalHandles > 0) this.handleBudget?.release(totalHandles);
      throw err;
    }
  }

  /**
   * Dynamically mount an additional persistent volume (Spec §9.1):
   * Strictly try-only when this runtime already owns >= 1 persistent volume (prevents deadlock).
   * An empty runtime may wait for its first volume.
   */
  async mountDynamicVolume(
    spec: PersistentVolumeSpec,
    options: { readonly waitIfEmpty?: boolean } = {},
  ): Promise<MountInfo> {
    const tryOnly = this.owned.size > 0 || !options.waitIfEmpty;
    const infos = await this.mountInitialVolumes([spec], { tryOnly });
    return infos[0]!;
  }

  /** Detach all mounts for a volume, sync durable prefix, and release its physical lease. */
  async detachAndReleaseVolume(volumeId: VolumeId): Promise<bigint> {
    const rec = this.owned.get(volumeId);
    if (!rec) throw new VfsErrnoError(Errno.ENOENT, `Volume ${volumeId} is not owned`);
    const watermark = rec.lease.syncBeforeRelease ? await rec.lease.syncBeforeRelease() : 0n;
    const ids = Array.from(rec.mountIds).reverse();
    for (const id of ids) {
      await this.engine.unmount(id, { detach: true }).catch(() => {});
      rec.mountIds.delete(id);
    }
    this.owned.delete(volumeId);
    const ordIdx = this.acquisitionOrder.lastIndexOf(volumeId);
    if (ordIdx >= 0) this.acquisitionOrder.splice(ordIdx, 1);
    await rec.lease.releaseLease();
    this.handleBudget?.release(rec.reservedHandles);
    return watermark;
  }

  /**
   * Cooperative drain of all owned volumes (Spec §9.2):
   * Stops new admissions, settles/commits durable prefix, detaches mounts, closes extents,
   * and releases meta leases in reverse acquisition order.
   */
  async drainAndReleaseAll(): Promise<ReadonlyMap<VolumeId, bigint>> {
    this.draining = true;
    const watermarks = new Map<VolumeId, bigint>();
    const ids = this.acquisitionOrder.toReversed();
    for (const volumeId of ids) {
      const wm = await this.detachAndReleaseVolume(volumeId);
      watermarks.set(volumeId, wm);
    }
    return watermarks;
  }
}

function orderRootFirst(specs: readonly PersistentVolumeSpec[]): PersistentVolumeSpec[] {
  const roots: PersistentVolumeSpec[] = [];
  const rest: PersistentVolumeSpec[] = [];
  for (const spec of specs) {
    const isRoot =
      typeof spec.mountAt === "string"
        ? spec.mountAt === "/"
        : spec.mountAt.byteLength === 1 && spec.mountAt[0] === 0x2f;
    if (isRoot) roots.push(spec);
    else rest.push(spec);
  }
  return roots.concat(rest);
}

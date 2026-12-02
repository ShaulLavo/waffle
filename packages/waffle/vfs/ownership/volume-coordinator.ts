import { bytesEqual, compareBytes, encodeBytePath } from "../bytes.js";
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
  /** Durable commit watermark / sync hook invoked after all mounts unmount cleanly. */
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

interface MountAttachment {
  readonly id: MountId;
  readonly depth: number;
}

interface OwnedVolumeRecord {
  readonly volumeId: VolumeId;
  readonly uuidBytes: Uint8Array;
  readonly lease: AcquiredVolumeLease;
  readonly reservedHandles: number;
  readonly mounts: Map<MountId, MountAttachment>;
  /** Durable watermark captured on final unmount so retries never re-sync a released driver. */
  syncedWatermark: bigint | undefined;
}

function mountPathDepth(path: BytePath): number {
  const raw = encodeBytePath(path);
  let depth = 0;
  let inSegment = false;
  for (let i = 0; i < raw.byteLength; i++) {
    if (raw[i] === 0x2f) {
      inSegment = false;
    } else if (!inSegment) {
      inSegment = true;
      depth++;
    }
  }
  return depth;
}

function deriveCanonicalLeaseKey(volumeId: VolumeId, uuidBytes: Uint8Array): Uint8Array {
  if (uuidBytes.byteLength !== 16) {
    throw new VfsErrnoError(Errno.EINVAL, "Volume UUID must be 16 bytes");
  }
  const hex = volumeId.replace(/-/g, "");
  if (hex.length === 32 && /^[0-9a-fA-F]{32}$/.test(hex)) {
    const parsed = parseUuidBytes(volumeId);
    if (!bytesEqual(parsed, uuidBytes)) {
      throw new VfsErrnoError(Errno.EINVAL, `Volume ${volumeId} uuidBytes mismatch`);
    }
  }
  return new Uint8Array(uuidBytes);
}

/**
 * Multi-volume ownership & mount coordinator (Spec Section 9.1–9.2):
 * - Serializes all ownership transitions (acquire / detach / drain) so concurrent calls never race.
 * - Deduplicates initial volumes and acquires exclusive leases in canonical unsigned UUID-byte order.
 * - Reserves handle admission strictly BEFORE acquiring storage locks.
 * - Installs mounts in caller namespace order with root `/` first; unwinds mounts (including on
 *   previously owned volumes) and newly acquired leases in reverse order on failure.
 * - Keeps lease & handle budget until strict unmount succeeds (zero active child mounts or live
 *   handles), syncs settled I/O, and preserves ownership records if detach or release fails.
 */
export class VolumeCoordinator {
  private readonly owned = new Map<VolumeId, OwnedVolumeRecord>();
  private readonly acquisitionOrder: VolumeId[] = [];
  private readonly drainedWatermarks = new Map<VolumeId, bigint>();
  private transitionChain: Promise<void> = Promise.resolve();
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
   * Deduplicate and acquire initial volume leases in canonical unsigned 16-byte UUID order
   * WITHOUT installing mounts yet, so the caller can install mixed tmpfs/diskfs/procfs/devfs
   * mounts in exact caller order (Spec §12). Unwinds leases in reverse order on failure.
   */
  acquireInitialLeases(
    specs: readonly PersistentVolumeSpec[],
    options: { readonly tryOnly?: boolean } = {},
  ): Promise<void> {
    return this.runTransition(() => this.acquireInitialLeasesLocked(specs, options));
  }

  /** Attach one mount for a volume whose lease was already acquired by `acquireInitialLeases()`. */
  attachAcquiredVolume(spec: PersistentVolumeSpec): Promise<MountInfo> {
    return this.runTransition(async () => {
      if (this.draining) throw new VfsErrnoError(Errno.EBUSY, "Runtime is draining");
      const rec = this.owned.get(spec.volumeId);
      if (!rec) {
        throw new VfsErrnoError(Errno.ENOENT, `Volume ${spec.volumeId} lease is not owned`);
      }
      const info = await this.engine.mount({
        at: spec.mountAt,
        driver: rec.lease.driver,
        type: "diskfs",
        readOnly: Boolean(spec.readOnly),
        noexec: Boolean(spec.noexec),
        nodev: Boolean(spec.nodev),
        createMountPoint: Boolean(spec.createMountPoint),
      });
      rec.mounts.set(info.id, { id: info.id, depth: mountPathDepth(spec.mountAt) });
      return info;
    });
  }

  /**
   * Unmount a single mount attachment by ID. If it belongs to an owned volume and is that
   * volume's final attachment, syncs settled state before driver release and releases the
   * physical lease + handle budget. Returns `true` if owned by this coordinator.
   */
  unmountMountById(mountId: MountId, options?: { readonly detach?: boolean }): Promise<boolean> {
    return this.runTransition(async () => {
      let ownerRec: OwnedVolumeRecord | undefined;
      for (const rec of this.owned.values()) {
        if (rec.mounts.has(mountId)) {
          ownerRec = rec;
          break;
        }
      }
      if (!ownerRec) return false;
      const isFinal = ownerRec.mounts.size === 1;
      await this.engine.unmount(mountId, {
        ...(options?.detach !== undefined ? { detach: options.detach } : {}),
        ...(isFinal
          ? {
              beforeDriverRelease: async () => {
                const wm = ownerRec.lease.syncBeforeRelease
                  ? await ownerRec.lease.syncBeforeRelease()
                  : 0n;
                ownerRec.syncedWatermark = wm;
              },
            }
          : {}),
      });
      ownerRec.mounts.delete(mountId);
      if (isFinal) {
        await this.releaseDetachedVolume(ownerRec.volumeId, ownerRec.syncedWatermark);
      }
      return true;
    });
  }

  /** Serialized boot-time multi-volume mount. */
  mountInitialVolumes(
    specs: readonly PersistentVolumeSpec[],
    options: { readonly tryOnly?: boolean } = {},
  ): Promise<readonly MountInfo[]> {
    return this.runTransition(() => this.mountInitialVolumesLocked(specs, options));
  }

  /** Serialized dynamic mount (strictly try-only when this runtime already owns >= 1 volume). */
  mountDynamicVolume(
    spec: PersistentVolumeSpec,
    options: { readonly waitIfEmpty?: boolean } = {},
  ): Promise<MountInfo> {
    return this.runTransition(async () => {
      const tryOnly = this.owned.size > 0 || !options.waitIfEmpty;
      const infos = await this.mountInitialVolumesLocked([spec], { tryOnly });
      return infos[0]!;
    });
  }

  /**
   * Strictly unmount all attachments for a volume, sync settled state, and release its physical lease.
   * Refuses with EBUSY (preserving ownership record & lease) if any child mount or handle is still live.
   */
  detachAndReleaseVolume(volumeId: VolumeId): Promise<bigint> {
    return this.runTransition(() => this.detachAndReleaseVolumeLocked(volumeId));
  }

  /**
   * Cooperative drain of all owned volumes (Spec §9.2):
   * Blocks new admissions, strictly unmounts all attachments deepest-child-first while syncing
   * each volume strictly BEFORE its final unmount releases the driver, then releases leases in
   * reverse acquisition order. Preserves ownership records and handle charges on any failure.
   */
  drainAndReleaseAll(): Promise<ReadonlyMap<VolumeId, bigint>> {
    return this.runTransition(async () => {
      this.draining = true;
      const allMounts: { readonly rec: OwnedVolumeRecord; readonly att: MountAttachment }[] = [];
      for (const rec of this.owned.values()) {
        for (const att of rec.mounts.values()) {
          allMounts.push({ rec, att });
        }
      }
      // Strictly unmount deepest child paths first; on a volume's final mount, run syncBeforeRelease
      // after detaching admissions and strictly BEFORE driver.release() closes the disk!
      allMounts.sort((a, b) => b.att.depth - a.att.depth);
      for (const item of allMounts) {
        const isFinalMountForVol = item.rec.mounts.size === 1;
        await this.engine.unmount(
          item.att.id,
          isFinalMountForVol
            ? {
                beforeDriverRelease: async () => {
                  const wm = item.rec.lease.syncBeforeRelease
                    ? await item.rec.lease.syncBeforeRelease()
                    : 0n;
                  item.rec.syncedWatermark = wm;
                  this.drainedWatermarks.set(item.rec.volumeId, wm);
                },
              }
            : undefined,
        );
        item.rec.mounts.delete(item.att.id);
      }

      const ids = this.acquisitionOrder.toReversed();
      for (const volumeId of ids) {
        const rec = this.owned.get(volumeId);
        const wm = await this.releaseDetachedVolume(volumeId, rec?.syncedWatermark);
        this.drainedWatermarks.set(volumeId, wm);
      }
      const completed = new Map(this.drainedWatermarks);
      this.drainedWatermarks.clear();
      return completed;
    });
  }

  private runTransition<T>(fn: () => Promise<T>): Promise<T> {
    const res = this.transitionChain.then(fn, fn);
    this.transitionChain = res.then(
      () => undefined,
      () => undefined,
    );
    return res;
  }

  private async acquireInitialLeasesLocked(
    specs: readonly PersistentVolumeSpec[],
    options: { readonly tryOnly?: boolean },
  ): Promise<void> {
    if (this.draining) throw new VfsErrnoError(Errno.EBUSY, "Runtime is draining");
    if (specs.length === 0) return;
    const newlyAcquired: OwnedVolumeRecord[] = [];
    let totalHandles = 0;
    try {
      totalHandles = await this.acquireCanonicalBatch(specs, options, newlyAcquired);
    } catch (err) {
      await this.rollbackPartialMount([], newlyAcquired, totalHandles);
      throw err;
    }
  }

  private async acquireCanonicalBatch(
    specs: readonly PersistentVolumeSpec[],
    options: { readonly tryOnly?: boolean },
    newlyAcquired: OwnedVolumeRecord[],
  ): Promise<number> {
    const mustTryOnly = Boolean(options.tryOnly) || this.owned.size > 0;
    const toAcquire = this.collectUniqueToAcquire(specs);
    let totalHandles = 0;
    for (const item of toAcquire) totalHandles += item.handles;
    if (totalHandles > 0) this.handleBudget?.reserve(totalHandles);
    try {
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
          mounts: new Map(),
          syncedWatermark: undefined,
        };
        newlyAcquired.push(rec);
        this.owned.set(item.volumeId, rec);
        this.acquisitionOrder.push(item.volumeId);
      }
      return totalHandles;
    } catch (err) {
      await this.rollbackPartialMount([], newlyAcquired, totalHandles);
      newlyAcquired.length = 0;
      throw err;
    }
  }

  private collectUniqueToAcquire(specs: readonly PersistentVolumeSpec[]): {
    readonly volumeId: VolumeId;
    readonly uuidBytes: Uint8Array;
    readOnly: boolean;
    handles: number;
  }[] {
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
      const canonicalBytes = deriveCanonicalLeaseKey(spec.volumeId, spec.uuidBytes);
      const prev = unique.get(spec.volumeId);
      if (!prev) {
        unique.set(spec.volumeId, {
          volumeId: spec.volumeId,
          uuidBytes: canonicalBytes,
          readOnly: Boolean(spec.readOnly),
          handles: Math.max(1, spec.estimatedHandles ?? 2),
        });
      } else {
        if (!bytesEqual(prev.uuidBytes, canonicalBytes)) {
          throw new VfsErrnoError(Errno.EINVAL, `Conflicting UUID bytes for ${spec.volumeId}`);
        }
        if (!spec.readOnly) prev.readOnly = false;
      }
    }
    return Array.from(unique.values())
      .filter((item) => !this.owned.has(item.volumeId))
      .sort(
        (a, b) => compareBytes(a.uuidBytes, b.uuidBytes) || a.volumeId.localeCompare(b.volumeId),
      );
  }

  private async mountInitialVolumesLocked(
    specs: readonly PersistentVolumeSpec[],
    options: { readonly tryOnly?: boolean },
  ): Promise<readonly MountInfo[]> {
    if (this.draining) throw new VfsErrnoError(Errno.EBUSY, "Runtime is draining");
    if (specs.length === 0) return [];
    const newlyAcquired: OwnedVolumeRecord[] = [];
    const addedMounts: { readonly rec: OwnedVolumeRecord; readonly mountId: MountId }[] = [];
    let totalHandles = 0;
    try {
      totalHandles = await this.acquireCanonicalBatch(specs, options, newlyAcquired);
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
        rec.mounts.set(info.id, { id: info.id, depth: mountPathDepth(spec.mountAt) });
        addedMounts.push({ rec, mountId: info.id });
        infos.push(info);
      }
      return infos;
    } catch (err) {
      await this.rollbackPartialMount(addedMounts, newlyAcquired, totalHandles);
      throw err;
    }
  }

  private async rollbackPartialMount(
    addedMounts: readonly { readonly rec: OwnedVolumeRecord; readonly mountId: MountId }[],
    newlyAcquired: readonly OwnedVolumeRecord[],
    totalHandles: number,
  ): Promise<void> {
    // Only remove mount records that ACTUALLY unmount cleanly; keep any busy mount & its lease live!
    for (let i = addedMounts.length - 1; i >= 0; i--) {
      const entry = addedMounts[i]!;
      try {
        await this.engine.unmount(entry.mountId);
        entry.rec.mounts.delete(entry.mountId);
      } catch {
        // Mount became busy before rollback could unwind it — retain attachment, lease & handle charge!
      }
    }
    let retainedHandles = 0;
    for (let i = newlyAcquired.length - 1; i >= 0; i--) {
      const rec = newlyAcquired[i]!;
      if (rec.mounts.size > 0) {
        retainedHandles += rec.reservedHandles;
        continue;
      }
      try {
        await rec.lease.releaseLease();
        this.owned.delete(rec.volumeId);
        const ordIdx = this.acquisitionOrder.lastIndexOf(rec.volumeId);
        if (ordIdx >= 0) this.acquisitionOrder.splice(ordIdx, 1);
      } catch {
        retainedHandles += rec.reservedHandles;
      }
    }
    const releasableHandles = totalHandles - retainedHandles;
    if (releasableHandles > 0) {
      this.handleBudget?.release(releasableHandles);
    }
  }

  private async detachAndReleaseVolumeLocked(volumeId: VolumeId): Promise<bigint> {
    const rec = this.owned.get(volumeId);
    if (!rec) throw new VfsErrnoError(Errno.ENOENT, `Volume ${volumeId} is not owned`);
    const attachments = Array.from(rec.mounts.values()).sort((a, b) => b.depth - a.depth);
    for (let i = 0; i < attachments.length; i++) {
      const att = attachments[i]!;
      const isLast = i === attachments.length - 1;
      await this.engine.unmount(
        att.id,
        isLast
          ? {
              beforeDriverRelease: async () => {
                rec.syncedWatermark = rec.lease.syncBeforeRelease
                  ? await rec.lease.syncBeforeRelease()
                  : 0n;
              },
            }
          : undefined,
      );
      rec.mounts.delete(att.id);
    }
    return this.releaseDetachedVolume(volumeId, rec.syncedWatermark);
  }

  private async releaseDetachedVolume(
    volumeId: VolumeId,
    alreadySyncedWatermark: bigint | undefined,
  ): Promise<bigint> {
    const rec = this.owned.get(volumeId);
    if (!rec) throw new VfsErrnoError(Errno.ENOENT, `Volume ${volumeId} is not owned`);
    if (rec.mounts.size > 0) {
      throw new VfsErrnoError(Errno.EBUSY, `Volume ${volumeId} still has mounted attachments`);
    }
    let watermark = alreadySyncedWatermark;
    if (watermark === undefined) {
      watermark = rec.lease.syncBeforeRelease ? await rec.lease.syncBeforeRelease() : 0n;
    }
    await rec.lease.releaseLease();
    this.owned.delete(volumeId);
    const ordIdx = this.acquisitionOrder.lastIndexOf(volumeId);
    if (ordIdx >= 0) this.acquisitionOrder.splice(ordIdx, 1);
    this.handleBudget?.release(rec.reservedHandles);
    return watermark;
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

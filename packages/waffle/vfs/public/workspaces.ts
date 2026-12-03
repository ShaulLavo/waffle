import type { ArchiveMetadata } from "../archive/format.js";
import { Errno, VfsErrnoError } from "../errno.js";
import { VfsEngine } from "../engine.js";
import {
  removeWorkspaceTombstoned,
  type TombstoneRemovalBackend,
  type WorkspaceCatalogSink,
} from "../ownership/removal.js";
import {
  DEFAULT_TAKEOVER_GRACE_MS,
  TakeoverCoordinator,
  TakeoverDeclinedError,
  type CoordinationChannel,
} from "../ownership/takeover.js";
import type { CommitReceipt, FilesystemDriver, InodeId, VolumeId } from "../types.js";
import { PublicRootedHandle } from "./handles.js";
import type {
  ArchiveLimits,
  OperationId,
  OperationReceipt,
  WorkspaceId,
  WorkspaceInfo,
  WorkspaceListing,
  WorkspaceMetadata,
  WorkspaceReadOptions,
  WorkspaceReleaseOptions,
  WorkspaceRemovalResult,
  WorkspaceSession,
  WorkspacesApi,
} from "./types.js";
import { checkedWorkspaceMetadata } from "./workspace-metadata.js";

/** Exclusive authority over one workspace's storage, held while it is open. */
export interface AcquiredVolumeLease {
  readonly volumeId: VolumeId;
  readonly driver: FilesystemDriver;
  /** Durable commit watermark, taken before a writable lease releases. */
  syncBeforeRelease?(): Promise<bigint>;
  /** Release the underlying exclusive authority (closes extents first, meta last). */
  releaseLease(): Promise<void>;
}

export interface VolumeLeaseProvider {
  acquire(
    volumeId: VolumeId,
    options: { readonly tryOnly: boolean; readonly readOnly: boolean },
  ): Promise<AcquiredVolumeLease>;
}

export interface WorkspaceCatalogStore extends WorkspaceCatalogSink {
  /** Issue and format a workspace whose record starts at `metadataVersion` 1. */
  createRecord(name: string, metadata: WorkspaceMetadata): Promise<WorkspaceInfo>;
  /**
   * Replace `id`'s published record with `change(record)` in one atomic step, and return it.
   * Fails ENOENT when `id` is not published; a throwing `change` writes nothing.
   */
  updateRecord(
    id: WorkspaceId,
    change: (info: WorkspaceInfo) => WorkspaceInfo,
  ): Promise<WorkspaceInfo>;
  createDraftRecord(name: string): Promise<WorkspaceInfo>;
  listRecords(): Promise<readonly WorkspaceInfo[]>;
  getRecord(id: WorkspaceId): Promise<WorkspaceInfo | undefined>;
  publishImportedRecord(info: WorkspaceInfo): Promise<void>;
  deleteDraftRecord(id: WorkspaceId): Promise<void>;
}

/** How `requestTakeover` reaches other owners and sees a workspace freed. */
export interface WorkspaceTakeoverDeps {
  readonly channel: CoordinationChannel;
  /**
   * Resolves when no owner holds `id`'s exclusive lock, failing EBUSY otherwise. Opens no
   * storage: the owner may hold the workspace on a backend this API never opens.
   */
  probeFree(id: WorkspaceId): Promise<void>;
}

export interface WorkspacesBackendDeps {
  readonly catalog: WorkspaceCatalogStore;
  readonly leaseProvider: VolumeLeaseProvider;
  /**
   * The workspaces other owners hold now, read without taking anything. Without it, `list()`
   * and `inspect()` report every workspace as not open elsewhere.
   */
  readonly heldElsewhere?: () => Promise<ReadonlySet<WorkspaceId>>;
  readonly takeover?: WorkspaceTakeoverDeps;
  readonly removalBackend?: TombstoneRemovalBackend;
  readonly restoreMetadata?: (
    lease: AcquiredVolumeLease,
    inode: InodeId,
    metadata: ArchiveMetadata,
  ) => Promise<void>;
}

/**
 * Create the standalone `@waffle-os/runtime/workspaces` API surface (Spec §12).
 * - `list()` and `inspect(id)` read the catalog, and who holds each workspace only when asked for
 *   `liveness`. They never open disk handles or take a lease.
 * - `open(id)` reuses the same engine under the exclusive volume lease and honors `signal`.
 * - `export()` and `import()` dynamically load `../archive/index.js` on demand, release leases
 *   on every failure path, spill paged maps to driver-backed unlinked storage, and clean up
 *   abandoned drafts durably.
 */
export function createWorkspacesApi(deps: WorkspacesBackendDeps): WorkspacesApi {
  const ownerId = Symbol("waffle-workspaces");

  const acquireWithSignal = async (
    volumeId: WorkspaceId,
    options: {
      readonly tryOnly: boolean;
      readonly readOnly: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<AcquiredVolumeLease> => {
    const signal = options.signal;
    if (signal?.aborted) throw new VfsErrnoError(Errno.EINTR, "Workspace open aborted");
    const acquirePromise = deps.leaseProvider.acquire(volumeId, {
      tryOnly: options.tryOnly,
      readOnly: options.readOnly,
    });
    if (!signal) return acquirePromise;

    let aborted = false;
    return new Promise<AcquiredVolumeLease>((resolve, reject) => {
      const onAbort = (): void => {
        aborted = true;
        reject(new VfsErrnoError(Errno.EINTR, "Workspace open aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      acquirePromise.then(
        (lease) => {
          signal.removeEventListener("abort", onAbort);
          if (aborted) {
            void lease.releaseLease().catch(() => undefined);
            return;
          }
          resolve(lease);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          if (!aborted) reject(err);
        },
      );
    });
  };

  const openInternalSession = async (
    info: WorkspaceInfo,
    options: {
      readonly writable?: boolean;
      readonly onBusy?: "error" | "wait";
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly lease: AcquiredVolumeLease;
    readonly engine: VfsEngine;
    readonly rooted: PublicRootedHandle;
    readonly receipts: Map<OperationId, OperationReceipt>;
    readonly close: () => Promise<void>;
  }> => {
    const readOnly = options.writable === false;
    const tryOnly = options.onBusy !== "wait";
    const lease = await acquireWithSignal(info.id, {
      tryOnly,
      readOnly,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const engine = new VfsEngine();
    const receipts = new Map<OperationId, OperationReceipt>();
    let closed = false;

    try {
      await engine.mount({ at: "/", driver: lease.driver, readOnly });
      const inner = await engine.openRoot("/");
      const rooted = new PublicRootedHandle(ownerId, engine, inner, lease.driver, receipts);
      const close = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        try {
          await rooted.close();
          if (!readOnly && lease.syncBeforeRelease) {
            await lease.syncBeforeRelease();
          }
          await engine.unmount(inner.mountId, { detach: true });
        } finally {
          await lease.releaseLease();
        }
      };
      return { lease, engine, rooted, receipts, close };
    } catch (err) {
      await lease.releaseLease();
      throw err;
    }
  };

  /** No owner answered: the volume was already free, so read its last commit under a lease. */
  const commitOfIdleVolume = async (id: WorkspaceId): Promise<CommitReceipt> => {
    const lease = await deps.leaseProvider.acquire(id, { tryOnly: true, readOnly: false });
    try {
      const synced = await lease.driver.sync(0n);
      if (synced.kind === "durable") return synced;
      const commit = lease.syncBeforeRelease ? await lease.syncBeforeRelease() : 0n;
      return { kind: "durable", volume: id, commit, throughMutation: commit };
    } finally {
      await lease.releaseLease();
    }
  };

  const cleanupDraftVolume = (draftId: WorkspaceId): Promise<void> =>
    removeDraftVolume(deps, draftId);

  const heldElsewhere = (): Promise<ReadonlySet<WorkspaceId>> =>
    deps.heldElsewhere?.() ?? Promise.resolve(new Set());

  return {
    async create(options: {
      readonly name: string;
      readonly metadata?: WorkspaceMetadata;
    }): Promise<WorkspaceInfo> {
      if (options.name.trim().length === 0) {
        throw new VfsErrnoError(Errno.EINVAL, "Workspace name must be non-empty");
      }
      return deps.catalog.createRecord(
        options.name,
        // Only an omitted bag defaults; `null` is not a JSON object and fails EINVAL.
        checkedWorkspaceMetadata(options.metadata === undefined ? {} : options.metadata),
      );
    },

    // Lock state is read only when the caller asks, and only once there is a workspace to report
    // on: a lock query can disturb other pages (Chromium evicts lock holders from the
    // back/forward cache), so a plain read, an empty catalog and a missing id never ask.
    async list(options?: WorkspaceReadOptions): Promise<readonly WorkspaceListing[]> {
      const records = await deps.catalog.listRecords();
      if (!options?.liveness || records.length === 0) return records;
      const held = await heldElsewhere();
      return records.map((info) => ({ ...info, openElsewhere: held.has(info.id) }));
    },

    async inspect(id: WorkspaceId, options?: WorkspaceReadOptions): Promise<WorkspaceListing> {
      const record = await deps.catalog.getRecord(id);
      if (!record) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`);
      if (!options?.liveness) return record;
      return { ...record, openElsewhere: (await heldElsewhere()).has(id) };
    },

    async setMetadata(
      id: WorkspaceId,
      metadata: WorkspaceMetadata,
      options?: { readonly ifVersion?: number },
    ): Promise<WorkspaceInfo> {
      const checked = checkedWorkspaceMetadata(metadata);
      const ifVersion = options?.ifVersion;
      return deps.catalog.updateRecord(id, (info) => {
        if (ifVersion !== undefined && ifVersion !== info.metadataVersion) {
          throw new VfsErrnoError(
            Errno.ESTALE,
            `Workspace ${id} metadata is at version ${info.metadataVersion}, not ${ifVersion}`,
          );
        }
        return { ...info, metadata: checked, metadataVersion: info.metadataVersion + 1 };
      });
    },

    async open(
      id: WorkspaceId,
      options?: WorkspaceReleaseOptions & {
        readonly writable?: boolean;
        readonly onBusy?: "error" | "wait";
        readonly signal?: AbortSignal;
      },
    ): Promise<WorkspaceSession> {
      if (options?.signal?.aborted) {
        throw new VfsErrnoError(Errno.EINTR, "Workspace open aborted");
      }
      const info = await deps.catalog.getRecord(id);
      if (!info) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`);
      const session = await openInternalSession(info, {
        ...(options?.writable !== undefined ? { writable: options.writable } : {}),
        ...(options?.onBusy !== undefined ? { onBusy: options.onBusy } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      });
      return {
        filesystem: session.rooted,
        info,
        volume: info.id,
        reconcile: (operation) => session.rooted.reconcile(operation),
        close: session.close,
      };
    },

    async requestTakeover(
      id: WorkspaceId,
      options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
    ): Promise<
      | { readonly status: "released"; readonly lastCommit: CommitReceipt }
      | { readonly status: "busy"; readonly reason: "unresponsive" | "flush-failed" | "declined" }
    > {
      const takeover = deps.takeover;
      if (!takeover) return { status: "busy", reason: "unresponsive" };
      const graceMs = options?.timeoutMs ?? DEFAULT_TAKEOVER_GRACE_MS;
      const coordinator = new TakeoverCoordinator(takeover.channel);
      const probe = async (): Promise<void> => {
        if (options?.signal?.aborted) throw new VfsErrnoError(Errno.EINTR, "Takeover aborted");
        await takeover.probeFree(id);
      };
      try {
        const { released } = await coordinator.requestRelease(
          id,
          `ws-takeover-${Date.now()}`,
          probe,
          { graceMs },
        );
        return { status: "released", lastCommit: released ?? (await commitOfIdleVolume(id)) };
      } catch (err) {
        if (err instanceof TakeoverDeclinedError) {
          return { status: "busy", reason: err.reason };
        }
        if (err instanceof VfsErrnoError && err.errno === Errno.EINTR) throw err;
        return { status: "busy", reason: "unresponsive" };
      } finally {
        coordinator.close();
      }
    },

    async remove(
      id: WorkspaceId,
      options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
    ): Promise<WorkspaceRemovalResult> {
      if (options?.signal?.aborted) {
        throw new VfsErrnoError(Errno.EINTR, "Workspace removal aborted");
      }
      if (
        options?.timeoutMs !== undefined &&
        (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0)
      ) {
        throw new VfsErrnoError(
          Errno.EINVAL,
          "Workspace removal timeoutMs must be a non-negative finite number",
        );
      }
      if (!deps.removalBackend) {
        throw new VfsErrnoError(Errno.ENOTSUP, "Workspace removal backend is not configured");
      }
      const result = await removeWorkspaceTombstoned(id, deps.removalBackend, {
        catalog: deps.catalog,
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
      if (result.state === "queued") {
        return { status: "queued", settled: result.settled! };
      }
      return { status: "deleted" };
    },

    export(
      id: WorkspaceId,
      options?: { readonly signal?: AbortSignal; readonly limits?: Partial<ArchiveLimits> },
    ): ReadableStream<Uint8Array> {
      return exportWorkspaceStream(deps, id, options);
    },

    async import(
      source: ReadableStream<Uint8Array>,
      options: {
        readonly name: string;
        readonly signal?: AbortSignal;
        readonly limits?: Partial<ArchiveLimits>;
      },
    ): Promise<WorkspaceInfo> {
      const draft = await deps.catalog.createDraftRecord(options.name);
      let lease: AcquiredVolumeLease | undefined;
      let importCommitted = false;
      try {
        const { DriverFileSpillBacking, importWorkspaceArchive } =
          await import("../archive/index.js");
        lease = await acquireWithSignal(draft.id, {
          tryOnly: true,
          readOnly: false,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        const activeLease = lease;
        const inodeSpill = new DriverFileSpillBacking(activeLease.driver);
        const metaSpill = new DriverFileSpillBacking(activeLease.driver);
        await importWorkspaceArchive(
          source,
          {
            driver: activeLease.driver,
            ...(deps.restoreMetadata
              ? {
                  restoreMetadata: (ino, meta) => deps.restoreMetadata!(activeLease, ino, meta),
                }
              : {}),
            commitDurable: async () => {
              const res = await activeLease.driver.sync(0n);
              if (res.kind !== "durable") {
                throw new VfsErrnoError(
                  Errno.EIO,
                  "Workspace import target did not produce a durable commit receipt",
                );
              }
              return res;
            },
            abortCleanup: async () => {
              // Draft teardown runs in the outer catch AFTER releasing the lease.
            },
          },
          {
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
            ...(options.limits !== undefined ? { limits: options.limits } : {}),
            inodeMapBacking: inodeSpill,
            metadataLogBacking: metaSpill,
          },
        );
        await deps.catalog.publishImportedRecord(draft);
        importCommitted = true;
        return draft;
      } catch (err) {
        if (lease) {
          const toRelease = lease;
          lease = undefined;
          await toRelease.releaseLease().catch(() => undefined);
        }
        await cleanupDraftVolume(draft.id);
        throw err;
      } finally {
        if (lease && importCommitted) {
          await lease.releaseLease();
        }
      }
    },
  };
}

type ArchiveModule = typeof import("../archive/index.js");

async function removeDraftVolume(deps: WorkspacesBackendDeps, draftId: WorkspaceId): Promise<void> {
  if (!deps.removalBackend) {
    await deps.catalog.deleteDraftRecord(draftId);
    return;
  }
  try {
    const removed = await removeWorkspaceTombstoned(draftId, deps.removalBackend, {
      catalog: deps.catalog,
    });
    if (removed.state === "queued") {
      // Remove the draft catalog row once the queued native deletion settles.
      void removed.settled
        ?.then(() => deps.catalog.deleteDraftRecord(draftId))
        .catch(() => undefined);
      return;
    }
  } catch {
    // Best-effort durable cleanup if volume was never initialized
  }
  await deps.catalog.deleteDraftRecord(draftId);
}

interface ExportStreamState {
  reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  release: (() => Promise<void>) | undefined;
  pulling: boolean;
  abandoning: Promise<void> | undefined;
}

function exportAborted(archive: ArchiveModule): Error {
  return new archive.ArchiveError("ABORTED", "Archive export aborted");
}

async function releaseExportLease(state: ExportStreamState): Promise<void> {
  const release = state.release;
  state.release = undefined;
  if (release) await release();
}

async function closeAbandonedExport(
  state: ExportStreamState,
  controller: ReadableStreamDefaultController<Uint8Array>,
  reason: Error,
): Promise<void> {
  try {
    // Joins any page read already started, which releases its pinned revision.
    await state.reader?.cancel(reason);
  } finally {
    await releaseExportLease(state);
    controller.error(reason);
  }
}

/**
 * Abandon an export that is not mid-pull: close the archive, drop the lease, then error the
 * stream, so a consumer never observes the abort while the workspace is still held.
 */
function abandonExport(
  state: ExportStreamState,
  controller: ReadableStreamDefaultController<Uint8Array>,
  reason: Error,
): Promise<void> {
  if (state.abandoning) return state.abandoning;
  if (!state.release || state.pulling) return Promise.resolve();
  state.abandoning = closeAbandonedExport(state, controller, reason);
  return state.abandoning;
}

/**
 * Stream one workspace as a `WAFDA001` archive under the exclusive volume lease. The lease is
 * never taken for a pre-aborted signal, and an abort while the consumer is idle releases it
 * without waiting for another pull.
 */
function exportWorkspaceStream(
  deps: WorkspacesBackendDeps,
  id: WorkspaceId,
  options: { readonly signal?: AbortSignal; readonly limits?: Partial<ArchiveLimits> } = {},
): ReadableStream<Uint8Array> {
  const signal = options.signal;
  const state: ExportStreamState = {
    reader: undefined,
    release: undefined,
    pulling: false,
    abandoning: undefined,
  };
  let archive: ArchiveModule | undefined;

  return new ReadableStream<Uint8Array>(
    {
      async start(controller) {
        const info = await deps.catalog.getRecord(id);
        if (!info) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`);
        const loaded = await import("../archive/index.js");
        archive = loaded;
        // Validate archive limits and cancellation BEFORE acquiring the exclusive lease.
        loaded.resolveArchiveLimits(options.limits);
        if (signal?.aborted) throw exportAborted(loaded);
        const lease = await deps.leaseProvider.acquire(id, { tryOnly: true, readOnly: true });
        state.release = () => lease.releaseLease();
        try {
          if (signal?.aborted) throw exportAborted(loaded);
          const commit = lease.syncBeforeRelease ? await lease.syncBeforeRelease() : 0n;
          const stream = loaded.exportWorkspaceArchive(
            { driver: lease.driver, sourceUuid: info.id, commit },
            options,
          );
          state.reader = stream.getReader();
        } catch (err) {
          await releaseExportLease(state);
          throw err;
        }
        if (!signal) return;
        const onAbort = (): void => void abandonExport(state, controller, exportAborted(loaded));
        signal.addEventListener("abort", onAbort, { once: true });
        const release = state.release;
        state.release = async () => {
          signal.removeEventListener("abort", onAbort);
          await release();
        };
      },
      async pull(controller) {
        if (state.abandoning) return state.abandoning;
        if (!state.reader) return;
        state.pulling = true;
        try {
          const next = await state.reader.read();
          if (next.done) {
            // Hand the workspace back before the consumer can observe the end of the archive.
            await releaseExportLease(state);
            controller.close();
            return;
          }
          controller.enqueue(next.value);
        } catch (err) {
          await releaseExportLease(state);
          throw err;
        } finally {
          state.pulling = false;
        }
        if (signal?.aborted && archive)
          await abandonExport(state, controller, exportAborted(archive));
      },
      async cancel() {
        try {
          await state.reader?.cancel();
        } finally {
          await releaseExportLease(state);
        }
      },
    },
    { highWaterMark: 1 },
  );
}

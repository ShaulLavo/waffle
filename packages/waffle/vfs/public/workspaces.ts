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
import type { AcquiredVolumeLease, VolumeLeaseProvider } from "../ownership/volume-coordinator.js";
import type { CommitReceipt, InodeId } from "../types.js";
import { PublicRootedHandle } from "./handles.js";
import type {
  ArchiveLimits,
  OperationId,
  OperationReceipt,
  WorkspaceId,
  WorkspaceInfo,
  WorkspaceSession,
  WorkspacesApi,
} from "./types.js";

export interface WorkspaceCatalogStore extends WorkspaceCatalogSink {
  createRecord(name: string): Promise<WorkspaceInfo>;
  createDraftRecord(name: string): Promise<WorkspaceInfo>;
  listRecords(): Promise<readonly WorkspaceInfo[]>;
  getRecord(id: WorkspaceId): Promise<WorkspaceInfo | undefined>;
  publishImportedRecord(info: WorkspaceInfo): Promise<void>;
  deleteDraftRecord(id: WorkspaceId): Promise<void>;
}

export interface WorkspacesBackendDeps {
  readonly catalog: WorkspaceCatalogStore;
  readonly leaseProvider: VolumeLeaseProvider;
  readonly coordinationChannel?: CoordinationChannel;
  readonly removalBackend?: TombstoneRemovalBackend;
  readonly restoreMetadata?: (
    lease: AcquiredVolumeLease,
    inode: InodeId,
    metadata: ArchiveMetadata,
  ) => Promise<void>;
}

/**
 * Create the standalone `@waffle-os/runtime/workspaces` API surface (Spec §12).
 * - `list()` and `inspect(id)` are catalog-only and never open disk handles.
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

  const cleanupDraftVolume = async (draftId: WorkspaceId): Promise<void> => {
    if (deps.removalBackend) {
      try {
        await removeWorkspaceTombstoned(draftId, deps.removalBackend, { catalog: deps.catalog });
      } catch {
        // Best-effort durable cleanup if volume was never initialized
      }
    }
    await deps.catalog.deleteDraftRecord(draftId);
  };

  return {
    create(options: { readonly name: string }): Promise<WorkspaceInfo> {
      if (options.name.trim().length === 0) {
        return Promise.reject(new VfsErrnoError(Errno.EINVAL, "Workspace name must be non-empty"));
      }
      return deps.catalog.createRecord(options.name);
    },

    list(): Promise<readonly WorkspaceInfo[]> {
      return deps.catalog.listRecords();
    },

    async inspect(id: WorkspaceId): Promise<WorkspaceInfo> {
      const record = await deps.catalog.getRecord(id);
      if (!record) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`);
      return record;
    },

    async open(
      id: WorkspaceId,
      options?: {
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
      | { readonly status: "busy"; readonly reason: "unresponsive" | "flush-failed" }
    > {
      if (!deps.coordinationChannel) {
        return { status: "busy", reason: "unresponsive" };
      }
      const graceMs = options?.timeoutMs ?? DEFAULT_TAKEOVER_GRACE_MS;
      const coordinator = new TakeoverCoordinator(deps.coordinationChannel);
      try {
        const result = await coordinator.acquireWithTakeover(
          id,
          `ws-takeover-${Date.now()}`,
          async () => {
            if (options?.signal?.aborted) {
              throw new VfsErrnoError(Errno.EINTR, "Takeover aborted");
            }
            const lease = await deps.leaseProvider.acquire(id, { tryOnly: true, readOnly: false });
            try {
              const syncRes = await lease.driver.sync(0n);
              if (syncRes.kind === "durable") return syncRes;
              const commit = lease.syncBeforeRelease ? await lease.syncBeforeRelease() : 0n;
              return {
                kind: "durable",
                volume: id,
                commit,
                throughMutation: commit,
              } as CommitReceipt;
            } finally {
              await lease.releaseLease();
            }
          },
          { graceMs },
        );
        const receipt =
          result.previousWatermark !== undefined
            ? {
                kind: "durable" as const,
                volume: id,
                commit: result.previousWatermark,
                throughMutation: result.acquired.throughMutation,
              }
            : result.acquired;
        return { status: "released", lastCommit: receipt };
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

    async remove(id: WorkspaceId, options?: { readonly signal?: AbortSignal }): Promise<void> {
      if (options?.signal?.aborted) {
        throw new VfsErrnoError(Errno.EINTR, "Workspace removal aborted");
      }
      if (!deps.removalBackend) {
        throw new VfsErrnoError(Errno.ENOTSUP, "Workspace removal backend is not configured");
      }
      await removeWorkspaceTombstoned(id, deps.removalBackend, { catalog: deps.catalog });
    },

    export(
      id: WorkspaceId,
      options?: { readonly signal?: AbortSignal; readonly limits?: Partial<ArchiveLimits> },
    ): ReadableStream<Uint8Array> {
      let innerReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let releaseLease: (() => Promise<void>) | undefined;

      const releaseOnce = async (): Promise<void> => {
        const fn = releaseLease;
        releaseLease = undefined;
        if (fn) await fn();
      };

      return new ReadableStream<Uint8Array>(
        {
          async start() {
            const info = await deps.catalog.getRecord(id);
            if (!info) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`);
            const { exportWorkspaceArchive, resolveArchiveLimits } =
              await import("../archive/index.js");
            // Validate archive limits BEFORE acquiring the exclusive lease!
            resolveArchiveLimits(options?.limits);
            const lease = await deps.leaseProvider.acquire(id, { tryOnly: true, readOnly: true });
            releaseLease = () => lease.releaseLease();
            try {
              const commit = lease.syncBeforeRelease ? await lease.syncBeforeRelease() : 0n;
              const stream = exportWorkspaceArchive(
                { driver: lease.driver, sourceUuid: info.id, commit },
                options,
              );
              innerReader = stream.getReader();
            } catch (err) {
              await releaseOnce();
              throw err;
            }
          },
          async pull(controller) {
            if (!innerReader) return;
            try {
              const next = await innerReader.read();
              if (next.done) {
                controller.close();
                await releaseOnce();
                return;
              }
              controller.enqueue(next.value);
            } catch (err) {
              await releaseOnce();
              throw err;
            }
          },
          async cancel() {
            try {
              await innerReader?.cancel();
            } finally {
              await releaseOnce();
            }
          },
        },
        { highWaterMark: 1 },
      );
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

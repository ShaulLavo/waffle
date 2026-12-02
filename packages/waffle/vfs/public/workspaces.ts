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
  type CoordinationChannel,
} from "../ownership/takeover.js";
import type { AcquiredVolumeLease, VolumeLeaseProvider } from "../ownership/volume-coordinator.js";
import type { ArchiveMetadata } from "../archive/format.js";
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
 * - `open(id)` reuses the same engine under the exclusive volume lease.
 * - `export()` and `import()` dynamically load `../archive/index.js` on demand.
 */
export function createWorkspacesApi(deps: WorkspacesBackendDeps): WorkspacesApi {
  const ownerId = Symbol("waffle-workspaces");

  const openInternalSession = async (
    info: WorkspaceInfo,
    options: { readonly writable?: boolean; readonly onBusy?: "error" | "wait" },
  ): Promise<{
    readonly lease: AcquiredVolumeLease;
    readonly engine: VfsEngine;
    readonly rooted: PublicRootedHandle;
    readonly receipts: Map<OperationId, OperationReceipt>;
    readonly close: () => Promise<void>;
  }> => {
    const readOnly = options.writable === false;
    const tryOnly = options.onBusy !== "wait";
    const lease = await deps.leaseProvider.acquire(info.id, { tryOnly, readOnly });
    const engine = new VfsEngine();
    const receipts = new Map<OperationId, OperationReceipt>();
    let closed = false;

    try {
      await engine.mount({ at: "/", driver: lease.driver, readOnly });
      const inner = await engine.openRoot("/");
      const rooted = new PublicRootedHandle(ownerId, engine, inner, lease.driver, receipts, "/");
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
            let commit = 0n;
            try {
              if (lease.syncBeforeRelease) commit = await lease.syncBeforeRelease();
            } finally {
              await lease.releaseLease();
            }
            return commit;
          },
          { graceMs },
        );
        const commit = result.previousWatermark ?? result.acquired;
        return {
          status: "released",
          lastCommit: {
            kind: "durable",
            volume: id,
            commit,
            throughMutation: commit,
          },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        const reason = msg.includes("flush") ? "flush-failed" : "unresponsive";
        return { status: "busy", reason };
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

      return new ReadableStream<Uint8Array>({
        async start() {
          const info = await deps.catalog.getRecord(id);
          if (!info) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`);
          const lease = await deps.leaseProvider.acquire(id, { tryOnly: true, readOnly: true });
          releaseLease = () => lease.releaseLease();
          const { exportWorkspaceArchive } = await import("../archive/index.js");
          const commit = lease.syncBeforeRelease ? await lease.syncBeforeRelease() : 0n;
          const stream = exportWorkspaceArchive(
            { driver: lease.driver, sourceUuid: info.id, commit },
            options,
          );
          innerReader = stream.getReader();
        },
        async pull(controller) {
          if (!innerReader) return;
          try {
            const next = await innerReader.read();
            if (next.done) {
              controller.close();
              await releaseLease?.();
              releaseLease = undefined;
              return;
            }
            controller.enqueue(next.value);
          } catch (err) {
            await releaseLease?.();
            releaseLease = undefined;
            throw err;
          }
        },
        async cancel() {
          try {
            await innerReader?.cancel();
          } finally {
            await releaseLease?.();
            releaseLease = undefined;
          }
        },
      });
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
      const lease = await deps.leaseProvider.acquire(draft.id, { tryOnly: true, readOnly: false });
      try {
        const { importWorkspaceArchive } = await import("../archive/index.js");
        await importWorkspaceArchive(
          source,
          {
            driver: lease.driver,
            ...(deps.restoreMetadata
              ? {
                  restoreMetadata: (ino, meta) => deps.restoreMetadata!(lease, ino, meta),
                }
              : {}),
            commitDurable: async () => {
              const res = await lease.driver.sync(0n);
              if (res.kind === "durable") return res;
              const commit = lease.syncBeforeRelease ? await lease.syncBeforeRelease() : 1n;
              return {
                kind: "durable",
                volume: draft.id,
                commit,
                throughMutation: commit,
              };
            },
            abortCleanup: async () => {
              await deps.catalog.deleteDraftRecord(draft.id);
            },
          },
          {
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
            ...(options.limits !== undefined ? { limits: options.limits } : {}),
          },
        );
        await deps.catalog.publishImportedRecord(draft);
        return draft;
      } finally {
        await lease.releaseLease();
      }
    },
  };
}

import type { ArchiveMetadata } from "../archive/format.js";
import { WorkspaceBusy } from "../diskfs/workspace-lock.js";
import { Errno, VfsErrnoError } from "../errno.js";
import {
  removeWorkspaceTombstoned,
  type RemovalResult,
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
import type {
  ArchiveLimits,
  WorkspaceId,
  WorkspaceInfo,
  WorkspaceListing,
  WorkspaceMetadata,
  WorkspaceReadOptions,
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
  /** `signal` withdraws a lease request still waiting for the volume, such as a queued lock. */
  acquire(
    volumeId: VolumeId,
    options: {
      readonly tryOnly: boolean;
      readonly readOnly: boolean;
      readonly signal?: AbortSignal;
    },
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
  /** The published records, and the unfinished removals the same read found. */
  listRecords(): Promise<WorkspaceCatalogListing>;
  getRecord(id: WorkspaceId): Promise<WorkspaceInfo | undefined>;
  publishImportedRecord(info: WorkspaceInfo): Promise<void>;
  deleteDraftRecord(id: WorkspaceId): Promise<void>;
}

/** One read of the catalog. */
export interface WorkspaceCatalogListing {
  readonly records: readonly WorkspaceInfo[];
  /**
   * Ids whose removal started and never finished, for example one still queued when its page
   * closed. They are hidden from `records`, so only this read can find them.
   */
  readonly pendingRemovals: readonly WorkspaceId[];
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

const OPEN_ABORTED = "Workspace open aborted";

export type WorkspaceOpenOptions = NonNullable<Parameters<WorkspacesApi["open"]>[1]>;

/**
 * Read every open option but `signal` exactly once into a plain object, given the `signal` the
 * caller already read. A getter can then neither change an option partway through an open nor
 * throw after work has begun.
 */
function readOpenOptions(
  options: WorkspaceOpenOptions,
  signal: AbortSignal | undefined,
): WorkspaceOpenOptions {
  const { writable, onBusy, onReleaseRequest, releaseTimeoutMs } = options;
  return {
    ...(writable === undefined ? {} : { writable }),
    ...(onBusy === undefined ? {} : { onBusy }),
    ...(signal === undefined ? {} : { signal }),
    ...(onReleaseRequest === undefined ? {} : { onReleaseRequest }),
    ...(releaseTimeoutMs === undefined ? {} : { releaseTimeoutMs }),
  };
}

/**
 * Run `open` over the caller's options, each read once before any work starts. `signal` is read
 * and checked first: anything but an `AbortSignal` rejects with a TypeError and is never touched
 * again, and an option getter that throws still gives way to an abort that already fired. Every
 * outcome settles through `settleOpen`, and nothing throws synchronously.
 */
export function startOpen(
  options: WorkspaceOpenOptions | undefined,
  open: (options: WorkspaceOpenOptions) => Promise<WorkspaceSession>,
): Promise<WorkspaceSession> {
  let signal: AbortSignal | undefined;
  try {
    signal = checkedSignal(options?.signal);
  } catch (error) {
    return Promise.reject(error as Error);
  }
  let opening: Promise<WorkspaceSession>;
  try {
    const read = options === undefined ? {} : readOpenOptions(options, signal);
    opening = open(read);
  } catch (error) {
    opening = Promise.reject(error as Error);
  }
  return settleOpen(opening, signal);
}

function checkedSignal(signal: unknown): AbortSignal | undefined {
  if (signal === undefined || signal instanceof AbortSignal) return signal;
  throw new TypeError("Workspace open option `signal` must be an AbortSignal");
}

/**
 * Run a cleanup nobody waits on. A synchronous throw and a rejection are both swallowed: the
 * caller has already settled, so neither may surface as an unhandled rejection.
 */
function quietly(cleanup: () => Promise<unknown>): void {
  try {
    void Promise.resolve(cleanup()).catch(() => undefined);
  } catch {
    // The caller has settled; a failed cleanup has no one left to report to.
  }
}

export function closeAbandonedSession(session: WorkspaceSession): void {
  quietly(() => session.close());
}

function releaseAbandonedLease(lease: AcquiredVolumeLease): void {
  quietly(() => lease.releaseLease());
}

/**
 * Settle a workspace open for its caller. While `signal` has aborted before this settles, the
 * caller gets EINTR whatever the open did: an opened session is closed, and a failure that raced
 * the abort (a missing record, a failed read) gives way to it. An abort after this settles is
 * the caller's to handle on the session it holds.
 */
async function settleOpen(
  opening: Promise<WorkspaceSession>,
  signal: AbortSignal | undefined,
): Promise<WorkspaceSession> {
  let session: WorkspaceSession;
  try {
    session = await opening;
  } catch (error) {
    if (signal?.aborted) throw new VfsErrnoError(Errno.EINTR, OPEN_ABORTED);
    throw error;
  }
  if (!signal?.aborted) return session;
  closeAbandonedSession(session);
  throw new VfsErrnoError(Errno.EINTR, OPEN_ABORTED);
}

/**
 * Settle with `work`, or reject EINTR as soon as `signal` aborts. A value that arrives after the
 * abort goes to `discard`, so nothing `work` acquired outlives the cancelled caller.
 *
 * `signal.aborted` is the only evidence of an abort. The listener sits on a signal derived with
 * `AbortSignal.any`, which the platform aborts after the caller's signal whatever its other
 * listeners do (`stopImmediatePropagation` cannot hide it), and a synthetic `abort` event
 * dispatched on the caller's signal never reaches it.
 */
function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  message: string,
  discard?: (late: T) => void,
): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const cancel = (): void => reject(new VfsErrnoError(Errno.EINTR, message));
    if (signal.aborted) cancel();
    const watched = AbortSignal.any([signal]);
    const onAbort = (): void => {
      if (signal.aborted) cancel();
    };
    watched.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        watched.removeEventListener("abort", onAbort);
        if (!signal.aborted) {
          resolve(value);
          return;
        }
        discardQuietly(discard, value);
        cancel();
      },
      (error: unknown) => {
        watched.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Hand a value that arrived after the abort to `discard`; a throwing discard stays contained. */
function discardQuietly<T>(discard: ((late: T) => void) | undefined, value: T): void {
  try {
    discard?.(value);
  } catch {
    // The caller already has EINTR; nothing is left to report a failed discard to.
  }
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
    if (options.signal?.aborted) throw new VfsErrnoError(Errno.EINTR, OPEN_ABORTED);
    const acquirePromise = deps.leaseProvider.acquire(volumeId, options);
    return untilAborted(acquirePromise, options.signal, OPEN_ABORTED, releaseAbandonedLease);
  };

  /** Every step of open() but its settlement, which `settleOpen` owns. */
  const openWorkspace = async (
    id: WorkspaceId,
    options: WorkspaceOpenOptions,
  ): Promise<WorkspaceSession> => {
    const signal = options?.signal;
    if (signal?.aborted) throw new VfsErrnoError(Errno.EINTR, OPEN_ABORTED);
    const info = await untilAborted(deps.catalog.getRecord(id), signal, OPEN_ABORTED);
    if (!info) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`);
    const { openWorkspaceSession } = await untilAborted(
      import("./workspace-session.js"),
      signal,
      OPEN_ABORTED,
    );
    const readOnly = options?.writable === false;
    const lease = await acquireWithSignal(info.id, {
      tryOnly: options?.onBusy !== WorkspaceBusy.WAIT,
      readOnly,
      ...(signal ? { signal } : {}),
    });
    if (signal?.aborted) {
      releaseAbandonedLease(lease);
      throw new VfsErrnoError(Errno.EINTR, OPEN_ABORTED);
    }
    // A session that finishes mounting after the abort is closed, which releases its lease.
    return untilAborted(
      openWorkspaceSession(ownerId, info, lease, readOnly),
      signal,
      OPEN_ABORTED,
      closeAbandonedSession,
    );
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

  /** Removals this API resumed on its own, by id, until their deletion settles. */
  const resumed = new Map<WorkspaceId, ResumedRemoval>();

  const resumeRemoval = async (
    id: WorkspaceId,
    backend: TombstoneRemovalBackend,
  ): Promise<void> => {
    const locked = Promise.withResolvers<void>();
    void locked.promise.catch(() => undefined);
    const outcome = removeWorkspaceTombstoned(id, backend, {
      catalog: deps.catalog,
      onLocked: () => locked.resolve(),
    });
    // The removal settling also settles the lock signal, so a backend that throws before it
    // locks, synchronously or not, or one that never reports the lock, strands no caller.
    void outcome.then(
      () => locked.resolve(),
      (error: unknown) => locked.reject(error),
    );
    // Settles only once the entry is gone, so a caller that awaited it can remove `id` again.
    const done = outcome.then((result) => result.settled).finally(() => resumed.delete(id));
    void done.catch(() => undefined);
    resumed.set(id, { locked: locked.promise, outcome, done, claimed: false });
    await done;
  };

  /**
   * Finish the removals a closed page left behind, each under the same exclusive authority
   * `remove` takes. A workspace another owner holds fails EBUSY and waits for a later sweep; any
   * failure leaves its tombstone for the next one, since every removal step is idempotent.
   */
  const finishPendingRemovals = (pending: readonly WorkspaceId[]): void => {
    const backend = deps.removalBackend;
    if (!backend) return;
    // Runs in the background: a sweep never delays or fails the call that started it.
    for (const id of pending.filter((pendingId) => !resumed.has(pendingId))) {
      void resumeRemoval(id, backend).catch(() => undefined);
    }
  };

  /** A scan that fails, even synchronously, never fails the `create` that published first. */
  const sweepAfterCreate = async (): Promise<void> => {
    const listing = await deps.catalog.listRecords();
    finishPendingRemovals(listing.pendingRemovals);
  };

  return {
    async create(options: {
      readonly name: string;
      readonly metadata?: WorkspaceMetadata;
    }): Promise<WorkspaceInfo> {
      if (options.name.trim().length === 0) {
        throw new VfsErrnoError(Errno.EINVAL, "Workspace name must be non-empty");
      }
      const info = await deps.catalog.createRecord(
        options.name,
        // Only an omitted bag defaults; `null` is not a JSON object and fails EINVAL.
        checkedWorkspaceMetadata(options.metadata === undefined ? {} : options.metadata),
      );
      // After the record lands: the sweep's catalog scan would make the draft write wait.
      if (deps.removalBackend) void sweepAfterCreate().catch(() => undefined);
      return info;
    },

    // Lock state is read only when the caller asks, and only once there is a workspace to report
    // on: a lock query can disturb other pages (Chromium evicts lock holders from the
    // back/forward cache), so a plain read, an empty catalog and a missing id never ask. The
    // removal sweep takes a workspace lock only for a row a closed page left mid-removal.
    async list(options?: WorkspaceReadOptions): Promise<readonly WorkspaceListing[]> {
      const { records, pendingRemovals } = await deps.catalog.listRecords();
      finishPendingRemovals(pendingRemovals);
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

    open(id, options) {
      return startOpen(options, (read) => openWorkspace(id, read));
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
      // One caller takes over a removal the sweep is finishing instead of failing EBUSY on its
      // lock; a second caller fails EBUSY, as it would against a removal a caller started.
      const sweeping = resumed.get(id);
      if (sweeping?.claimed) {
        throw new VfsErrnoError(Errno.EBUSY, `Workspace ${id} is being removed`);
      }
      if (sweeping) sweeping.claimed = true;
      const joined = sweeping && (await joinResumed(sweeping, options?.timeoutMs));
      if (joined) return joined;
      // The sweep was refused the lock while this caller waited; an abort since then stops here.
      if (options?.signal?.aborted) {
        throw new VfsErrnoError(Errno.EINTR, "Workspace removal aborted");
      }
      const result = await removeWorkspaceTombstoned(id, deps.removalBackend, {
        catalog: deps.catalog,
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
      return publicRemoval(result);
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

/** A removal the API resumed on its own, while its native deletion runs. */
interface ResumedRemoval {
  /** Resolves once the removal holds the workspace's exclusive lock; rejects if refused. */
  readonly locked: Promise<void>;
  readonly outcome: Promise<RemovalResult>;
  /** Settles once the native deletion finishes, the lock is released and the API forgets it. */
  readonly done: Promise<void>;
  /** Whether a `remove(id)` caller has taken this removal over. */
  claimed: boolean;
}

const publicRemoval = (result: RemovalResult): WorkspaceRemovalResult =>
  result.state === "queued"
    ? { status: "queued", settled: result.settled! }
    : { status: "deleted" };

/**
 * The resumed removal's result for the `remove(id)` caller that claimed it. The caller's own
 * deadline starts once the removal holds the lock, and reports `queued` with the removal's
 * settlement while the lock stays held until the native delete finishes. A failure after the
 * lock was held is the caller's failure, and so is any failure to take it other than a refusal.
 * A removal refused the lock (EBUSY) yields undefined, so the caller removes the workspace itself
 * and sees that refusal directly.
 */
async function joinResumed(
  removal: ResumedRemoval,
  timeoutMs: number | undefined,
): Promise<WorkspaceRemovalResult | undefined> {
  const refused = await removal.locked.then(
    () => false,
    (error: unknown) => {
      if (error instanceof VfsErrnoError && error.errno === Errno.EBUSY) return true;
      throw error;
    },
  );
  if (refused) return undefined;
  // Both answers wait on the removal's own completion, never the backend's settlement alone.
  const reported = removal.outcome.then(
    (result): WorkspaceRemovalResult | Promise<WorkspaceRemovalResult> =>
      result.state === "queued"
        ? { status: "queued", settled: removal.done }
        : removal.done.then(() => ({ status: "deleted" })),
  );
  if (timeoutMs === undefined) return reported;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<WorkspaceRemovalResult>((resolve) => {
    timer = setTimeout(() => resolve({ status: "queued", settled: removal.done }), timeoutMs);
  });
  try {
    return await Promise.race([reported, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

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

import {
  directoryState,
  isCollectedProcess,
  releaseDirectoryStampUnit,
  wakeDirectory,
  type DirectoryHandle,
  type DirectoryStampUnit,
} from "../../proc/directory.js";
import type {
  OwnerLaunchPayload,
  OwnerPresetOutcomePayload,
  OwnerSpawnLaunchPayload,
} from "../../proc/owner/spawn.js";
import {
  committedReservations,
  committedTtyTransfers,
  joinSpawnResources,
  type CommittedResource,
  type SpawnAttachment,
} from "../../proc/owner/attachment.js";
import { claimOutcome, readOutcome } from "../../proc/outcome.js";
import {
  attachPipeEndpoint,
  type PipeEndpointHandle,
  type PipeReservation,
} from "../../proc/pipes.js";
import { SpawnFinalizerState, type SpawnFinalizer } from "../../proc/supervisor/spawn-finalizer.js";
import type { ResolvedExecutable } from "../../proc/registry.js";
import { describeStartError } from "../../proc/start-diagnostic.js";
import { startFailure } from "../../proc/start-failure.js";
import {
  ProcessErrno,
  ProcessError,
  type ProcessExit,
  type SpawnRequest,
} from "../../proc/types.js";
import type { SpawnReceipt } from "../../proc/worker-broker.js";
import { workerProcessDirectoryId, type WorkerProcessTransport } from "../../proc/worker-client.js";
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js";
import type { NetworkEgress } from "../net/outbound.js";
import { RollbackError } from "../rollback-error.js";
import type { ProcessFilesystem, StagedSuccessor } from "./contracts.js";
import type { ThreadParkHold } from "./thread-park.js";
import { ResourceKind } from "../../proc/owner/resource-kind.js";
import { requestedImage } from "../../vfs/kernel/image-record.js";

export interface SpawnReceiptsHost {
  readonly filesystem: ProcessFilesystem;
  /** The adopted root's filesystem identity, the template for its children's identities. */
  template(root: number): FilesystemIdentity | undefined;
  /** False once process admission closed: after a process-owner fault or suspension. */
  open(): boolean;
  /** Page-side 16-byte lifetime SAB ticketing and initialization. Throws on budget refusal. */
  allocateLifetime(directory: SharedArrayBuffer, pid: number): SharedArrayBuffer;
  /** Release a ticketed lifetime SAB whose transport was dropped without launching a Worker. */
  releaseLifetime?(lifetime: SharedArrayBuffer): void;
  /** Discard a plain descriptor token during no-lifetime fallback or pre-admission drop. */
  discard?(token: unknown): void;
  /** Non-fallible attachment-join advance for `FORK_EXIT` / `preset-outcome` payloads. */
  advanceDisposed?(sourceImage: number, id: number): void;
  /** 6-step synchronous preset-outcome & no-lifetime fallback bridge. */
  admitPresetOutcome(
    handle: DirectoryHandle,
    outcome: ProcessExit,
    stamp: DirectoryStampUnit,
    untrack: () => void,
    open: () => boolean,
  ): Promise<void>;
  /** Retire owner-side process state (pipe registry enrollment and TTY mapping) for a refused spawn. */
  collectProcess?(pid: number, directory: string): void;
  /** Route kernel-loss errors during no-lifetime cleanup to the fault fence without confirming. */
  kernelLost?(error: unknown): void;
  admit(
    transport: WorkerProcessTransport,
    request: SpawnRequest,
    receipt: SpawnReceipt,
  ): Promise<void>;
  /** The outbound record of the accepted image `sourceImage`; none when the page has no such image. */
  sourceEgress?(sourceImage: number): NetworkEgress | undefined;
  /** A registered child takes the record its spawn captured. */
  holdEgress?(pid: number, record: NetworkEgress | undefined): void;
  /** The executable as the parent image's launch names it. */
  executableName(parentPid: number, executable: string): string;
  /**
   * True when `parentPid` is page-hosted, so its embedder may ask `admitted` only after the
   * receipt settled. Only those settlements are remembered, until `admitted` or `forgetRoot`.
   */
  remembers(parentPid: number): boolean;
  /** True once the page registered `pid`: a settled receipt that admitted its child. */
  registered(pid: number): boolean;
  /** The payload's launch attachment; rejects when the page refuses the payload. */
  join(payload: OwnerSpawnLaunchPayload): Promise<SpawnAttachment | undefined>;
  /** The child's endpoint for one reservation, with a lifetime cell charged to it. */
  bindPipe(reservation: PipeReservation, fdflags: SharedArrayBuffer): PipeEndpointHandle;
  /** Drop a reservation that no endpoint owns. */
  releasePipe(reservation: PipeReservation): void;
  /** Record owner-minted TTY transfer holds under `root` so discard can release unadopted ones. */
  trackTtyTransfers?(root: number, transferIds: readonly number[]): void;
  /** Drop an unbound TTY transfer hold if the receipt is refused before binding. */
  releaseTtyTransfer(root: number, transferId: number): void;
  /** Consume a single-use precommit `FORK_EXEC` target for `(sourceImage, id, pid)`. */
  consumePreparedExecutable?(
    sourceImage: number,
    id: number,
    pid: number,
  ): ResolvedExecutable | undefined;
  /** Evict any stale precommit `FORK_EXEC` target for `(sourceImage, *, reservationPid)`. */
  evictPreparedReservation?(sourceImage: number, reservationPid: number): void;
  /** Undo a refused child's attach: its lane returns once no admitted transport serves it. */
  rollback(pid: number, staged: StagedSuccessor): Promise<void>;
  /** Allocate a per-Worker 4-byte park hold before pre-attaching a spawned VFS lane. */
  allocateThreadPark?(pid: number): ThreadParkHold;
  /** Bind a staged park hold to the pre-attached VFS lane id. */
  stageThreadPark?(laneId: number, hold: ThreadParkHold): void;
  /** Forget a staged park hold when admission closes before launch claims it. */
  forgetStagedThreadPark?(laneId: number): void;
  /** True once `transportFor` handed `transport` out of the page. */
  handedOut(transport: WorkerProcessTransport): boolean;
  report(error: unknown): void;
}

interface Waiter {
  resolve(): void;
  reject(error: unknown): void;
}

type ExitResult = { readonly exited: true } | { readonly exited: false; readonly error: unknown };

interface FailedFallback {
  readonly outcome?: ProcessExit;
  exited: boolean;
  exiting?: Promise<ExitResult>;
  admitting?: Promise<void>;
}

interface SpawnReceived {
  readonly kind: "spawn";
  readonly pid: number;
  readonly payload: OwnerSpawnLaunchPayload;
  preparedExecutable?: ResolvedExecutable;
  /** The source image's outbound record, captured when the page received the spawn. */
  readonly egress: NetworkEgress | undefined;
  transport?: WorkerProcessTransport;
  /** Raw wire resources before binding; kept off the transport until bound to real tokens. */
  readonly committed: readonly CommittedResource[];
  /**
   * Ring reservations the page holds for the child until each is bound or released. The
   * receiving task records them before any await; bind and release each consume one.
   */
  readonly reservations: Set<PipeReservation>;
  /** Unbound TTY transfer holds owned by this receipt until `bind` moves them to resources. */
  readonly ttyTransfers: Set<number>;
  finalizer?: SpawnFinalizer;
  failedFallback?: FailedFallback;
  processCollected: boolean;
  settled?: Promise<void>;
  released: boolean;
  abandoned: boolean;
}

interface PresetReceived {
  readonly kind: "preset-outcome";
  readonly pid: number;
  readonly payload: OwnerPresetOutcomePayload;
  settled?: Promise<void>;
  released: boolean;
  abandoned: boolean;
}

type Received = SpawnReceived | PresetReceived;

function plainTokens(committed: readonly CommittedResource[]): unknown[] {
  const tokens: unknown[] = [];
  for (const resource of committed)
    if (resource.kind === ResourceKind.PLAIN) tokens.push(resource.token);
  return tokens;
}

function throwFallbackFailures(failures: readonly unknown[]): never {
  if (failures.length === 1) throw failures[0];
  throw new AggregateError(failures, "No-lifetime fallback cleanup failed");
}

function safeParentPid(handle: DirectoryHandle): number {
  try {
    return directoryState(handle).parentPid;
  } catch (error) {
    if (isCollectedProcess(error)) return 0;
    throw error;
  }
}

/**
 * The page's receipt of owner-committed spawns and preset-outcome rows. Keyed by process `pid`
 * from receipt until its finalizer or preset bridge completes or abandons. Every path ends in at
 * most one `STAMP_WITNESS` settlement.
 */
const EMPTY_RECEIVED_PIDS: ReadonlySet<number> = new Set();

export class SpawnReceipts {
  private readonly received = new Map<number, Received>();
  /** Receipts in progress by process pid, for `admitted` and `fence`. */
  private readonly byPid = new Map<number, Received>();
  /**
   * Pids whose launch or preset payload reached this page, by root key, retained until their
   * `STAMP_WITNESS` settles (or `forgetRoot`).
   */
  private readonly receivedByRoot = new Map<number, Set<number>>();
  /** Settled receipts of page-hosted parents that no `admitted` call has consumed yet. */
  private readonly settledPids = new Map<number, number>();
  private readonly waiters = new Map<number, Waiter[]>();

  /**
   * The broker builds this before anything allocates. A lane attached to a transport already
   * handed out is exposed, never refunded, so a filesystem that refunds lanes must expose them.
   */
  constructor(private readonly host: SpawnReceiptsHost) {
    if (host.filesystem.releaseLanes && !host.filesystem.exposeProcess)
      throw new TypeError("A filesystem that releases lanes must record their exposure");
  }

  get size(): number {
    return this.received.size;
  }

  /** Receipts whose admission is still in flight (before live launch, refusal, or drop). */
  get pending(): number {
    return this.byPid.size;
  }

  /** Whether the received set names `pid`: a payload the page holds, admitted or not. */
  knows(pid: number): boolean {
    return this.byPid.has(pid) || this.received.has(pid);
  }

  /** Pids under `root` that acquired a page receipt and still have an unsettled witness. */
  receivedPids(root: number): ReadonlySet<number> {
    return this.receivedByRoot.get(root) ?? EMPTY_RECEIVED_PIDS;
  }

  private recordReceived(root: number, pid: number): void {
    let pids = this.receivedByRoot.get(root);
    if (!pids) {
      pids = new Set();
      this.receivedByRoot.set(root, pids);
    }
    pids.add(pid);
  }

  /** Synchronous: the received set names the child before this task yields. */
  receive(payload: OwnerLaunchPayload): void {
    if (payload.kind === "preset-outcome") {
      this.recordReceived(payload.root, payload.handle.pid);
      this.receivePreset(payload);
      return;
    }
    this.recordReceived(payload.root, payload.transport.pid);
    this.receiveSpawn(payload);
  }

  private receivePreset(payload: OwnerPresetOutcomePayload): void {
    this.host.evictPreparedReservation?.(payload.sourceImage, payload.handle.pid);
    this.host.advanceDisposed?.(payload.sourceImage, payload.id);
    const pid = payload.handle.pid;
    const entry: PresetReceived = {
      kind: "preset-outcome",
      pid,
      payload,
      released: false,
      abandoned: false,
    };
    this.received.set(pid, entry);
    this.byPid.set(pid, entry);
    const parentPid = safeParentPid(payload.handle);
    const remembered = parentPid !== 0 && this.host.remembers(parentPid);
    const settled = this.host.open()
      ? this.admitPreset(entry).catch((error: unknown) => this.host.report(error))
      : this.dropPreset(entry);
    this.trackSettlement(entry, payload.root, remembered, settled);
  }

  private receiveSpawn(payload: OwnerSpawnLaunchPayload): void {
    const committed = payload.transport.resources as CommittedResource[];
    // Raw reservations and wire entries are not descriptor tokens; only plain tokens are ready
    // for broker discard before `bind` runs.
    payload.transport.resources = plainTokens(committed);
    const pid = payload.transport.pid;
    const preparedExecutable = payload.forkExec
      ? this.host.consumePreparedExecutable?.(payload.sourceImage, payload.id, pid)
      : undefined;
    const ttyTransferIds = committedTtyTransfers(committed);
    if (ttyTransferIds.length) this.host.trackTtyTransfers?.(payload.root, ttyTransferIds);
    const entry: SpawnReceived = {
      kind: "spawn",
      pid,
      payload,
      ...(preparedExecutable ? { preparedExecutable } : {}),
      egress: this.host.sourceEgress?.(payload.sourceImage),
      committed,
      reservations: new Set(committedReservations(committed)),
      ttyTransfers: new Set(ttyTransferIds),
      processCollected: false,
      released: false,
      abandoned: false,
    };
    this.received.set(pid, entry);
    this.byPid.set(pid, entry);
    const parentPid = safeParentPid(payload.transport);
    const remembered = parentPid !== 0 && this.host.remembers(parentPid);
    const settled = this.startSpawn(entry);
    this.trackSettlement(entry, payload.root, remembered, settled);
  }

  private startSpawn(entry: SpawnReceived): Promise<void> {
    if (!this.host.open()) return this.dropSpawn(entry).catch(() => {});
    let lifetime: SharedArrayBuffer;
    try {
      lifetime = this.host.allocateLifetime(entry.payload.transport.directory, entry.pid);
    } catch (error) {
      return this.admitNoLifetime(entry, error).catch((err: unknown) => this.host.report(err));
    }
    // Attach in-place so `ProcessOwnerHost.launchBackings` and `handedOut` keep object identity.
    const transport = Object.assign(entry.payload.transport, {
      lifetime,
    }) as WorkerProcessTransport;
    entry.transport = transport;
    return this.admitSpawn(entry, transport).catch((error: unknown) => this.host.report(error));
  }

  private trackSettlement(
    entry: Received,
    root: number,
    remembered: boolean,
    settled: Promise<void>,
  ): void {
    entry.settled = settled.finally(() => {
      if (this.byPid.get(entry.pid) === entry) this.byPid.delete(entry.pid);
      const waiters = this.takeWaiters(entry.pid);
      if (remembered && waiters.length === 0) this.settledPids.set(entry.pid, root);
      for (const waiter of waiters) waiter.resolve();
    });
  }

  /**
   * Resolves once the page has registered the spawned child `pid`, or settled its refusal as a
   * start failure. An embedder that spawned from the page awaits this before using the child's
   * supervisor record: the owner's reply can reach it before the launch payload does. For a
   * guest image's child, only a registration is remembered once its receipt settles, so ask
   * before the payload can settle to learn of a refusal.
   */
  admitted(pid: number): Promise<void> {
    const entry = this.byPid.get(pid);
    if (entry?.settled) return entry.settled;
    if (this.settledPids.delete(pid) || this.host.registered(pid)) return Promise.resolve();
    if (!this.host.open())
      return Promise.reject(new ProcessError(ProcessErrno.SRCH, "process admission is closed"));
    const waiter = Promise.withResolvers<void>();
    const waiters = this.waiters.get(pid);
    if (waiters) waiters.push(waiter);
    else this.waiters.set(pid, [waiter]);
    return waiter.promise;
  }

  /** The root is released: its embedder can no longer ask about its children. */
  forgetRoot(root: number): void {
    this.receivedByRoot.delete(root);
    for (const [pid, owner] of this.settledPids) if (owner === root) this.settledPids.delete(pid);
  }

  private takeWaiters(pid: number): Waiter[] {
    const waiters = this.waiters.get(pid) ?? [];
    this.waiters.delete(pid);
    return waiters;
  }

  /**
   * Join every receipt in progress, then reap whatever the received set still names. When
   * `abandon` is true (closed-root fault), synchronously claim `abandoned` on every installed
   * finalizer BEFORE awaiting `entry.settled` so paused rollbacks finish cleanup without
   * confirming. Under normal disposal (`abandon = false`), installed finalizers stay owned by
   * `broker.dispose()`.
   */
  async fence(abandon = false): Promise<void> {
    if (abandon) {
      for (const entry of Array.from(this.received.values())) {
        entry.abandoned = true;
        if (entry.kind === "spawn") entry.finalizer?.abandon();
      }
    }
    await Promise.allSettled(Array.from(this.byPid.values(), (entry) => entry.settled));
    const results = await Promise.allSettled(
      Array.from(this.received.values(), (entry) => this.fenceRemaining(entry, abandon)),
    );
    const closed = new ProcessError(ProcessErrno.SRCH, "process admission is closed");
    for (const pid of Array.from(this.waiters.keys()))
      for (const waiter of this.takeWaiters(pid)) waiter.reject(closed);
    this.throwFenceFailures(results);
  }

  private throwFenceFailures(results: readonly PromiseSettledResult<void>[]): void {
    const failures: unknown[] = [];
    for (const result of results) {
      if (result.status === "rejected") failures.push(result.reason);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Spawn receipt cleanup failed");
  }

  private fenceRemaining(entry: Received, abandon: boolean): Promise<void> {
    if (entry.kind === "preset-outcome") return this.dropPreset(entry);
    if (entry.finalizer) {
      if (abandon && entry.finalizer.state === SpawnFinalizerState.LIVE) this.untrack(entry);
      return Promise.resolve();
    }
    if (entry.failedFallback) return this.retryFailedFallback(entry, abandon);
    return this.dropSpawn(entry);
  }

  private async ensureFallbackExited(
    entry: SpawnReceived,
    failed: FailedFallback,
  ): Promise<ExitResult> {
    if (failed.exited) return { exited: true };
    failed.exiting ??= this.exitFallback(entry, entry.abandoned).finally(() => {
      failed.exiting = undefined;
    });
    const result = await failed.exiting;
    if (result.exited) failed.exited = true;
    return result;
  }

  private async retryFailedFallback(entry: SpawnReceived, abandon: boolean): Promise<void> {
    const failed = entry.failedFallback!;
    const cleanupErrors = this.cleanupNoLifetimeResources(entry);
    const exit = await this.ensureFallbackExited(entry, failed);
    if (!exit.exited) cleanupErrors.push(exit.error);
    if (cleanupErrors.length > 0) {
      if (abandon || entry.abandoned) await failed.admitting?.catch(() => {});
      throwFallbackFailures(cleanupErrors);
    }
    if (abandon || entry.abandoned || !this.host.open() || !failed.outcome) {
      // Abandonment or closed admission suppresses publication once every cleanup step succeeded.
      if (failed.admitting) await failed.admitting.catch(() => {});
      this.releaseDroppedLifetime(entry);
      this.release(entry);
      return;
    }
    failed.admitting ??= this.host
      .admitPresetOutcome(
        entry.payload.transport,
        failed.outcome,
        entry.payload.stamp,
        () => this.markSettledAndUntrack(entry),
        () => this.host.open() && !entry.abandoned,
      )
      .finally(() => {
        failed.admitting = undefined;
      });
    await failed.admitting;
  }

  private async admitPreset(entry: PresetReceived): Promise<void> {
    const { payload } = entry;
    await this.host.admitPresetOutcome(
      payload.handle,
      payload.outcome,
      payload.stamp,
      () => this.markSettledAndUntrack(entry),
      () => this.host.open() && !entry.abandoned,
    );
  }

  /** 0-byte buffer-free no-lifetime fallback when `allocateLifetime` fails (e.g. Safari budget). */
  private async admitNoLifetime(entry: SpawnReceived, ticketError: unknown): Promise<void> {
    this.releasePreparedExecutable(entry);
    const { payload } = entry;
    let finalOutcome: ProcessExit;
    try {
      const state = directoryState(payload.transport);
      claimOutcome(
        state.signals.outcome,
        startFailure(ticketError),
        undefined,
        describeStartError(ticketError),
      );
      wakeDirectory(payload.transport.directory);
      finalOutcome = readOutcome(state.signals.outcome) ?? startFailure(ticketError);
    } catch (error) {
      const cleanupErrors = this.cleanupNoLifetimeResources(entry);
      const exit = await this.exitFallback(entry);
      if (cleanupErrors.length > 0 || !exit.exited)
        entry.failedFallback = { outcome: startFailure(ticketError), exited: exit.exited };
      else this.release(entry);
      if (isCollectedProcess(error)) return;
      throw error;
    }
    const joined = this.host.join(payload);
    joined.catch(() => {});
    if (entry.committed.some((resource) => resource.kind === ResourceKind.PLAIN_ATTACHED)) {
      const attachment = await joined.catch(() => undefined);
      this.collectPlainTokens(entry, attachment);
    }
    const cleanupErrors = this.cleanupNoLifetimeResources(entry);
    const exit = await this.exitFallback(entry);
    if (cleanupErrors.length > 0 || !exit.exited) {
      // Keep failed cleanup or filesystem exit reachable for disposal or abandonment retry; never confirm yet.
      entry.failedFallback = { outcome: finalOutcome, exited: exit.exited };
      return;
    }
    if (entry.abandoned || !this.host.open()) {
      this.release(entry);
      return;
    }
    await this.host.admitPresetOutcome(
      payload.transport,
      finalOutcome,
      payload.stamp,
      () => this.markSettledAndUntrack(entry),
      () => this.host.open() && !entry.abandoned,
    );
  }

  private cleanupNoLifetimeResources(entry: SpawnReceived): unknown[] {
    this.releasePreparedExecutable(entry);
    const reservationErrors = this.releaseReservations(entry);
    const discarded = this.discardPlain(entry.payload.transport.resources);
    entry.payload.transport.resources = discarded.remaining;
    const collectErrors = this.collectNoLifetimeProcess(entry);
    return reservationErrors.concat(discarded.errors, collectErrors);
  }

  private releasePreparedExecutable(entry: SpawnReceived): void {
    const prepared = entry.preparedExecutable;
    entry.preparedExecutable = undefined;
    prepared?.lease?.release();
  }

  private collectNoLifetimeProcess(entry: SpawnReceived): unknown[] {
    if (entry.processCollected || !this.host.collectProcess) return [];
    try {
      this.host.collectProcess(entry.pid, workerProcessDirectoryId(entry.payload.transport));
      entry.processCollected = true;
      return [];
    } catch (error) {
      this.host.report(error);
      return [error];
    }
  }

  private async exitFallback(entry: SpawnReceived, reportOnly = false): Promise<ExitResult> {
    try {
      await this.host.filesystem.exitSpawned?.(
        entry.payload.contextKey,
        entry.payload.retiresChildContextKey,
      );
      return { exited: true };
    } catch (error) {
      if (!reportOnly && this.host.kernelLost) this.host.kernelLost(error);
      else this.host.report(error);
      return { exited: false, error };
    }
  }

  private async admitSpawn(entry: SpawnReceived, transport: WorkerProcessTransport): Promise<void> {
    const { payload } = entry;
    let staged: StagedSuccessor | undefined;
    let registered = false;
    // A refused attach whose own undo failed: the refusal is the child's start failure, and
    // the undo failure stays this receipt's cleanup failure.
    let failedUndo: { readonly error: unknown } | undefined;
    const attached = this.attach(payload, transport).then(
      (filesystem) => {
        staged = filesystem;
        transport.data = {
          ...(transport.data as object | undefined),
          filesystem: filesystem.identity,
        };
        // A refusal may have published the transport before its attach settled, and
        // `transportFor` may already have handed it out without this lane. A transport only
        // published, never handed out, keeps its lane private: it returns once the transport goes.
        if (this.host.handedOut(transport))
          this.host.filesystem.exposeProcess?.(filesystem.identity.contextKey);
      },
      (error: unknown) => {
        if (!(error instanceof RollbackError)) throw error;
        failedUndo = { error: error.cleanup };
        throw error.refusal;
      },
    );
    // The admission or the cleanup below joins it; nothing else may observe its rejection.
    attached.catch(() => {});
    // One undo per receipt. A failed attach already undid itself, or failed to.
    let cancelled = false;
    let bound = false;
    let undo: Promise<void> | undefined;
    // The admission waits on the attachment join and the filesystem attach together, off the
    // broker's shared queue: one image's attachment or attach never holds another's child.
    // A stopped command refuses the child before either settles; its cleanup joins the attach.
    const joined = this.host.join(payload);
    joined.catch(() => {});
    const hasPlainAttached = entry.committed.some(
      (resource) => resource.kind === ResourceKind.PLAIN_ATTACHED,
    );
    const collectJoinedPlain = () =>
      bound || !hasPlainAttached
        ? Promise.resolve()
        : joined.then(
            (attachment) => {
              if (!bound) this.collectPlainTokens(entry, attachment);
            },
            () => {},
          );
    const rollback = () => {
      cancelled = true;
      return (undo ??= Promise.allSettled([
        attached.then(
          () => (registered ? undefined : this.host.rollback(transport.pid, staged!)),
          () => {
            if (failedUndo) throw failedUndo.error;
          },
        ),
        collectJoinedPlain(),
      ]).then(([vfsResult]) => {
        if (vfsResult.status === "rejected") throw vfsResult.reason;
      }));
    };
    const ready = Promise.allSettled([joined, attached]).then(([attachment, filesystem]) => {
      if (cancelled) return;
      const failure = filesystem.status === "rejected" ? filesystem : attachment;
      if (failure.status === "rejected") throw failure.reason;
      this.bind(entry, transport, attachment.status === "fulfilled" ? attachment.value : undefined);
      bound = true;
    });
    ready.catch(() => {});
    const parentPid = directoryState(transport).parentPid;
    const request = {
      ...payload.request,
      executable: this.host.executableName(parentPid, payload.request.executable),
    };
    try {
      await this.host.admit(transport, request, {
        attached: ready,
        open: () => this.host.open() && !entry.abandoned,
        rollback,
        ...(payload.forkExec ? { forkExec: true as const } : {}),
        ...(entry.preparedExecutable
          ? {
              takePreparedExecutable: () => {
                const prepared = entry.preparedExecutable;
                entry.preparedExecutable = undefined;
                return prepared;
              },
            }
          : {}),
        registered: () => {
          registered = true;
          this.host.holdEgress?.(transport.pid, entry.egress);
          staged!.publish();
          if (!entry.finalizer) this.release(entry);
        },
        installFinalizer: (finalizer) => {
          entry.finalizer = finalizer;
          if (entry.abandoned) finalizer.abandon();
        },
        settleStamp: () => this.settleStamp(entry),
        untrack: () => this.untrack(entry),
      });
    } catch {
      // The child's start failure is its outcome; the admission already reported it.
    } finally {
      cancelled = true;
      // Release any prepared FORK_EXEC executable lease never handed off to the supervisor.
      this.releasePreparedExecutable(entry);
      // A refusal before the bind still holds raw reservations: they go back here.
      this.releaseReservations(entry);
      // A refusal the broker settled joined the undo and owns its failure; any other refusal,
      // even one before the attach finished, still undoes that attach here.
      const joinedUndo = undo !== undefined;
      await rollback().catch((error: unknown) => {
        if (!joinedUndo) this.host.report(error);
      });
      if (!entry.finalizer) {
        this.host.releaseLifetime?.(transport.lifetime);
        this.release(entry);
      }
    }
  }

  /** Collect plain-attached tokens on early refusal before `bind` so the broker discards them. */
  private collectPlainTokens(entry: SpawnReceived, attachment: SpawnAttachment | undefined): void {
    const entries = attachment?.entries;
    if (!Array.isArray(entries)) return;
    for (let index = 0; index < entry.committed.length; index++) {
      if (entry.committed[index]?.kind !== ResourceKind.PLAIN_ATTACHED) continue;
      const item = entries[index];
      if (item?.kind === ResourceKind.PLAIN) entry.payload.transport.resources.push(item.token);
    }
  }

  /**
   * Join the committed resources with the attachment and bind every reservation to a fresh
   * lifetime cell. On a failure the endpoints bound so far close and the rest stay raw for
   * the refusal to release; nothing is left in the child's resource list.
   */
  private bind(
    entry: SpawnReceived,
    transport: WorkerProcessTransport,
    attachment: SpawnAttachment | undefined,
  ): void {
    const bound: PipeEndpointHandle[] = [];
    try {
      transport.resources = joinSpawnResources(
        entry.committed,
        attachment,
        (reservation, fdflags) => {
          if (!entry.reservations.has(reservation))
            throw new ProcessError(ProcessErrno.INVAL, "reservation is not held by this receipt");
          // A bind that throws leaves its reservation raw, for the refusal to release.
          const handle = this.host.bindPipe(reservation, fdflags);
          entry.reservations.delete(reservation);
          bound.push(handle);
          return handle;
        },
        transport.bindings,
      );
    } catch (error) {
      for (const handle of bound) this.closeBound(handle);
      throw error;
    }
    transport.data = { ...attachment?.data, ...(transport.data as object | undefined) };
    entry.ttyTransfers.clear();
  }

  private closeBound(handle: PipeEndpointHandle): void {
    try {
      attachPipeEndpoint(handle).close();
    } catch (error) {
      this.host.report(error);
    }
  }

  private releaseReservations(entry: SpawnReceived): unknown[] {
    const errors: unknown[] = [];
    for (const reservation of Array.from(entry.reservations)) {
      try {
        this.host.releasePipe(reservation);
        entry.reservations.delete(reservation);
      } catch (error) {
        errors.push(error);
        this.host.report(error);
      }
    }
    for (const transferId of Array.from(entry.ttyTransfers)) {
      try {
        this.host.releaseTtyTransfer(entry.payload.root, transferId);
        entry.ttyTransfers.delete(transferId);
      } catch (error) {
        errors.push(error);
        this.host.report(error);
      }
    }
    return errors;
  }

  private discardPlain(tokens: readonly unknown[]): {
    readonly remaining: unknown[];
    readonly errors: unknown[];
  } {
    const remaining: unknown[] = [];
    const errors: unknown[] = [];
    for (const token of tokens) {
      try {
        this.host.discard?.(token);
      } catch (error) {
        remaining.push(token);
        errors.push(error);
        this.host.report(error);
      }
    }
    return { remaining, errors };
  }

  private async attach(
    payload: OwnerSpawnLaunchPayload,
    transport: WorkerProcessTransport,
  ): Promise<StagedSuccessor> {
    const template = this.host.template(payload.root);
    const filesystem = this.host.filesystem;
    const closed = new ProcessError(ProcessErrno.SRCH, "process admission is closed");
    if (!this.host.open() || !template || !filesystem.attachSpawned) {
      try {
        await filesystem.exitSpawned?.(payload.contextKey, payload.retiresChildContextKey);
      } catch (cleanup) {
        throw new RollbackError(closed, cleanup);
      }
      throw closed;
    }
    const park = this.host.allocateThreadPark?.(payload.transport.pid);
    let staged: StagedSuccessor;
    try {
      staged = await filesystem.attachSpawned(
        template,
        {
          contextKey: payload.contextKey,
          cloned: payload.cloned,
          parentContextKey: payload.parentContextKey,
          task: {
            taskPid: payload.transport.pid,
            parentTaskPid: directoryState(transport).parentPid,
          },
          // Only a record the attach creates takes it; an adopted one was staged with its own.
          ...(payload.cloned
            ? {}
            : { image: requestedImage(payload.request.executable, payload.request.argv) }),
          parentCaller: payload.parentCaller,
          ...(payload.retiresChildContextKey !== undefined
            ? { retiresChildContextKey: payload.retiresChildContextKey }
            : {}),
          ...(payload.cwdStaged ? {} : { cwd: transport.cwd }),
        },
        park?.vfsHold(),
      );
    } catch (error) {
      park?.settleGuest(true);
      throw error;
    }
    if (park) this.host.stageThreadPark?.(staged.identity.laneId, park);
    if (this.host.open()) return staged;
    this.host.forgetStagedThreadPark?.(staged.identity.laneId);
    park?.settleGuest(true);
    await staged.rollback().catch((cleanup: unknown) => {
      throw new RollbackError(closed, cleanup);
    });
    throw closed;
  }

  private dropPreset(entry: PresetReceived): Promise<void> {
    this.release(entry);
    return Promise.resolve();
  }

  /** A payload the page never admits: drop its pipe holds and its kernel record. */
  private async dropSpawn(entry: SpawnReceived): Promise<void> {
    if (entry.released) return;
    entry.abandoned = true;
    // A dropped payload was never bound: its pipe ends are still raw reservations.
    const cleanupErrors = this.cleanupNoLifetimeResources(entry);
    const exit = await this.exitFallback(entry, true);
    if (!exit.exited) cleanupErrors.push(exit.error);
    if (cleanupErrors.length > 0) {
      entry.failedFallback = { exited: exit.exited };
      throwFallbackFailures(cleanupErrors);
    }
    this.releaseDroppedLifetime(entry);
    this.release(entry);
  }

  private releaseDroppedLifetime(entry: SpawnReceived): void {
    if (!entry.transport) return;
    this.host.releaseLifetime?.(entry.transport.lifetime);
    entry.transport = undefined;
  }

  private forgetReceived(root: number, pid: number): void {
    const pids = this.receivedByRoot.get(root);
    if (!pids) return;
    pids.delete(pid);
    if (pids.size === 0) this.receivedByRoot.delete(root);
  }

  private settleStamp(entry: Received): void {
    if (entry.released) return;
    entry.released = true;
    releaseDirectoryStampUnit(entry.payload.stamp);
    this.forgetReceived(entry.payload.root, entry.pid);
  }

  private untrack(entry: Received): void {
    if (this.received.get(entry.pid) === entry) this.received.delete(entry.pid);
  }

  private markSettledAndUntrack(entry: Received): void {
    entry.released = true;
    this.forgetReceived(entry.payload.root, entry.pid);
    this.untrack(entry);
  }

  private release(entry: Received): void {
    if (entry.kind === "spawn") this.releasePreparedExecutable(entry);
    this.settleStamp(entry);
    this.untrack(entry);
  }
}

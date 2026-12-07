import { releaseDirectoryStampUnit } from "../../proc/directory.js";
import type { OwnerLaunchPayload } from "../../proc/owner/spawn.js";
import {
  committedReservations,
  committedTtyTransfers,
  joinSpawnResources,
  type CommittedResource,
  type SpawnAttachment,
} from "../../proc/owner/attachment.js";
import {
  attachPipeEndpoint,
  type PipeEndpointHandle,
  type PipeReservation,
} from "../../proc/pipes.js";
import { ProcessErrno, ProcessError, type SpawnRequest } from "../../proc/types.js";
import type { SpawnReceipt } from "../../proc/worker-broker.js";
import { workerProcessState, type WorkerProcessTransport } from "../../proc/worker-client.js";
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js";
import { RollbackError } from "../rollback-error.js";
import type { ProcessFilesystem, StagedSuccessor } from "./contracts.js";

export interface SpawnReceiptsHost {
  readonly filesystem: ProcessFilesystem;
  /** The adopted root's filesystem identity, the template for its children's identities. */
  template(root: number): FilesystemIdentity | undefined;
  /** False once process admission closed: after a process-owner fault or suspension. */
  open(): boolean;
  admit(
    transport: WorkerProcessTransport,
    request: SpawnRequest,
    receipt: SpawnReceipt,
  ): Promise<void>;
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
  join(payload: OwnerLaunchPayload): Promise<SpawnAttachment | undefined>;
  /** The child's endpoint for one reservation, with a lifetime cell charged to it. */
  bindPipe(reservation: PipeReservation, fdflags: SharedArrayBuffer): PipeEndpointHandle;
  /** Drop a reservation that no endpoint owns. */
  releasePipe(reservation: PipeReservation): void;
  /** Record owner-minted TTY transfer holds under `root` so discard can release unadopted ones. */
  trackTtyTransfers?(root: number, transferIds: readonly number[]): void;
  /** Drop an unbound TTY transfer hold if the receipt is refused before binding. */
  releaseTtyTransfer(root: number, transferId: number): void;
  /** Undo a refused child's attach: its lane returns once no admitted transport serves it. */
  rollback(pid: number, staged: StagedSuccessor): Promise<void>;
  /** True once `transportFor` handed `transport` out of the page. */
  handedOut(transport: WorkerProcessTransport): boolean;
  report(error: unknown): void;
}

interface Waiter {
  resolve(): void;
  reject(error: unknown): void;
}

interface Received {
  readonly payload: OwnerLaunchPayload;
  /** Raw wire resources before binding; kept off the transport until bound to real tokens. */
  readonly committed: readonly CommittedResource[];
  /**
   * Ring reservations the page holds for the child until each is bound or released. The
   * receiving task records them before any await; bind and release each consume one.
   */
  readonly reservations: Set<PipeReservation>;
  /** Unbound TTY transfer holds owned by this receipt until `bind` moves them to resources. */
  readonly ttyTransfers: Set<number>;
  settled?: Promise<void>;
  released: boolean;
}

function plainTokens(committed: readonly CommittedResource[]): unknown[] {
  const tokens: unknown[] = [];
  for (const resource of committed) if (resource.kind === "plain") tokens.push(resource.token);
  return tokens;
}

/**
 * The page's receipt of owner-committed spawns. From the task that receives a payload until
 * the child is registered or its rejection has settled, the page owns the child's VFS pid
 * and the payload's admission stamp unit, both named in the received set. Every path ends
 * in exactly one stamp release.
 */
export class SpawnReceipts {
  private readonly received = new Map<number, Received>();
  /** Receipts in progress by process pid, for `admitted`. */
  private readonly byPid = new Map<number, Received>();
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

  /** Whether the received set names `pid`: a payload the page holds, admitted or not. */
  knows(pid: number): boolean {
    return this.byPid.has(pid);
  }

  /** Synchronous: the received set names the child before this task yields. */
  receive(payload: OwnerLaunchPayload): void {
    const committed = payload.transport.resources as CommittedResource[];
    // Raw reservations and wire entries are not descriptor tokens; only plain tokens are ready
    // for broker discard before `bind` runs.
    payload.transport.resources = plainTokens(committed);
    const ttyTransferIds = committedTtyTransfers(committed);
    if (ttyTransferIds.length) this.host.trackTtyTransfers?.(payload.root, ttyTransferIds);
    const entry: Received = {
      payload,
      committed,
      reservations: new Set(committedReservations(committed)),
      ttyTransfers: new Set(ttyTransferIds),
      released: false,
    };
    const pid = payload.transport.pid;
    this.received.set(payload.vfsPid, entry);
    this.byPid.set(pid, entry);
    const remembered = this.host.remembers(workerProcessState(payload.transport).parentPid);
    const settled = this.host.open()
      ? this.admit(entry).catch((error: unknown) => this.host.report(error))
      : this.drop(entry);
    entry.settled = settled.finally(() => {
      if (this.byPid.get(pid) === entry) this.byPid.delete(pid);
      const waiters = this.takeWaiters(pid);
      if (remembered && waiters.length === 0) this.settledPids.set(pid, payload.root);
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
    for (const [pid, owner] of this.settledPids) if (owner === root) this.settledPids.delete(pid);
  }

  private takeWaiters(pid: number): Waiter[] {
    const waiters = this.waiters.get(pid) ?? [];
    this.waiters.delete(pid);
    return waiters;
  }

  /**
   * Join every receipt in progress, then reap whatever the received set still names. Admission
   * is closed first, so a receipt that has not attached yet refuses instead of launching. A
   * registered child leaves the received set before its receipt settles, so join by pid: only
   * waiters whose child was never received are refused.
   */
  async fence(): Promise<void> {
    await Promise.allSettled(Array.from(this.byPid.values(), (entry) => entry.settled));
    await Promise.allSettled(Array.from(this.received.values(), (entry) => this.drop(entry)));
    const closed = new ProcessError(ProcessErrno.SRCH, "process admission is closed");
    for (const pid of Array.from(this.waiters.keys()))
      for (const waiter of this.takeWaiters(pid)) waiter.reject(closed);
  }

  private async admit(entry: Received): Promise<void> {
    const { payload } = entry;
    let staged: StagedSuccessor | undefined;
    let registered = false;
    // A refused attach whose own undo failed: the refusal is the child's start failure, and
    // the undo failure stays this receipt's cleanup failure.
    let failedUndo: { readonly error: unknown } | undefined;
    const attached = this.attach(payload).then(
      (filesystem) => {
        staged = filesystem;
        payload.transport.data = {
          ...(payload.transport.data as object | undefined),
          filesystem: filesystem.identity,
        };
        // A refusal may have published the transport before its attach settled, and
        // `transportFor` may already have handed it out without this lane. A transport only
        // published, never handed out, keeps its lane private: it returns once the transport goes.
        if (this.host.handedOut(payload.transport))
          this.host.filesystem.exposeProcess?.(filesystem.identity.pid);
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
    const hasPlainAttached = entry.committed.some((resource) => resource.kind === "plain-attached");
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
          () => (registered ? undefined : this.host.rollback(payload.transport.pid, staged!)),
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
      this.bind(entry, attachment.status === "fulfilled" ? attachment.value : undefined);
      bound = true;
    });
    ready.catch(() => {});
    const parentPid = workerProcessState(payload.transport).parentPid;
    const request = {
      ...payload.request,
      executable: this.host.executableName(parentPid, payload.request.executable),
    };
    try {
      await this.host.admit(payload.transport, request, {
        attached: ready,
        open: () => this.host.open(),
        rollback,
        registered: () => {
          registered = true;
          staged!.publish();
          this.release(entry);
        },
      });
    } catch {
      // The child's start failure is its outcome; the admission already reported it.
    } finally {
      cancelled = true;
      // A refusal before the bind still holds raw reservations: they go back here.
      this.releaseReservations(entry);
      // A refusal the broker settled joined the undo and owns its failure; any other refusal,
      // even one before the attach finished, still undoes that attach here.
      const joined = undo !== undefined;
      await rollback().catch((error: unknown) => {
        if (!joined) this.host.report(error);
      });
      this.release(entry);
    }
  }

  /** Collect plain-attached tokens on early refusal before `bind` so the broker discards them. */
  private collectPlainTokens(entry: Received, attachment: SpawnAttachment | undefined): void {
    const entries = attachment?.entries;
    if (!Array.isArray(entries)) return;
    for (let index = 0; index < entry.committed.length; index++) {
      if (entry.committed[index]?.kind !== "plain-attached") continue;
      const item = entries[index];
      if (item?.kind === "plain") entry.payload.transport.resources.push(item.token);
    }
  }

  /**
   * Join the committed resources with the attachment and bind every reservation to a fresh
   * lifetime cell. On a failure the endpoints bound so far close and the rest stay raw for
   * the refusal to release; nothing is left in the child's resource list.
   */
  private bind(entry: Received, attachment: SpawnAttachment | undefined): void {
    const transport = entry.payload.transport;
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

  private releaseReservations(entry: Received): void {
    for (const reservation of entry.reservations) {
      entry.reservations.delete(reservation);
      try {
        this.host.releasePipe(reservation);
      } catch (error) {
        this.host.report(error);
      }
    }
    for (const transferId of entry.ttyTransfers) {
      entry.ttyTransfers.delete(transferId);
      try {
        this.host.releaseTtyTransfer(entry.payload.root, transferId);
      } catch (error) {
        this.host.report(error);
      }
    }
  }

  private async attach(payload: OwnerLaunchPayload): Promise<StagedSuccessor> {
    const template = this.host.template(payload.root);
    const filesystem = this.host.filesystem;
    const closed = new ProcessError(ProcessErrno.SRCH, "process admission is closed");
    if (!this.host.open() || !template || !filesystem.attachSpawned) {
      try {
        await filesystem.exitSpawned?.(payload.vfsPid, payload.retiresChildContextKey);
      } catch (cleanup) {
        throw new RollbackError(closed, cleanup);
      }
      throw closed;
    }
    const staged = await filesystem.attachSpawned(template, {
      pid: payload.vfsPid,
      cloned: payload.cloned,
      parentPid: payload.parentVfsPid,
      parentCaller: payload.parentCaller,
      ...(payload.retiresChildContextKey !== undefined
        ? { retiresChildContextKey: payload.retiresChildContextKey }
        : {}),
      ...(payload.cwdStaged ? {} : { cwd: payload.transport.cwd }),
    });
    if (this.host.open()) return staged;
    await staged.rollback().catch((cleanup: unknown) => {
      throw new RollbackError(closed, cleanup);
    });
    throw closed;
  }

  /** A payload the page never admits: drop its pipe holds and its kernel record. */
  private async drop(entry: Received): Promise<void> {
    if (entry.released) return;
    // A dropped payload was never bound: its pipe ends are still raw reservations.
    this.releaseReservations(entry);
    try {
      await this.exit(entry.payload.vfsPid, entry.payload.retiresChildContextKey);
    } finally {
      this.release(entry);
    }
  }

  private async exit(pid: number, retiresChildContextKey?: bigint): Promise<void> {
    try {
      await this.host.filesystem.exitSpawned?.(pid, retiresChildContextKey);
    } catch (error) {
      this.host.report(error);
    }
  }

  private release(entry: Received): void {
    if (entry.released) return;
    entry.released = true;
    if (this.received.get(entry.payload.vfsPid) === entry)
      this.received.delete(entry.payload.vfsPid);
    releaseDirectoryStampUnit(entry.payload.stamp);
  }
}

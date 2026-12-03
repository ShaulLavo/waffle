import { releaseDirectoryStampUnit } from "../../proc/directory.js";
import type { OwnerLaunchPayload } from "../../proc/owner/spawn.js";
import { ProcessErrno, ProcessError, type SpawnRequest } from "../../proc/types.js";
import type { SpawnReceipt } from "../../proc/worker-broker.js";
import { workerProcessState, type WorkerProcessTransport } from "../../proc/worker-client.js";
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js";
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
  /** True once the page registered `pid` or settled its rejection as a start failure. */
  settled(pid: number): boolean;
  /** Release the child-side pipe and PTY references a dropped payload carries. */
  discard(token: unknown): void;
  report(error: unknown): void;
}

interface Waiter {
  resolve(): void;
  reject(error: unknown): void;
}

interface Received {
  readonly payload: OwnerLaunchPayload;
  settled?: Promise<void>;
  released: boolean;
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
  private readonly waiters = new Map<number, Waiter[]>();

  constructor(private readonly host: SpawnReceiptsHost) {}

  get size(): number {
    return this.received.size;
  }

  /** Synchronous: the received set names the child before this task yields. */
  receive(payload: OwnerLaunchPayload): void {
    const entry: Received = { payload, released: false };
    const pid = payload.transport.pid;
    this.received.set(payload.vfsPid, entry);
    this.byPid.set(pid, entry);
    const settled = this.host.open()
      ? this.admit(entry).catch((error: unknown) => this.host.report(error))
      : this.drop(entry);
    entry.settled = settled.finally(() => {
      if (this.byPid.get(pid) === entry) this.byPid.delete(pid);
      for (const waiter of this.takeWaiters(pid)) waiter.resolve();
    });
  }

  /**
   * Resolves once the page has registered the spawned child `pid`, or settled its refusal as a
   * start failure. An embedder that spawned from the page awaits this before using the child's
   * supervisor record: the owner's reply can reach it before the launch payload does.
   */
  admitted(pid: number): Promise<void> {
    const entry = this.byPid.get(pid);
    if (entry?.settled) return entry.settled;
    if (this.host.settled(pid)) return Promise.resolve();
    if (!this.host.open())
      return Promise.reject(new ProcessError(ProcessErrno.SRCH, "process admission is closed"));
    const waiter = Promise.withResolvers<void>();
    const waiters = this.waiters.get(pid);
    if (waiters) waiters.push(waiter);
    else this.waiters.set(pid, [waiter]);
    return waiter.promise;
  }

  private takeWaiters(pid: number): Waiter[] {
    const waiters = this.waiters.get(pid) ?? [];
    this.waiters.delete(pid);
    return waiters;
  }

  /**
   * Join every receipt in progress, then reap whatever the received set still names. Admission
   * is closed first, so a receipt that has not attached yet refuses instead of launching.
   */
  async fence(): Promise<void> {
    await Promise.allSettled(Array.from(this.received.values(), (entry) => entry.settled));
    await Promise.allSettled(Array.from(this.received.values(), (entry) => this.drop(entry)));
    const closed = new ProcessError(ProcessErrno.SRCH, "process admission is closed");
    for (const pid of Array.from(this.waiters.keys()))
      for (const waiter of this.takeWaiters(pid)) waiter.reject(closed);
  }

  private async admit(entry: Received): Promise<void> {
    const { payload } = entry;
    let staged: StagedSuccessor | undefined;
    let registered = false;
    const attached = this.attach(payload).then((filesystem) => {
      staged = filesystem;
      payload.transport.data = {
        ...(payload.transport.data as object | undefined),
        filesystem: filesystem.identity,
      };
    });
    // The admission or the cleanup below joins it; nothing else may observe its rejection.
    attached.catch(() => {});
    const parentPid = workerProcessState(payload.transport).parentPid;
    const request = {
      ...payload.request,
      executable: this.host.executableName(parentPid, payload.request.executable),
    };
    try {
      await this.host.admit(payload.transport, request, {
        attached,
        registered: () => {
          registered = true;
          staged!.publish();
          this.release(entry);
        },
      });
    } catch {
      // The child's start failure is its outcome; the admission already reported it.
    } finally {
      // A refusal that came before the attach finished must still undo that attach.
      await attached.catch(() => {});
      if (!registered) await this.rollback(staged);
      this.release(entry);
    }
  }

  private async attach(payload: OwnerLaunchPayload): Promise<StagedSuccessor> {
    const template = this.host.template(payload.root);
    const filesystem = this.host.filesystem;
    if (!this.host.open() || !template || !filesystem.attachSpawned) {
      await this.exit(payload.vfsPid);
      throw new ProcessError(ProcessErrno.SRCH, "process admission is closed");
    }
    const staged = await filesystem.attachSpawned(template, {
      pid: payload.vfsPid,
      cloned: payload.cloned,
      parentPid: payload.parentVfsPid,
      parentCaller: payload.parentCaller,
    });
    if (this.host.open()) return staged;
    await staged.rollback();
    throw new ProcessError(ProcessErrno.SRCH, "process admission is closed");
  }

  private async rollback(staged: StagedSuccessor | undefined): Promise<void> {
    try {
      await staged?.rollback();
    } catch (error) {
      this.host.report(error);
    }
  }

  /** A payload the page never admits: drop its pipe holds and its kernel record. */
  private async drop(entry: Received): Promise<void> {
    if (entry.released) return;
    for (const token of entry.payload.transport.resources) {
      try {
        this.host.discard(token);
      } catch (error) {
        this.host.report(error);
      }
    }
    try {
      await this.exit(entry.payload.vfsPid);
    } finally {
      this.release(entry);
    }
  }

  private async exit(pid: number): Promise<void> {
    try {
      await this.host.filesystem.exitSpawned?.(pid);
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

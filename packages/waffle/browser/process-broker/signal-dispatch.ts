import {
  directoryProcesses,
  isCollectedProcess,
  peekDirectoryJob,
  peekDirectoryProcess,
  settleDirectoryJobLifetimes,
} from "../../proc/directory.js";
import { OutcomeCell } from "../../proc/outcome.js";
import { requestSignal, type SignalTransport } from "../../proc/signals.js";
import type { ProcessSupervisor } from "../../proc/supervisor.js";
import type { ProcessJob, ProcessRecord, ProcessTable } from "../../proc/table.js";
import { checkedKillSignal, ProcessErrno, ProcessError, Signal } from "../../proc/types.js";
import { workerProcessDirectoryId } from "../../proc/worker-client.js";
import type { OwnerRoots } from "./owner-roots.js";
import type { OwnerSignalResult } from "./process-owner.js";
import type { RootDirectories } from "./root-directories.js";

interface SignalHost {
  suspended(): boolean;
  ready(): Promise<ProcessSupervisor>;
  supervisor(): ProcessSupervisor | undefined;
  revoke(pid: number, directoryId?: string): void;
  wake(): void;
  pumpAndWatch(): void;
  report(error: unknown): void;
}

/** Selects and publishes all winners before handing control back to the supervisor. */
export class SignalDispatch {
  constructor(
    private readonly options: { readonly table: ProcessTable },
    private readonly rootDirectories: RootDirectories,
    private readonly owners: OwnerRoots,
    private readonly host: SignalHost,
  ) {}

  states() {
    return Array.from(this.rootDirectories.transports()).flatMap((root) =>
      Array.from(directoryProcesses(root.directory)),
    );
  }
  private isDirectoryBackedJob(entry: ProcessJob): boolean {
    if (entry.shared) return true;
    const leader =
      entry.leaderPid === undefined ? undefined : this.options.table.get(entry.leaderPid);
    return leader !== undefined && leader.outcome instanceof OutcomeCell;
  }
  private hasProcess(pid: number): boolean {
    for (const root of this.rootDirectories.transports())
      if (peekDirectoryProcess(root.directory, pid)) return true;
    const record = this.options.table.get(pid);
    if (record && !(record.outcome instanceof OutcomeCell)) return true;
    const reserved = this.rootDirectories.reserved(pid);
    return reserved !== undefined && !(reserved.outcome instanceof OutcomeCell);
  }
  private hasJob(
    job: number,
    reserved: readonly { pid: number; signals: SignalTransport }[],
  ): boolean {
    if (reserved.length > 0) return true;
    for (const root of this.rootDirectories.transports())
      if (peekDirectoryJob(root.directory, job)) return true;
    const entry = this.options.table.job(job);
    if (entry && !this.isDirectoryBackedJob(entry)) return true;
    for (const root of this.rootDirectories.reservations())
      if (root.job === job && !(root.outcome instanceof OutcomeCell)) return true;
    return false;
  }
  async kill(pid: number, signal: number): Promise<void> {
    const sig = checkedKillSignal(signal);
    if (sig === 0) {
      if (this.host.suspended() || this.hasProcess(pid)) return;
      throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
    }
    const rootPid = this.ownerRootForPid(pid);
    if (rootPid !== undefined) {
      if (sig === Signal.SIGKILL) return this.killManagedDirect(rootPid, pid);
      const result = await this.signalOwnerPid(rootPid, pid, sig);
      if (!result) return;
      this.reconcileOwnerResult(result, rootPid);
      const supervisor = await this.host.ready();
      if (this.host.suspended()) return;
      this.observeTargets(supervisor, result.pids, sig);
      if (!result.found && !supervisor.get(pid)?.result)
        throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
      return;
    }
    const direct = sig === Signal.SIGKILL ? this.directTarget(pid) : undefined;
    if (direct) {
      this.publishDirectKill(direct);
      this.host.wake();
    }
    const supervisor = await this.host.ready();
    if (this.host.suspended()) return;
    if (direct && supervisor.get(pid)) supervisor.observeSignal(pid, sig);
    else supervisor.kill(pid, sig);
  }
  async killJob(
    job: number,
    signal: number,
    reserved: readonly { pid: number; signals: SignalTransport }[] = [],
  ): Promise<void> {
    const sig = checkedKillSignal(signal);
    if (sig === 0) {
      if (this.host.suspended() || this.hasJob(job, reserved)) return;
      throw new ProcessError(ProcessErrno.SRCH, `unknown job ${job}`);
    }
    const roots = this.ownerRootsForJob(job);
    const published = new Set<number>();
    for (const rootPid of roots) {
      const result = await this.signalOwnerJob(rootPid, job, sig);
      if (!result) return;
      this.revokeOwnerResult(result, rootPid);
      for (const pid of result.pids) published.add(pid);
    }
    const direct = this.directJobTargets(job, published, reserved);
    if (sig === Signal.SIGKILL) {
      for (const target of direct) {
        this.publishDirectKill(target.signals);
        published.add(target.pid);
      }
    }
    if (roots.length > 0 || (sig === Signal.SIGKILL && direct.length > 0)) this.host.wake();
    const supervisor = await this.host.ready();
    if (this.host.suspended()) return;
    this.observeTargets(supervisor, published, sig);
    if (sig !== Signal.SIGKILL && direct.length > 0) this.deliverDirectJob(supervisor, direct, sig);
  }
  async publishProcessSignal(
    pid: number,
    signal: number,
    captured: ProcessRecord,
  ): Promise<boolean> {
    const rootPid = captured.rootPid;
    if (rootPid !== undefined && this.owners.rootKey(rootPid) !== undefined) {
      const result = await this.owners.signalPid(rootPid, pid, signal);
      this.reconcileOwnerResult(result, rootPid);
      const supervisor = this.host.supervisor();
      if (supervisor) this.observeTargets(supervisor, result.pids, signal);
      return result.delivered;
    }
    const supervisor = this.host.supervisor();
    if (!supervisor || supervisor.get(pid) !== captured) return false;
    supervisor.kill(pid, signal);
    this.host.wake();
    return true;
  }
  /**
   * A physical stop's SIGKILL is a courtesy to a polling guest: if publishing it throws, the
   * stop reports that and goes on, so the worker is still fenced and terminated.
   */
  signalStop(pid: number): void {
    try {
      this.publishStopSignal(pid);
    } catch (error) {
      this.host.report(error);
    }
  }
  /** Publication only, as at disposal: no revocation, supervisor callback or wake. */
  private publishStopSignal(pid: number): void {
    const target =
      this.states().find((state) => state.pid === pid)?.signals ??
      this.options.table.get(pid) ??
      this.rootDirectories.reserved(pid);
    if (target) this.publishDirectKill(target);
  }
  private publishDirectKill(target: SignalTransport): void {
    requestSignalIfPresent(target, Signal.SIGKILL);
  }
  deliverManaged(pid: number, signal: number): void {
    void this.deliverManagedPid(pid, signal).catch((error) => {
      if (!this.host.suspended() && !this.owners.fault()) this.host.report(error);
    });
  }
  deliverManagedJob(job: number, signal: number): void {
    void this.deliverManagedGroup(job, signal).catch((error) => {
      if (!this.host.suspended() && !this.owners.fault()) this.host.report(error);
    });
  }
  revokeAndWake(pid: number, directoryId?: string): void {
    this.host.revoke(pid, directoryId);
    this.host.wake();
  }
  handleOwnerNotice(
    directoryId: string | undefined,
    pids: readonly number[],
    fatalPids: readonly number[],
    signal: number,
  ): void {
    for (const pid of fatalPids) this.host.revoke(pid, directoryId);
    this.host.wake();
    if (this.host.suspended()) return;
    const supervisor = this.host.supervisor();
    if (supervisor) this.observeTargets(supervisor, pids, signal);
    this.host.pumpAndWatch();
  }
  private async deliverManagedPid(pid: number, signal: number): Promise<void> {
    const sig = checkedKillSignal(signal);
    if (sig === 0) return;
    const rootPid = this.ownerRootForPid(pid);
    if (rootPid === undefined) return;
    const result = await this.owners.signalPid(rootPid, pid, sig);
    this.reconcileOwnerResult(result, rootPid);
    if (this.host.suspended()) return;
    const supervisor = this.host.supervisor();
    if (supervisor) this.observeTargets(supervisor, result.pids, sig);
  }
  private async deliverManagedGroup(job: number, signal: number): Promise<void> {
    const sig = checkedKillSignal(signal);
    if (sig === 0) return;
    const roots = this.ownerRootsForJob(job);
    if (roots.length === 0) return;
    const published = new Set<number>();
    for (const rootPid of roots) {
      const result = await this.owners.signalJob(rootPid, job, sig);
      this.revokeOwnerResult(result, rootPid);
      for (const pid of result.pids) published.add(pid);
    }
    this.host.wake();
    if (this.host.suspended()) return;
    const supervisor = this.host.supervisor();
    if (supervisor) this.observeTargets(supervisor, published, sig);
  }
  private observeTargets(
    supervisor: ProcessSupervisor,
    pids: Iterable<number>,
    signal: number,
  ): void {
    for (const pid of pids) if (supervisor.get(pid)) supervisor.observeSignal(pid, signal);
  }
  private directTarget(pid: number): SignalTransport | undefined {
    const record = this.options.table.get(pid);
    if (record && !(record.outcome instanceof OutcomeCell)) return record;
    const reserved = this.rootDirectories.reserved(pid);
    return reserved && !(reserved.outcome instanceof OutcomeCell) ? reserved : undefined;
  }
  private directJobTargets(
    job: number,
    seen: ReadonlySet<number>,
    reserved: readonly { pid: number; signals: SignalTransport }[],
  ): { readonly pid: number; readonly signals: SignalTransport }[] {
    const targets: { readonly pid: number; readonly signals: SignalTransport }[] = [];
    const added = new Set(seen);
    for (const record of this.options.table.values()) {
      if (record.job !== job || record.outcome instanceof OutcomeCell || added.has(record.pid))
        continue;
      added.add(record.pid);
      targets.push({ pid: record.pid, signals: record });
    }
    for (const root of this.rootDirectories.reservations()) {
      if (root.job !== job || root.outcome instanceof OutcomeCell || added.has(root.pid)) continue;
      added.add(root.pid);
      targets.push({ pid: root.pid, signals: root });
    }
    for (const entry of reserved) {
      if (added.has(entry.pid)) continue;
      added.add(entry.pid);
      targets.push(entry);
    }
    return targets;
  }
  private deliverDirectJob(
    supervisor: ProcessSupervisor,
    targets: readonly { readonly pid: number }[],
    signal: number,
  ): void {
    for (const target of targets)
      if (supervisor.get(target.pid)) supervisor.kill(target.pid, signal);
  }
  private ownerRootForPid(pid: number): number | undefined {
    for (const [rootPid, root] of this.rootDirectories.entries()) {
      if (this.owners.rootKey(rootPid) === undefined) continue;
      if (peekDirectoryProcess(root.directory, pid)) return rootPid;
    }
    return undefined;
  }
  private ownerRootsForJob(job: number): number[] {
    const roots: number[] = [];
    for (const [rootPid, root] of this.rootDirectories.entries()) {
      if (this.owners.rootKey(rootPid) === undefined) continue;
      if (peekDirectoryJob(root.directory, job)) {
        roots.push(rootPid);
        continue;
      }
      if (Array.from(directoryProcesses(root.directory)).some((state) => state.job === job))
        roots.push(rootPid);
    }
    return roots;
  }
  private async killManagedDirect(rootPid: number, pid: number): Promise<void> {
    const { found, pids } = this.publishManagedDirectKill(rootPid, pid);
    const supervisor = await this.host.ready();
    if (this.host.suspended()) return;
    this.observeTargets(supervisor, pids, Signal.SIGKILL);
    if (!found && !supervisor.get(pid)?.result)
      throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
  }
  private publishManagedDirectKill(
    rootPid: number,
    pid: number,
  ): { readonly found: boolean; readonly pids: readonly number[] } {
    const root = this.rootDirectories.transportFor(rootPid);
    const state = root ? this.findDirectoryState(root.directory, pid) : undefined;
    if (!root || !state) return { found: false, pids: [] };
    this.publishDirectKill(state.signals);
    const swept: number[] = [];
    settleDirectoryJobLifetimes(root.directory, swept);
    const directoryId = workerProcessDirectoryId(root);
    const pids: number[] = [pid];
    this.host.revoke(pid, directoryId);
    for (const sweptPid of swept) {
      this.host.revoke(sweptPid, directoryId);
      if (sweptPid !== pid) pids.push(sweptPid);
    }
    this.host.wake();
    return { found: true, pids };
  }
  private findDirectoryState(directory: SharedArrayBuffer, pid: number) {
    for (const state of directoryProcesses(directory)) if (state.pid === pid) return state;
    return undefined;
  }
  private async signalOwnerPid(
    rootPid: number,
    pid: number,
    signal: number,
  ): Promise<OwnerSignalResult | undefined> {
    try {
      return await this.owners.signalPid(rootPid, pid, signal);
    } catch (error) {
      if (this.host.suspended() && !this.owners.fault()) return undefined;
      throw error;
    }
  }
  private async signalOwnerJob(
    rootPid: number,
    job: number,
    signal: number,
  ): Promise<OwnerSignalResult | undefined> {
    try {
      return await this.owners.signalJob(rootPid, job, signal);
    } catch (error) {
      if (this.host.suspended() && !this.owners.fault()) return undefined;
      throw error;
    }
  }
  private revokeOwnerResult(result: OwnerSignalResult, rootPid: number): void {
    const root = this.rootDirectories.transportFor(rootPid);
    const directoryId = root ? workerProcessDirectoryId(root) : undefined;
    for (const pid of result.fatalPids) this.host.revoke(pid, directoryId);
  }
  private reconcileOwnerResult(result: OwnerSignalResult, rootPid: number): void {
    this.revokeOwnerResult(result, rootPid);
    this.host.wake();
  }
}

/** Direct SIGKILL helper for stop, command stop, and runtime suspension paths. */
export function requestSignalIfPresent(
  target: SignalTransport,
  signal: typeof Signal.SIGKILL,
): void {
  try {
    requestSignal(target, signal);
  } catch (error) {
    // Captured members can be collected after enumeration. Their vanished authority
    // must not prevent signalling/fencing the remaining consumers of a job or runtime.
    if (!isCollectedProcess(error)) throw error;
  }
}

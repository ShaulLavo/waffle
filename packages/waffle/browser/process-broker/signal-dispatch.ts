import {
  directoryProcesses,
  isCollectedProcess,
  peekDirectoryJob,
  peekDirectoryProcess,
  settleDirectoryJobLifetimes,
} from "../../proc/directory.js";
import { OutcomeCell } from "../../proc/outcome.js";
import {
  requestSignal,
  wakeParkWord,
  type SignalTransport,
  SignalAction,
} from "../../proc/signals.js";
import type { ProcessSupervisor } from "../../proc/supervisor.js";
import type { ProcessJob, ProcessRecord, ProcessTable } from "../../proc/table.js";
import {
  ProcessExitKind,
  checkedKillSignal,
  ProcessErrno,
  ProcessError,
  Signal,
} from "../../proc/types.js";
import { workerProcessDirectoryId } from "../../proc/worker-client.js";
import type { OwnerRoots } from "./owner-roots.js";
import type { OwnerSignalResult } from "./process-owner.js";
import type { RootDirectories } from "./root-directories.js";

interface SignalHost {
  suspended(): boolean;
  ready(): Promise<ProcessSupervisor>;
  supervisor(): ProcessSupervisor | undefined;
  holdJobObservation(job: number): () => void;
  revoke(pid: number, directoryId?: string): void;
  wake(): void;
  pumpAndWatch(): void;
  report(error: unknown): void;
}

/** Selects and publishes all winners before handing control back to the supervisor. */
export class SignalDispatch {
  /**
   * Tagged synchronous revocation failures for signaled owner-managed processes whose
   * ProcessRecord was reaped before a racing fatal `signal-notice` arrived, bounded by root
   * lifetime and broker disposal.
   */
  private readonly removedRevocationFailures = new Map<
    number,
    { readonly rootPid: number; readonly error: unknown }
  >();
  private readonly stopTrackingRemoved: () => void;
  /** Per-pid non-recycled park words (e.g. `NET_WORD_PARK`) woken on direct signals/stops. */
  private readonly parks = new Map<number, Set<Int32Array>>();
  constructor(
    private readonly options: { readonly table: ProcessTable },
    private readonly rootDirectories: RootDirectories,
    private readonly owners: OwnerRoots,
    private readonly host: SignalHost,
  ) {
    this.stopTrackingRemoved = options.table.onRemove((record) => this.recordRemoved(record));
  }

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
    if (entry && (!this.isDirectoryBackedJob(entry) || this.hasPlainJobMember(entry))) return true;
    for (const root of this.rootDirectories.reservations())
      if (root.job === job && !this.isOwnerManagedRoot(root)) return true;
    return false;
  }
  private hasPlainJobMember(entry: ProcessJob): boolean {
    for (const pid of entry.members) {
      const record = this.options.table.get(pid);
      if (record && !(record.outcome instanceof OutcomeCell)) return true;
    }
    return false;
  }
  private isOwnerManagedRecord(record: ProcessRecord): boolean {
    return (
      record.outcome instanceof OutcomeCell &&
      record.rootPid !== undefined &&
      this.owners.rootKey(record.rootPid) !== undefined
    );
  }
  private isOwnerManagedRoot(root: { readonly pid: number; readonly outcome: unknown }): boolean {
    return root.outcome instanceof OutcomeCell && this.owners.rootKey(root.pid) !== undefined;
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
      this.publishDirectKill(pid, direct);
      this.runOptional(() => this.host.wake());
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
    return this.dispatchJob(job, sig, reserved, true);
  }
  private recordRemoved(record: ProcessRecord): void {
    if (
      !record.revocationFailure ||
      record.rootPid === undefined ||
      record.result?.kind !== ProcessExitKind.SIGNALED ||
      !(record.outcome instanceof OutcomeCell) ||
      this.owners.rootKey(record.rootPid) === undefined
    )
      return;
    this.removedRevocationFailures.set(record.pid, {
      rootPid: record.rootPid,
      error: record.revocationFailure.error,
    });
  }
  clearRoot(rootPid: number): void {
    for (const [pid, entry] of this.removedRevocationFailures)
      if (entry.rootPid === rootPid) this.removedRevocationFailures.delete(pid);
  }
  registerPark(pid: number, park: Int32Array): () => void {
    let set = this.parks.get(pid);
    if (!set) {
      set = new Set();
      this.parks.set(pid, set);
    }
    set.add(park);
    const record = this.options.table.get(pid);
    if (record) record.park = park;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.parks.get(pid);
      current?.delete(park);
      if (current && current.size === 0) this.parks.delete(pid);
      const liveRecord = this.options.table.get(pid);
      if (liveRecord && liveRecord.park === park) {
        liveRecord.park = current?.values().next().value;
      }
    };
  }
  clear(): void {
    this.removedRevocationFailures.clear();
    this.parks.clear();
    this.stopTrackingRemoved();
  }
  private async dispatchJob(
    job: number,
    sig: number,
    reserved: readonly { pid: number; signals: SignalTransport }[],
    requireSupervisor: boolean,
  ): Promise<void> {
    if (this.host.suspended()) return;
    const roots = this.ownerRootsForJob(job);
    const ownerResults: { readonly rootPid: number; readonly result: OwnerSignalResult }[] = [];
    const published = new Set<number>();
    const releaseHold = roots.length > 0 ? this.host.holdJobObservation(job) : undefined;
    let shouldWake = false;
    try {
      // Publish disjoint non-owner targets before signaling the owner so neither the periodic pump
      // nor a fast managed worker exit can trigger revocations while plain targets lack an outcome.
      shouldWake = this.publishDirectJobTargets(job, sig, published, reserved, roots.length > 0);
      const pending = roots.map((rootPid) =>
        this.signalOwnerJob(rootPid, job, sig).then((result) => ({ rootPid, result })),
      );
      for (const entry of await Promise.all(pending)) {
        if (!entry.result) return;
        ownerResults.push({ rootPid: entry.rootPid, result: entry.result });
        for (const pid of entry.result.pids) published.add(pid);
      }
      if (this.host.suspended()) return;
      if (roots.length > 0) {
        shouldWake = true;
        this.publishDirectJobTargets(job, sig, published, reserved, false);
      }
    } finally {
      releaseHold?.();
      if (releaseHold && !this.host.suspended()) this.runOptional(() => this.host.pumpAndWatch());
    }
    for (const { rootPid, result } of ownerResults) this.revokeOwnerResult(result, rootPid);
    if (!requireSupervisor) return this.finishManagedJob(published, sig, shouldWake);
    if (shouldWake) this.runOptional(() => this.host.wake());
    const supervisor = await this.host.ready();
    if (this.host.suspended()) return;
    this.observeTargets(supervisor, published, sig);
  }
  private publishDirectJobTargets(
    job: number,
    sig: number,
    published: Set<number>,
    reserved: readonly { pid: number; signals: SignalTransport }[],
    skipManagedReserved: boolean,
  ): boolean {
    const direct = this.directJobTargets(job, published, reserved, skipManagedReserved);
    for (const target of direct) {
      this.publishDirectJobTarget(target.pid, target.signals, sig);
      published.add(target.pid);
    }
    return direct.length > 0;
  }
  private finishManagedJob(published: ReadonlySet<number>, sig: number, shouldWake: boolean): void {
    const supervisor = this.host.suspended() ? undefined : this.host.supervisor();
    if (supervisor) this.observeTargets(supervisor, published, sig);
    if (shouldWake) this.runOptional(() => this.host.wake());
  }
  private publishDirectJobTarget(pid: number, target: SignalTransport, signal: number): void {
    if (signal === Signal.SIGKILL) return this.publishDirectKill(pid, target);
    const { transport, primary } = this.withPark(pid, target);
    const woke = publishFallbackSignal(transport, signal);
    if (woke) this.wakeParks(pid, primary);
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
    this.runOptional(() => this.host.wake());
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
    if (target) this.publishDirectKill(pid, target);
    else this.wakeParks(pid);
  }
  private publishDirectKill(pid: number, target: SignalTransport): void {
    const { transport, primary } = this.withPark(pid, target);
    requestSignalIfPresent(transport, Signal.SIGKILL);
    this.wakeParks(pid, primary);
  }
  private withPark(
    pid: number,
    target: SignalTransport,
  ): { readonly transport: SignalTransport; readonly primary: Int32Array | undefined } {
    const primary = target.park ?? this.parks.get(pid)?.values().next().value;
    if (!primary || target.park === primary) return { transport: target, primary };
    return { transport: { ...target, park: primary }, primary };
  }
  private wakeParks(pid: number, skip?: Int32Array): void {
    const set = this.parks.get(pid);
    if (!set) return;
    for (const park of set) {
      if (park !== skip) wakeParkWord(park);
    }
  }
  deliverManaged(pid: number, signal: number): void {
    void this.deliverManagedPid(pid, signal).catch((error) => {
      if (!this.host.suspended() && !this.owners.fault()) this.host.report(error);
    });
  }
  deliverManagedJob(job: number, signal: number): void {
    const sig = checkedKillSignal(signal);
    if (sig === 0) return;
    void this.dispatchJob(job, sig, [], false).catch((error) => {
      if (!this.host.suspended() && !this.owners.fault()) this.host.report(error);
    });
  }
  revokeAndWake(pid: number, directoryId?: string): void {
    this.host.revoke(pid, directoryId);
    this.wakeParks(pid);
    this.runOptional(() => this.host.wake());
  }
  handleOwnerNotice(
    directoryId: string | undefined,
    pids: readonly number[],
    fatalPids: readonly number[],
    signal: number,
  ): void {
    const failures: unknown[] = [];
    for (const pid of fatalPids)
      this.runRequired(() => this.host.revoke(pid, directoryId), failures);
    const supervisor = this.host.suspended() ? undefined : this.host.supervisor();
    if (supervisor) this.observeTargetsSafely(supervisor, pids, signal, failures);
    this.runOptional(() => this.host.wake());
    if (!this.host.suspended()) this.runOptional(() => this.host.pumpAndWatch());
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "Host signal reconciliation failed");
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
  private observeTargets(
    supervisor: ProcessSupervisor,
    pids: Iterable<number>,
    signal: number,
  ): void {
    for (const pid of pids) if (supervisor.get(pid)) supervisor.observeSignal(pid, signal);
  }
  private observeTargetsSafely(
    supervisor: ProcessSupervisor,
    pids: Iterable<number>,
    signal: number,
    failures: unknown[],
  ): void {
    const recordFailure = (error: unknown) => failures.push(error);
    for (const pid of pids) {
      this.runRequired(
        () => this.observeTargetSafely(supervisor, pid, signal, recordFailure),
        failures,
      );
    }
  }
  private observeTargetSafely(
    supervisor: ProcessSupervisor,
    pid: number,
    signal: number,
    onFailure: (error: unknown) => void,
  ): void {
    if (supervisor.get(pid)) {
      supervisor.observeSignal(pid, signal, onFailure);
      return;
    }
    const removed = this.removedRevocationFailures.get(pid);
    if (removed) onFailure(removed.error);
  }
  private runRequired(step: () => void, failures: unknown[]): void {
    try {
      step();
    } catch (error) {
      failures.push(error);
    }
  }
  private runOptional(step: () => void): void {
    try {
      step();
    } catch (error) {
      this.host.report(error);
    }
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
    skipManagedReserved: boolean,
  ): { readonly pid: number; readonly signals: SignalTransport }[] {
    const targets: { readonly pid: number; readonly signals: SignalTransport }[] = [];
    const added = new Set(seen);
    for (const record of this.options.table.values()) {
      if (record.job !== job || added.has(record.pid) || this.isOwnerManagedRecord(record))
        continue;
      added.add(record.pid);
      targets.push({ pid: record.pid, signals: record });
    }
    for (const root of this.rootDirectories.reservations()) {
      if (root.job !== job || added.has(root.pid) || this.isOwnerManagedRoot(root)) continue;
      added.add(root.pid);
      targets.push({ pid: root.pid, signals: root });
    }
    for (const entry of reserved) {
      if (added.has(entry.pid)) continue;
      if (skipManagedReserved && this.ownerRootForPid(entry.pid) !== undefined) continue;
      added.add(entry.pid);
      targets.push(entry);
    }
    return targets;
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
    this.publishDirectKill(pid, state.signals);
    const swept: number[] = [];
    settleDirectoryJobLifetimes(root.directory, swept);
    const directoryId = workerProcessDirectoryId(root);
    const pids: number[] = [pid];
    this.host.revoke(pid, directoryId);
    for (const sweptPid of swept) {
      this.host.revoke(sweptPid, directoryId);
      this.wakeParks(sweptPid);
      if (sweptPid !== pid) pids.push(sweptPid);
    }
    this.runOptional(() => this.host.wake());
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
    this.runOptional(() => this.host.wake());
  }
}

/** Non-owner fallback for plain records and unattached reservations outside any owner root. */
function publishFallbackSignal(target: SignalTransport, signal: number): boolean {
  try {
    const result = requestSignal(target, signal);
    return result.action === SignalAction.DEFAULT || result.action === SignalAction.HANDLED;
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return false;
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

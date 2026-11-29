import {
  directoryProcesses,
  isCollectedProcess,
  peekDirectoryJob,
  peekDirectoryProcess,
} from "../../proc/directory.js";
import { isInstance } from "../../proc/intrinsics.js";
import { OutcomeCell, readOutcome } from "../../proc/outcome.js";
import { requestSignal, type SignalTransport } from "../../proc/signals.js";
import type { ProcessSupervisor } from "../../proc/supervisor.js";
import type { ProcessJob, ProcessRecord, ProcessTable } from "../../proc/table.js";
import { checkedKillSignal, ProcessErrno, ProcessError } from "../../proc/types.js";
import type { RootDirectories } from "./root-directories.js";

interface SignalHost {
  suspended(): boolean;
  supervisor(): ProcessSupervisor | undefined;
  revoke(pid: number): void;
  wake(): void;
  report(error: unknown): void;
}

/** Selects and publishes all winners before handing control back to the supervisor. */
export class SignalDispatch {
  constructor(
    private readonly options: { readonly table: ProcessTable },
    private readonly rootDirectories: RootDirectories,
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
    return leader !== undefined && isInstance(leader.outcome, OutcomeCell);
  }
  private hasProcess(pid: number): boolean {
    for (const root of this.rootDirectories.transports())
      if (peekDirectoryProcess(root.directory, pid)) return true;
    const record = this.options.table.get(pid);
    if (record && !isInstance(record.outcome, OutcomeCell)) return true;
    const reserved = this.rootDirectories.reserved(pid);
    return reserved !== undefined && !isInstance(reserved.outcome, OutcomeCell);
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
      if (root.job === job && !isInstance(root.outcome, OutcomeCell)) return true;
    return false;
  }
  selectProcess(pid: number, signal: number): { signal: number; found: boolean } | undefined {
    const sig = checkedKillSignal(signal);
    if (sig === 0) {
      if (this.host.suspended() || this.hasProcess(pid)) return;
      throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
    }
    return { signal: sig, found: this.publishProcessSignal(pid, sig) };
  }
  publishProcessSignal(pid: number, signal: number, captured?: ProcessRecord): boolean {
    const target =
      captured ??
      this.states().find((state) => state.pid === pid)?.signals ??
      this.options.table.get(pid) ??
      this.rootDirectories.reserved(pid);
    if (!target) return false;
    requestSignal(target, signal);
    if (readOutcome(target.outcome)?.kind === "signaled") this.host.revoke(pid);
    this.host.wake();
    const supervisor = captured ? this.host.supervisor() : undefined;
    if (captured && supervisor?.get(pid) === captured) supervisor.observeSignal(pid, signal);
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
    if (target) requestSignalIfPresent(target, 9);
  }
  selectJob(
    job: number,
    signal: number,
    reserved: readonly { pid: number; signals: SignalTransport }[] = [],
  ): { signal: number; published: ReadonlySet<number> } | undefined {
    const sig = checkedKillSignal(signal);
    if (sig === 0) {
      if (this.host.suspended() || this.hasJob(job, reserved)) return;
      throw new ProcessError(ProcessErrno.SRCH, `unknown job ${job}`);
    }
    const states = this.states().filter((state) => state.job === job);
    const seen = new Set(states.map((state) => state.pid));
    const records = Array.from(this.options.table.values()).filter(
      (record) => record.job === job && !seen.has(record.pid),
    );
    // Generic reservations and admitted legacy processes select all terminal winners before
    // any callback can revoke capabilities. Observation never publishes the signal twice.
    for (const state of states) requestSignalIfPresent(state.signals, sig);
    for (const record of records) requestSignalIfPresent(record, sig);
    const published = new Set(
      states.map((state) => state.pid).concat(records.map((record) => record.pid)),
    );
    const roots = Array.from(this.rootDirectories.reservations()).filter(
      (root) => root.job === job && !published.has(root.pid),
    );
    const reservations = roots
      .map<{ pid: number; signals: SignalTransport }>((root) => ({ pid: root.pid, signals: root }))
      .concat(reserved);
    for (const target of reservations)
      if (!published.has(target.pid)) {
        requestSignalIfPresent(target.signals, sig);
        published.add(target.pid);
      }
    // Directory reservations can own pipe endpoints before a spawn message reaches the
    // supervisor. Freeze those rows too, after every member has selected its outcome.
    for (const state of states) {
      try {
        if (readOutcome(state.signals.outcome)?.kind === "signaled") this.host.revoke(state.pid);
      } catch (error) {
        if (!isCollectedProcess(error)) throw error;
      }
    }
    this.host.wake();
    return { signal: sig, published };
  }
}

export function requestSignalIfPresent(target: SignalTransport, signal: number): void {
  try {
    requestSignal(target, signal);
  } catch (error) {
    // Captured members can be collected after enumeration. Their vanished authority
    // must not prevent signalling/fencing the remaining consumers of a job or runtime.
    if (!isCollectedProcess(error)) throw error;
  }
}

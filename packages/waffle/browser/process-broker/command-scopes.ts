import { requestSignalIfPresent } from "./signal-dispatch.js";
import { bytes, type RuntimeReservations } from "../../memory/reservations.js";
import {
  commandExecTransfer,
  commandTransferFailed,
  initializeCommandExec,
  readCommandTransferFailure,
} from "../../proc/command-transfer.js";
import { controlLoad } from "../../proc/control.js";
import {
  collectDirectoryJob,
  directoryCapacity,
  directoryGroups,
  directoryProcesses,
  idleDirectoryAdmission,
  isCollectedProcess,
  type directoryJob,
} from "../../proc/directory.js";
import { atomicsWaitAsync } from "../../proc/intrinsics/host.js";
import { readOutcome } from "../../proc/outcome.js";
import { PipePublicationRegistry, type PipeEndpointHandle } from "../../proc/pipes.js";
import { TTY_TABLE_BYTES } from "../../proc/tty/table.js";
import { WorkerPipeHost } from "../../proc/worker-pipes.js";
import type { CommandPrograms } from "../../proc/registry.js";
import type { ProcessSupervisor } from "../../proc/supervisor.js";
import { ProcessErrno, ProcessError } from "../../proc/types.js";
import {
  wakeWorkerProcess,
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js";
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js";

interface CommandRootState {
  readonly root: WorkerProcessTransport;
  programs: CommandPrograms;
  readonly pending: Set<Promise<void>>;
  readonly failures: Map<WorkerProcessTransport, unknown>;
  stopped: boolean;
}

/** Command directories own transfer joins and job collection until their root retires. */
export class CommandScopes {
  #roots?: Map<number, CommandRootState>;

  register(
    transport: WorkerProcessTransport,
    options: { filesystem?: FilesystemIdentity },
    programs: CommandPrograms,
    owner: { readonly reservations: RuntimeReservations },
  ): void {
    const processCapacity = directoryCapacity(transport.directory);
    const registry = new PipePublicationRegistry({
      processCapacity,
      cellsPerProcess: 16,
      maxCells: Math.min(processCapacity * 128, 1 << 16),
      wake: workerProcessState(transport).wake,
      allocate: (length, maximum) =>
        owner.reservations.buffer("pipe-registry", {
          kind: "growable-buffer",
          initial: length,
          maximum: bytes(maximum),
        }),
    });
    const ttyTable = owner.reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(TTY_TABLE_BYTES),
    });
    initializeCommandExec(transport);
    transport.data = {
      filesystem: options.filesystem,
      pipeRegistry: registry.handle(),
      ttyTable: { buffer: ttyTable },
    };
    (this.#roots ??= new Map()).set(transport.pid, {
      root: transport,
      programs,
      pending: new Set(),
      failures: new Map(),
      stopped: false,
    });
  }

  /** The pipe host of an admitted command root. */
  pipeHost(
    transport: WorkerProcessTransport,
    registry: PipePublicationRegistry | undefined,
    notice: (handle: PipeEndpointHandle) => void,
    owner: { readonly reservations: RuntimeReservations },
  ): WorkerPipeHost {
    if (!registry || !this.rootFor(transport.pid)) throw new Error("Command root is not admitted");
    return new WorkerPipeHost({
      transport,
      registry,
      notice,
      allocateShared: (length) =>
        owner.reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
    });
  }

  /** Whether `pid` was a live command root. */
  delete(pid: number): boolean {
    return this.#roots?.delete(pid) ?? false;
  }

  clear(): void {
    this.#roots?.clear();
  }

  /** Every live command root's own transport. */
  roots(): WorkerProcessTransport[] {
    return Array.from(this.#roots?.values() ?? [], (scope) => scope.root);
  }

  rootFor(pid: number): WorkerProcessTransport | undefined {
    return this.#roots?.get(pid)?.root;
  }

  programsFor(pid: number | undefined): CommandPrograms | undefined {
    return pid === undefined ? undefined : this.#roots?.get(pid)?.programs;
  }

  setPrograms(pid: number, programs: CommandPrograms): void {
    const scope = this.#roots?.get(pid);
    if (scope) scope.programs = programs;
  }

  contains(transport: WorkerProcessTransport): boolean {
    return this.commandScope(transport) !== undefined;
  }

  admissionClosed(transport: WorkerProcessTransport): boolean {
    const scope = this.commandScope(transport);
    return scope !== undefined && this.commandAdmissionClosed(scope);
  }

  *cleanupFences(): Iterable<{ pending: Promise<unknown>; failure(): Error | undefined }> {
    for (const scope of this.#roots?.values() ?? []) {
      yield {
        pending: Promise.all(scope.pending),
        failure: () => this.commandCleanupFailure(scope),
      };
    }
  }

  private commandScope(transport: WorkerProcessTransport): CommandRootState | undefined {
    if (!this.#roots?.size) return;
    let rootPid: number;
    try {
      rootPid = workerProcessState(transport).rootPid;
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
      return;
    }
    const scope = this.#roots.get(rootPid);
    if (scope && workerProcessDirectoryId(scope.root) === workerProcessDirectoryId(transport))
      return scope;
  }
  checkAdmission(transport: WorkerProcessTransport): void {
    const scope = this.commandScope(transport);
    if (scope && this.commandAdmissionClosed(scope))
      throw new ProcessError(ProcessErrno.SRCH, "Command is stopping");
  }
  private commandAdmissionClosed(scope: CommandRootState): boolean {
    return (
      scope.stopped ||
      scope.failures.size !== 0 ||
      commandTransferFailed(scope.root.commandTransfer)
    );
  }
  trackTransfer(transport: WorkerProcessTransport, cleanup: () => Promise<void>): Promise<void> {
    const scope = this.commandScope(transport);
    if (!scope) return cleanup();
    const pending = Promise.resolve().then(cleanup);
    scope.pending.add(pending);
    const settle = () => {
      scope.pending.delete(pending);
      wakeWorkerProcess(scope.root);
    };
    void pending.then(settle, (error) => {
      scope.failures.set(transport, error);
      settle();
    });
    return pending;
  }
  private commandCleanupFailure(scope: CommandRootState): Error | undefined {
    if (scope.failures.size) {
      const [cause] = scope.failures.values();
      return new Error("Command transfer cleanup failed", { cause });
    }
    const buffer = scope.root.commandTransfer;
    return buffer ? readCommandTransferFailure(buffer)?.error : undefined;
  }
  async joinExec(transport: WorkerProcessTransport): Promise<void> {
    const scope = this.commandScope(transport);
    const handoff = commandExecTransfer(transport);
    if (!scope || !handoff) return;
    const state = workerProcessState(transport);
    for (;;) {
      const expected = Atomics.load(state.wake, 0);
      const buffer = scope.root.commandTransfer;
      const local = buffer && readCommandTransferFailure(buffer);
      if (
        local?.kind === "exec" &&
        local.pid === transport.pid &&
        local.generation === transport.generation
      )
        throw local.error;
      const staged = controlLoad(handoff);
      if (staged === 0) return;
      for (const [transfer, cause] of scope.failures) {
        if (transfer.pid === transport.pid && transfer.generation === staged)
          throw new Error("Exec transfer cleanup failed", { cause });
      }
      await atomicsWaitAsync(state.wake, 0, expected).value;
    }
  }

  stop(root: WorkerProcessTransport, revoke: (pid: number, directory: string) => void): void {
    const scope = this.#roots?.get(root.pid);
    if (!scope || scope.stopped) return;
    scope.stopped = true;
    this.stopCommandMembers(root, revoke);
    wakeWorkerProcess(root);
  }

  stopJob(
    root: WorkerProcessTransport,
    jobId: number,
    revoke: (pid: number, directory: string) => void,
  ): void {
    if (!this.#roots?.has(root.pid)) return;
    this.stopCommandMembers(root, revoke, jobId);
    wakeWorkerProcess(root);
  }

  private stopCommandMembers(
    root: WorkerProcessTransport,
    revoke: (pid: number, directory: string) => void,
    jobId?: number,
  ): void {
    const members = Array.from(directoryProcesses(root.directory)).filter((state) => {
      try {
        return (
          state.pid !== root.pid &&
          (jobId === undefined || state.job === jobId) &&
          !readOutcome(state.signals.outcome)
        );
      } catch (error) {
        if (!isCollectedProcess(error)) throw error;
        return false;
      }
    });
    for (const state of members) requestSignalIfPresent(state.signals, 9);
    for (const state of members) {
      try {
        revoke(state.pid, workerProcessDirectoryId(root));
      } catch (error) {
        if (!isCollectedProcess(error)) throw error;
      }
    }
  }
  checkCleanup(
    root: WorkerProcessTransport,
    supervisor: ProcessSupervisor | undefined,
    mayCollect: boolean,
    revoke: (pid: number, directory: string) => void,
    pump: () => void,
    pendingOutput: () => number | undefined,
  ): boolean {
    const scope = this.#roots?.get(root.pid);
    if (!scope || !supervisor) throw new Error("Command root is not admitted");
    const version = idleDirectoryAdmission(root.directory);
    if (scope.stopped) this.stopCommandMembers(root, revoke);
    pump();
    const failure = this.commandCleanupFailure(scope);
    if (failure) throw failure;
    const retired = supervisor.rootConsumersRetired(root.pid);
    if (!mayCollect) return false;
    const ownJob = workerProcessState(root).job;
    for (const group of directoryGroups(root.directory)) {
      if (group.id !== ownJob) this.collectCommandJob(root, supervisor, group);
    }
    return (
      retired &&
      scope.pending.size === 0 &&
      !Array.from(directoryGroups(root.directory)).some((group) => group.id !== ownJob) &&
      !pendingOutput() &&
      version !== undefined &&
      idleDirectoryAdmission(root.directory) === version
    );
  }

  checkJobCleanup(
    root: WorkerProcessTransport,
    supervisor: ProcessSupervisor | undefined,
    jobId: number,
    mayCollect: boolean,
    jobStopped: boolean,
    revoke: (pid: number, directory: string) => void,
    pump: () => void,
  ): boolean {
    const scope = this.#roots?.get(root.pid);
    if (!scope || !supervisor) throw new Error("Command root is not admitted");
    if (jobStopped) this.stopCommandMembers(root, revoke, jobId);
    pump();
    const failure = this.commandCleanupFailure(scope);
    if (failure) throw failure;
    if (!mayCollect) return false;
    for (const group of directoryGroups(root.directory)) {
      if (group.id === jobId) this.collectCommandJob(root, supervisor, group);
    }
    if (supervisor.job(jobId)) return false;
    for (const group of directoryGroups(root.directory)) {
      if (group.id === jobId) return false;
    }
    return scope.pending.size === 0;
  }
  private collectCommandJob(
    root: WorkerProcessTransport,
    supervisor: ProcessSupervisor,
    group: ReturnType<typeof directoryJob>,
  ): void {
    try {
      if (!supervisor.job(group.id)) {
        if (controlLoad(group.pending) === 0)
          collectDirectoryJob(root.directory, group.slot, group.id);
        return;
      }
      if (supervisor.jobCleanupReady(root.pid, group.id)) supervisor.reapJob(root.pid, group.id);
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
    }
  }
}

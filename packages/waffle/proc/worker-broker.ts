import { commandExecTransfer } from "./command-transfer.js";
import { captureNativeReturn } from "./observation.js";
import { EXEC_COMPLETION_BYTES, publishExecCompletion } from "./exec.js";
import { allocateSharedControl } from "../memory/control.ts";
import { atomicsWaitAsync, isSharedArrayBuffer } from "./intrinsics/host.js";
import { WorkerExecutableAccess, rejectWorkerAccess } from "./worker-access.js";
import { startFailure, spawnError } from "./start-failure.js";
import { describeStartError } from "./start-diagnostic.ts";
import {
  collectDirectoryProcess,
  collectDirectoryJob,
  directoryProcesses,
  directoryGroups,
  findDirectoryJob,
  isCollectedProcess,
  settleDirectoryJobLifetimes,
} from "./directory.js";
import { controlLoad, controlStore, controlCas, type ControlCells } from "./control.js";
import { DescriptorTable, type Resource } from "../core/descriptors.js";
import type { ExecutableCwdContext } from "../vfs/types.js";
import { claimOutcome, readOutcome } from "./outcome.js";
import {
  reportProcessAdmission,
  type ProcessAdmissionEvent,
  type ProcessAdmissionObserver,
} from "./admission.js";
import { pruneSupervisorFatalSignals, requestSignal, type SignalTransport } from "./signals.js";
import type { ProcessSupervisor } from "./supervisor.js";
import {
  ProcessErrno,
  ProcessError,
  checkedProcessCwd,
  type ProcessExit,
  type SpawnRequest,
} from "./types.js";
import {
  confirmWorkerProcessJob,
  installWorkerBindings,
  wakeWorkerProcess,
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "./worker-client.js";

interface SpawnRefusal {
  readonly error: unknown;
  /** The refused child's cleanup, started inside the turn that published the refusal. */
  readonly cleanup: Promise<void>;
}

function closedError(reason: ProcessAdmissionEvent["reason"]): ProcessError {
  if (reason === "unknown-parent")
    return new ProcessError(ProcessErrno.SRCH, "unknown process directory");
  return new ProcessError(ProcessErrno.SRCH, "process admission is closed");
}

function preselectedReason(outcome: ProcessExit | null): ProcessAdmissionEvent["reason"] {
  if (!outcome) return undefined;
  if (outcome.kind === "exited") return "preselected-exit";
  if (outcome.kind === "signaled") return "preselected-signal";
  return "preselected-start-failed";
}

function observeSharedOutcome(
  supervisor: ProcessSupervisor,
  pid: number,
  signals: SignalTransport,
): void {
  const outcome = readOutcome(signals.outcome);
  if (outcome?.kind === "signaled") {
    supervisor.defaultSignal(pid, outcome.code);
    return;
  }
  if (outcome?.kind === "start-failed") {
    supervisor.failStart(pid, { code: outcome.error });
    return;
  }
  if (outcome) {
    supervisor.exit(pid, outcome.code);
    return;
  }
  const signal = controlLoad(signals.requestedSignal, 0);
  if (signal) supervisor.observeSignal(pid, signal);
}

/** Run every teardown step whatever the others throw, and return what they threw, in order. */
export function attemptEach(steps: readonly (() => unknown)[]): unknown[] {
  const failures: unknown[] = [];
  for (const step of steps)
    try {
      step();
    } catch (error) {
      failures.push(error);
    }
  return failures;
}

/** Throw a single failure as it is, and several as one AggregateError. */
export function throwFailures(failures: readonly unknown[], message: string): void {
  if (failures.length > 1) throw new AggregateError(failures, message);
  if (failures.length) throw failures[0];
}

export interface WorkerProcessBrokerOptions {
  /** Reuse the host's supervisor and executable registry, including its legacy Bun children. */
  supervisor(): Promise<ProcessSupervisor>;
  /** The admitted transport for `pid` was replaced or dropped, such as when it was reaped. */
  onTransportChanged?(pid: number): void;
  codec: WorkerDescriptorCodec | ((transport: WorkerProcessTransport) => WorkerDescriptorCodec);
  /** Releases transferred lifetimes even if constructing the importing codec fails. */
  discard?(token: unknown): void;
  /** Optional pipe layer hook; the ownership transport has no dependency on pipe primitives. */
  pumpPipes?(): void;
  /** Fence host work for an identity whose spawn failed before supervisor admission. */
  quiesce?(pid: number, transport: WorkerProcessTransport): void | Promise<void>;
  onError?(error: unknown): void;
  /** Transport admission only; the host owns adapter launch and startup-failure diagnostics. */
  onAdmission?: ProcessAdmissionObserver;
  /** Captures the exact lifetime once the supervisor owns its process record. */
  nativeReturn?(transport: WorkerProcessTransport): () => void;
  onAdmitted?(transport: WorkerProcessTransport): void;
  beforeAdmit?(transport: WorkerProcessTransport): void;
  transferCleanup?(transport: WorkerProcessTransport, cleanup: () => Promise<void>): Promise<void>;
  retireRejected?(transport: WorkerProcessTransport): Promise<void> | undefined;
  canExec?(transport: WorkerProcessTransport): boolean;
  /**
   * Exec admission, before the commit: give the successor its own holds on the described
   * descriptors and its own attached filesystem lane, then return its descriptor tokens. A
   * rejection has already released whatever it took. `active` turns false once the source dies.
   */
  stageExec?(
    transport: WorkerProcessTransport,
    source: WorkerProcessTransport,
    described: readonly unknown[],
    active: () => boolean,
  ): Promise<{
    readonly resources: unknown[];
    readonly stagedCwd?: string | null;
    readonly cwdContext?: ExecutableCwdContext;
  }>;
  /** The exec committed: the staged successor may become visible. */
  publishExec?(transport: WorkerProcessTransport): void;
  /** Release what `stageExec` staged for an exec that did not commit. */
  discardExec?(transport: WorkerProcessTransport): void | Promise<void>;
}

/** The page's side of one owner-committed spawn while admission runs. */
export interface SpawnReceipt {
  /** The child's filesystem attach; a rejection rejects the spawn as a start failure. */
  readonly attached: Promise<void>;
  /** False once the page closed process admission, as a process-owner fault does. */
  open(): boolean;
  /**
   * Join the filesystem attach and undo it, unless the child registered. A refusal joins it
   * before it confirms the child, so no wait sees the child while the attach still holds its
   * kernel record; a rejection is a cleanup failure.
   */
  rollback(): Promise<void>;
  /** The child is registered: publish its kernel record and release its stamp unit. */
  registered(): void;
}

/** Page-side admission over an existing supervisor. Spawns arrive from the process owner
 * already committed; guest messages are notices and exec requests.
 */
export class WorkerProcessBroker {
  private readonly transports = new Map<number, WorkerProcessTransport>();
  private readonly queued = new Map<string, WorkerProcessTransport>();
  /** One root per active directory, not one tombstone per historical process. */
  private readonly directories = new Map<string, WorkerProcessTransport>();
  private readonly failedCleanup = new Set<number>();
  /** Reserved children whose post-reservation failure cleanup owns rollback and resource discard. */
  private readonly pendingAdmittedCleanup = new Set<number>();
  /**
   * The admitted exec request that owns each process's command handoff, until that request
   * confirms it or settles without a replacement. A replayed or refused request for the same
   * generation never confirms a handoff another request owns.
   */
  private readonly execOwners = new Map<number, WorkerProcessTransport>();
  private readonly rejectedCleanup = new Map<
    number,
    { resourcesReleased: boolean; fenced: boolean }
  >();
  private readonly ownedJobs = new Map<string, Promise<void>>();
  private acknowledgingJob?: number;
  private supervisor?: ProcessSupervisor;
  private activation?: Promise<ProcessSupervisor>;
  private stopListening?: () => void;
  private disposed = false;
  // Preserve admission ordering while the optional supervisor chunk is still loading.
  private admission: Promise<void> = Promise.resolve();
  /** Owner-committed spawns from receipt to settlement, including their rejection cleanup. */
  private readonly spawning = new Set<Promise<void>>();
  private readonly heldJobs = new Map<number, number>();
  private readonly accesses = new WorkerExecutableAccess({
    active: (sender) => !this.disposed && this.get(sender.pid) !== undefined,
    check: async (sender, path, cwd, active, onCancel) => {
      const supervisor = await this.ready();
      active();
      const wake = new Int32Array(allocateSharedControl(4));
      const id = supervisor.accessStart(sender.pid, path, cwd, wake);
      if (id < 0) return id;
      let cancelled = false,
        retired = false;
      const stop = supervisor.registerRevocation(sender.pid, () =>
        this.accesses.revoke(sender.pid, workerProcessDirectoryId(sender)),
      );
      const retire = () => {
        if (retired) return;
        retired = true;
        try {
          supervisor.accessCancel(sender.pid, id);
        } catch (error) {
          if (
            !(error instanceof ProcessError) ||
            (error.errno !== ProcessErrno.SRCH && error.errno !== ProcessErrno.BADF)
          )
            throw error;
        } finally {
          Atomics.add(wake, 0, 1);
          Atomics.notify(wake, 0);
        }
      };
      onCancel(() => {
        cancelled = true;
        retire();
      });
      try {
        for (;;) {
          const expected = Atomics.load(wake, 0);
          if (cancelled) return -ProcessErrno.BADF;
          active();
          if (supervisor.accessReady(sender.pid, id)) {
            const result = supervisor.accessTake(sender.pid, id);
            retired = true;
            return result;
          }
          // No timeout: completion, cancellation and revocation all notify this word.
          await atomicsWaitAsync(wake, 0, expected).value;
        }
      } finally {
        stop();
        retire();
      }
    },
  });
  constructor(private readonly options: WorkerProcessBrokerOptions) {}
  adoptRoot(transport: WorkerProcessTransport): void {
    if (transport.generation !== 1)
      throw new ProcessError(ProcessErrno.INVAL, "root image generation must be one");
    checkedProcessCwd(transport.cwd);
    const state = workerProcessState(transport);
    if (state.parentPid !== 0) throw new TypeError("root process has a parent");
    const existing = this.get(state.pid);
    if (existing && workerProcessDirectoryId(existing) !== workerProcessDirectoryId(transport))
      throw new TypeError("process identity is already registered");
    this.setTransport(state.pid, transport);
    this.directories.set(workerProcessDirectoryId(transport), transport);
  }
  /** Drop one completed root directory only after all descendant consumers and jobs retire. */
  releaseRoot(pid: number): void {
    const root = this.get(pid);
    if (!root) return;
    const state = workerProcessState(root);
    let outstanding = state.parentPid !== 0 || controlLoad(state.confirmed, 0) === 0;
    for (const group of directoryGroups(root.directory))
      if (group.id !== state.job) outstanding = true;
    for (const child of directoryProcesses(root.directory)) {
      try {
        if (
          child.job !== state.job ||
          (child.pid !== pid &&
            (controlLoad(child.confirmed, 0) === 0 || this.supervisor?.get(child.pid)))
        )
          outstanding = true;
      } catch (error) {
        if (!isCollectedProcess(error)) throw error;
      }
    }
    if (outstanding) throw new Error("Root directory still has unconfirmed or unreaped processes");
    const directory = workerProcessDirectoryId(root);
    const ownJob = this.sharedJob(state.job);
    if (ownJob && controlLoad(ownJob.group.pending) === 0)
      collectDirectoryJob(root.directory, ownJob.group.slot, state.job);
    for (const [member, transport] of this.transports) {
      if (workerProcessDirectoryId(transport) !== directory) continue;
      this.dropTransport(member);
      this.failedCleanup.delete(member);
    }
    this.directories.delete(directory);
  }
  get(pid: number): WorkerProcessTransport | undefined {
    return this.transports.get(pid);
  }
  private setTransport(pid: number, transport: WorkerProcessTransport): void {
    this.transports.set(pid, transport);
    this.options.onTransportChanged?.(pid);
  }
  private dropTransport(pid: number): void {
    if (!this.transports.delete(pid)) return;
    this.options.onTransportChanged?.(pid);
  }
  getIdentity(pid: number, directory?: string): WorkerProcessTransport | undefined {
    const existing = this.get(pid);
    if (existing && (directory === undefined || workerProcessDirectoryId(existing) === directory))
      return existing;
    if (directory !== undefined) return this.queued.get(`${directory}:${pid}`);
    return Array.from(this.queued.values()).find((transport) => transport.pid === pid);
  }
  /** Includes every spawn in progress and its rejection cleanup, not only activation. */
  async settled(): Promise<void> {
    await Promise.allSettled(Array.from(this.spawning).concat(this.admission));
  }
  private sharedJob(job: number) {
    for (const root of this.directories.values()) {
      const group = findDirectoryJob(root.directory, job);
      if (group) return { root, group };
    }
    return undefined;
  }
  private reapTransports(job: number): void {
    const shared = this.sharedJob(job);
    if (shared && controlLoad(shared.group.pending) === 0)
      collectDirectoryJob(shared.root.directory, shared.group.slot, job);
    for (const [pid, transport] of this.transports) {
      if (this.transportJob(pid, transport, job) !== job) continue;
      this.dropTransport(pid);
      this.failedCleanup.delete(pid);
    }
  }
  /** A directly reaped row no longer names its job, but its host record does until pump()
   * removes both. Dropping that transport for another job's reap would orphan the record. */
  private transportJob(pid: number, transport: WorkerProcessTransport, reaped: number): number {
    try {
      return workerProcessState(transport).job;
    } catch (error) {
      if (!(error instanceof ProcessError)) throw error;
      return this.supervisor?.get(pid)?.job ?? reaped;
    }
  }
  private codec(transport: WorkerProcessTransport): WorkerDescriptorCodec {
    return typeof this.options.codec === "function"
      ? this.options.codec(transport)
      : this.options.codec;
  }
  private ready(): Promise<ProcessSupervisor> {
    return (this.activation ??= this.options.supervisor().then((supervisor) => {
      this.supervisor = supervisor;
      supervisor.registerOwnedJobCleanup((pid) => this.closeOwnedJobs(pid));
      supervisor.onJobRetirement((job) => {
        this.releaseRetiredResources(supervisor, job);
        this.publishRetirement(job);
      });
      if (!this.disposed) {
        const stopQuiescent = supervisor.onProcessQuiescent((event) =>
          this.confirmQuiescentTransport(supervisor, event.pid),
        );
        const stopReadiness = supervisor.registerJobReadiness((job) => {
          const shared = this.sharedJob(job);
          if (!shared) {
            if (supervisor.table.jobClaimed(job) && this.acknowledgingJob !== job)
              throw new ProcessError(ProcessErrno.CHILD, "job was already collected");
            return true;
          }
          const pending = controlLoad(shared.group.pending);
          if (pending === -1 && this.acknowledgingJob !== job)
            throw new ProcessError(
              ProcessErrno.CHILD,
              "job was already reaped by another observer",
            );
          return pending === 0 || (pending === -1 && this.acknowledgingJob === job);
        });
        const stopClaim = supervisor.registerJobReapClaim((job) => {
          const shared = this.sharedJob(job);
          if (!shared) return this.acknowledgingJob === job || !supervisor.table.jobClaimed(job);
          if (controlLoad(shared.group.pending) !== 0) return false;
          collectDirectoryJob(shared.root.directory, shared.group.slot, job);
          return true;
        });
        const stopChildAccess = supervisor.registerChildAccess((pid, consume) => {
          const transport = this.transports.get(pid);
          if (!transport) return true;
          try {
            if (consume) collectDirectoryProcess(transport);
            else workerProcessState(transport);
            return true;
          } catch (error) {
            if (!isCollectedProcess(error)) throw error;
            return false;
          }
        });
        const stopRemove = supervisor.table.onRemove((record) => {
          const transport = this.transports.get(record.pid);
          if (!transport || !record.result) return;
          try {
            collectDirectoryProcess(transport);
          } catch (error) {
            if (
              !(error instanceof ProcessError) ||
              (error.errno !== ProcessErrno.SRCH &&
                error.errno !== ProcessErrno.CHILD &&
                error.errno !== ProcessErrno.AGAIN)
            )
              throw error;
            if (error.errno === ProcessErrno.AGAIN) return;
          }
          this.dropTransport(record.pid);
          this.failedCleanup.delete(record.pid);
        });
        const stopReap = supervisor.onJobReap((job) => this.reapTransports(job));
        this.stopListening = () => {
          stopQuiescent();
          stopReadiness();
          stopClaim();
          stopChildAccess();
          stopReap();
          stopRemove();
        };
      }
      return supervisor;
    }));
  }
  private confirmQuiescentTransport(supervisor: ProcessSupervisor, pid: number): void {
    if (this.disposed) return;
    const transport = this.transports.get(pid);
    if (!transport || this.failedCleanup.has(pid)) return;
    confirmWorkerProcessJob(transport);
    // Disposal may have removed the host process record while its asynchronous
    // fence was pending. Honor that retirement after safe shared confirmation.
    if (supervisor.get(pid)) return;
    try {
      collectDirectoryProcess(transport);
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
    }
    this.dropTransport(pid);
    this.failedCleanup.delete(pid);
  }
  /**
   * A spawn the process owner committed. The child is already published in its directory,
   * so a refusal here is its start failure. `receipt.attached` is the child's filesystem
   * attach and launch attachment, started before this admission; `receipt.registered` runs
   * once the child is registered, before it launches.
   */
  admitSpawned(
    transport: WorkerProcessTransport,
    request: SpawnRequest,
    receipt: SpawnReceipt,
  ): Promise<void> {
    const key = `${workerProcessDirectoryId(transport)}:${transport.pid}`;
    this.queued.set(key, transport);
    this.trace(transport, "queued");
    const pending = this.spawn(transport, request, receipt).finally(() => this.queued.delete(key));
    const tracked = pending.catch((error) => this.report(error));
    this.spawning.add(tracked);
    void tracked.finally(() => this.spawning.delete(tracked));
    return pending;
  }
  /**
   * One turn on the shared admission queue. A spawn's turns never wait on its attach or its
   * rejection cleanup, so one child's filesystem never holds another's admission.
   */
  private turn<T>(body: () => T | Promise<T>): Promise<T> {
    const pending = this.admission.then(body);
    this.admission = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }
  handle(message: WorkerProcessMessage, senderPid?: number): Promise<void> {
    if (message.operation === "exec") {
      const pending = this.admission.then(() => this.exec(message, senderPid));
      this.admission = pending.catch((error) => this.report(error));
      return pending;
    }
    if (message.operation === "access" || message.operation === "access-cancel") {
      const sender = this.get(senderPid ?? message.transport.pid);
      let authenticated = false;
      try {
        authenticated =
          !!sender &&
          !this.disposed &&
          sender.pid === message.transport.pid &&
          workerProcessDirectoryId(sender) === workerProcessDirectoryId(message.transport) &&
          !readOutcome(workerProcessState(sender).signals.outcome) &&
          workerProcessState(message.transport).pid === sender.pid;
      } catch (error) {
        if (!isCollectedProcess(error)) throw error;
      }
      if (!authenticated) {
        rejectWorkerAccess(message);
        return Promise.resolve();
      }
      // Query completion must not hold the spawn admission queue, including while its
      // metadata lookup is deferred. Child notices wait only for parent admission.
      if (message.operation === "access-cancel") return this.accesses.handle(message, sender!);
      return this.admission.then(() => this.accesses.handle(message, sender!));
    }
    let state: ReturnType<typeof workerProcessState>;
    try {
      state = workerProcessState(message.transport);
    } catch {
      if (message.operation !== "reap-job" && message.operation !== "reap-process")
        return Promise.resolve();
      if (!this.directories.has(workerProcessDirectoryId(message.transport)))
        return Promise.resolve();
      state = { pid: message.transport.pid } as ReturnType<typeof workerProcessState>;
    }
    if (senderPid !== undefined && state.pid !== senderPid)
      return Promise.reject(
        new ProcessError(ProcessErrno.SRCH, "process message has the wrong sender"),
      );
    // The signal and immutable outcome were published synchronously in the directory. Never
    // request the signal again: a guest may have already consumed a handled delivery.
    return this.admission.then(async () => {
      if (this.disposed) return;
      const supervisor = await this.ready();
      this.pump();
      if (message.operation === "reap-job") {
        const previous = this.acknowledgingJob;
        this.acknowledgingJob = message.job;
        try {
          const job = supervisor.job(message.job);
          if (!job || this.sharedJob(message.job)) return;
          if (!supervisor.waitJob(job.controlParent, message.job)) return;
        } catch (error) {
          // A wholly rejected transfer has only a shared directory record. A host-side
          // consumer may also have reaped first; neither notice should recreate a job.
          if (
            !(error instanceof ProcessError) ||
            (error.errno !== ProcessErrno.SRCH && error.errno !== ProcessErrno.CHILD)
          )
            throw error;
        } finally {
          this.acknowledgingJob = previous;
        }
        this.reapTransports(message.job);
      }
    });
  }
  rejectExec(
    message: Extract<WorkerProcessMessage, { operation: "exec" }>,
    error: unknown,
  ): Promise<void> {
    // The guest's descriptions hold no references; only staged successor holds are released.
    message.transport.resources = [];
    const pending = this.admission.then(() => this.discardExec(message, error));
    this.admission = pending.catch((error) => this.report(error));
    return pending;
  }
  private completeExec(
    message: Extract<WorkerProcessMessage, { operation: "exec" }>,
    result: number,
    error?: unknown,
  ): void {
    // Success completes only at the commit, so the successor becomes visible exactly then.
    if (result === 0) this.options.publishExec?.(message.transport);
    if (
      !isSharedArrayBuffer(message.completion) ||
      message.completion.byteLength !== EXEC_COMPLETION_BYTES
    )
      return;
    publishExecCompletion(message.completion, result, error);
    wakeWorkerProcess(message.transport);
  }
  private async discardExec(
    message: Extract<WorkerProcessMessage, { operation: "exec" }>,
    error: unknown,
    descriptors?: DescriptorTable,
  ): Promise<void> {
    try {
      if (this.currentExecTransfer(message.transport))
        await this.cleanupTransfer(message.transport, () =>
          this.releaseExec(message.transport, descriptors),
        );
    } finally {
      this.completeExec(message, -spawnError(error).errno, error);
    }
  }
  private currentExecTransfer(transport: WorkerProcessTransport): boolean {
    if (!this.ownsExec(transport)) return false;
    try {
      const handoff = commandExecTransfer(transport);
      return !handoff || controlLoad(handoff) === transport.generation;
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
      return false;
    }
  }
  private ownsExec(transport: WorkerProcessTransport): boolean {
    const owner = this.execOwners.get(transport.pid);
    return !owner || owner === transport;
  }
  private releaseExecOwner(transport: WorkerProcessTransport): void {
    if (this.execOwners.get(transport.pid) === transport) this.execOwners.delete(transport.pid);
  }
  private confirmExec(transport: WorkerProcessTransport): void {
    if (!this.ownsExec(transport)) return;
    this.execOwners.delete(transport.pid);
    const handoff = commandExecTransfer(transport);
    if (!handoff) return;
    controlCas(handoff, 0, transport.generation, 0);
    wakeWorkerProcess(transport);
  }
  private async releaseExec(
    transport: WorkerProcessTransport,
    descriptors?: DescriptorTable,
    codec?: WorkerDescriptorCodec,
  ) {
    const errors = this.discardResources(transport, codec);
    try {
      descriptors?.dispose();
    } catch (error) {
      errors.push(error);
    }
    try {
      await this.options.discardExec?.(transport);
    } catch (error) {
      errors.push(error);
    }
    this.throwCleanupErrors(errors, "Exec transfer cleanup failed");
    this.confirmExec(transport);
  }
  private cleanupTransfer(transport: WorkerProcessTransport, cleanup: () => Promise<void>) {
    return this.options.transferCleanup?.(transport, cleanup) ?? cleanup();
  }
  private throwCleanupErrors(errors: unknown[], message: string): void {
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, message);
  }
  private async exec(
    message: Extract<WorkerProcessMessage, { operation: "exec" }>,
    senderPid?: number,
  ): Promise<void> {
    const transport = message.transport;
    // Until staging succeeds the transport holds nothing a rejection may release: the guest's
    // descriptions borrow the source's own references.
    const described = transport.resources;
    transport.resources = [];
    let descriptors: DescriptorTable | undefined;
    let codec: WorkerDescriptorCodec | undefined;
    // Settles once the staged holds belong to the replacement or have been released, and
    // rejects with a failed release so a joined retirement reports it.
    const staging = Promise.withResolvers<void>();
    staging.promise.catch(() => {});
    let release: (() => void) | undefined;
    let begun = false;
    try {
      const sender = this.get(senderPid ?? transport.pid);
      const live = () =>
        !this.disposed &&
        !!sender &&
        sender.pid === transport.pid &&
        workerProcessDirectoryId(sender) === workerProcessDirectoryId(transport) &&
        !readOutcome(workerProcessState(sender).signals.outcome);
      if (!sender || !live()) throw new ProcessError(ProcessErrno.SRCH, "exec sender has exited");
      const state = workerProcessState(transport);
      if (transport.generation !== sender.generation + 1)
        throw new ProcessError(ProcessErrno.INVAL, "exec image generation differs from sender");
      if (state.pid !== sender.pid || state.parentPid === 0 || !this.options.canExec?.(sender))
        throw new ProcessError(ProcessErrno.NOTSUP, "exec requires an owned worker image");
      const supervisor = await this.ready();
      this.options.beforeAdmit?.(transport);
      const handoff = commandExecTransfer(transport);
      if (handoff && controlLoad(handoff) !== transport.generation)
        throw new ProcessError(ProcessErrno.INVAL, "exec transfer is not current");
      if (!this.options.stageExec)
        throw new ProcessError(ProcessErrno.NOTSUP, "exec requires successor staging");
      // One exec per image stages at a time; a source retired during staging finishes
      // retiring only after the staged holds settle.
      release = supervisor.stageReplacement(transport.pid, staging.promise);
      this.execOwners.set(transport.pid, transport);
      const stagedExec = await this.options.stageExec(transport, sender, described, live);
      transport.resources = stagedExec.resources;
      // A kill during the staging waits rolls the staged holds back through discardExec.
      if (!live()) throw new ProcessError(ProcessErrno.SRCH, "exec sender has exited");
      codec = this.codec(transport);
      descriptors = new DescriptorTable();
      installWorkerBindings(transport, descriptors, codec);
      const execRequest = {
        executable: message.request.executable,
        argv: message.request.argv,
        env: message.request.env,
        cwd: typeof stagedExec.stagedCwd === "string" ? stagedExec.stagedCwd : message.request.cwd,
        fds: message.request.fds,
        ...(message.request.exactDescriptors ? { exactDescriptors: true } : {}),
        ...(stagedExec.stagedCwd === null ? { unresolvedCwd: true } : {}),
        ...(stagedExec.cwdContext ? { cwdContext: stagedExec.cwdContext } : {}),
      };
      supervisor.beginReplacement(transport.pid, {
        request: execRequest,
        descriptors,
        complete: (result, error) => this.completeExec(message, result, error),
        install: () => {
          controlCas(
            workerProcessState(transport).imageAdmission,
            0,
            -(transport.generation - 1),
            transport.generation,
          );
          this.accesses.revoke(transport.pid, workerProcessDirectoryId(transport));
          this.setTransport(transport.pid, transport);
          this.confirmExec(transport);
        },
        discard: (staged) =>
          this.cleanupTransfer(transport, () => this.releaseExec(transport, staged, codec)).finally(
            () => this.releaseExecOwner(transport),
          ),
      });
      begun = true;
    } catch (error) {
      await this.discardExec(message, error, descriptors).catch((cleanup: unknown) => {
        staging.reject(cleanup);
        throw cleanup;
      });
    } finally {
      release?.();
      if (!begun) this.releaseExecOwner(transport);
      staging.resolve();
    }
  }
  /**
   * Two short turns around the receipt's attach. The first refuses at once a child whose
   * gate is already closed, publishing the refusal before its attach settles; the second
   * rechecks the gate and registers the child synchronously. A refusal's rollback, quiesce
   * and confirmation run off the queue, and confirm the child only after its cleanup.
   */
  private async spawn(
    transport: WorkerProcessTransport,
    request: SpawnRequest,
    receipt: SpawnReceipt,
  ): Promise<void> {
    const early = await this.turn(() => this.spawnGate(transport, receipt));
    if (early) return this.refused(early);
    let attachFailure: { readonly error: unknown } | undefined;
    await receipt.attached.catch((error: unknown) => (attachFailure = { error }));
    if (attachFailure) {
      const failure = attachFailure.error;
      return this.refused(
        await this.turn(() => this.refuse(transport, receipt, failure, "attach-failed")),
      );
    }
    const late = await this.turn(() => this.registerSpawn(transport, request, receipt));
    if (late) return this.refused(late);
  }
  /** The first turn: undefined when the child may wait for its attach. */
  private async spawnGate(
    transport: WorkerProcessTransport,
    receipt: SpawnReceipt,
  ): Promise<SpawnRefusal | undefined> {
    const closed = this.closedReason(transport, receipt);
    if (closed) return this.refuse(transport, receipt, closedError(closed), closed);
    try {
      await this.ready();
    } catch (error) {
      return this.refuse(transport, receipt, error, "activation-failed");
    }
    return this.checkGate(transport, receipt);
  }
  /** The gate both turns check: admission open and the command's admission check passing. */
  private checkGate(
    transport: WorkerProcessTransport,
    receipt: SpawnReceipt,
  ): SpawnRefusal | undefined {
    const closed = this.closedReason(transport, receipt);
    if (closed) return this.refuse(transport, receipt, closedError(closed), closed);
    try {
      this.options.beforeAdmit?.(transport);
      return undefined;
    } catch (error) {
      return this.refuse(transport, receipt, error, "activation-failed");
    }
  }
  /** Why admission is closed to this child now, if it is. */
  private closedReason(
    transport: WorkerProcessTransport,
    receipt: SpawnReceipt,
  ): ProcessAdmissionEvent["reason"] | undefined {
    if (this.disposed || !receipt.open()) return "broker-disposed";
    if (!this.directories.has(workerProcessDirectoryId(transport))) return "unknown-parent";
    return undefined;
  }
  /** The second turn, after the attach: synchronous from the recheck to the launch. */
  private registerSpawn(
    transport: WorkerProcessTransport,
    request: SpawnRequest,
    receipt: SpawnReceipt,
  ): SpawnRefusal | undefined {
    const gate = this.checkGate(transport, receipt);
    if (gate) return gate;
    const state = workerProcessState(transport);
    const supervisor = this.supervisor!;
    // Reconcile pending guest-side fatal outcomes before reserving an admitted thread so
    // process-wide retirement is recorded in fatalLogicalSignals before start() runs.
    this.pump();
    let codec: WorkerDescriptorCodec | undefined;
    let reason: ProcessAdmissionEvent["reason"] = "admission-failed";
    try {
      codec = this.codec(transport);
      // Transferred endpoints belong to this child, not the parent's mutable or reaped table.
      this.setTransport(state.pid, transport);
      reason = "reservation-failed";
      supervisor.reserveAdmittedSpawn(
        state.parentPid,
        { ...request, fds: [] },
        {
          pid: state.pid,
          processIdentity: state.processIdentity,
          nativeReturn: this.options.nativeReturn?.(transport) ?? captureNativeReturn(transport),
          observation: transport,
          job: state.job,
          controlParent: controlLoad(state.controlParent),
          rootPid: state.rootPid,
          ...state.signals,
        },
        new DescriptorTable(),
        {
          ownerPid: state.jobOwner,
          controlParent: controlLoad(state.jobControlParent),
          leaderPid: state.jobLeaderPid,
          outcome: state.jobOutcome,
          foreground: state.jobForeground,
          jobLifetime: state.jobLifetime,
        },
      );
    } catch (error) {
      return this.refuse(transport, receipt, error, reason, codec);
    }
    try {
      this.options.onAdmitted?.(transport);
      this.trace(transport, "reserved");
      const descriptors = supervisor.get(state.pid)!.image.descriptors;
      reason = "binding-failed";
      installWorkerBindings(transport, descriptors, codec);
      this.trace(transport, "bound");
      this.registerPipeRevocations(supervisor, state.pid, transport, descriptors);
      receipt.registered();
    } catch (error) {
      return this.failAdmitted(transport, error, reason, codec, receipt);
    }
    // A kill may have won before admission, including after the parent already exited.
    // start() adopts the shared decision and never launches an already-dead worker.
    if (this.options.onAdmission) {
      const selected = readOutcome(state.signals.outcome);
      this.trace(transport, selected ? "skipped" : "starting", preselectedReason(selected));
    }
    void supervisor.start(state.pid).catch((error) => this.report(error));
    this.pump();
    return undefined;
  }
  /**
   * A reserved child that failed after reservation. Mark it against launch and premature
   * confirmation synchronously inside the turn, then run rollback and retirement off-queue.
   */
  private failAdmitted(
    transport: WorkerProcessTransport,
    error: unknown,
    reason: ProcessAdmissionEvent["reason"],
    codec: WorkerDescriptorCodec | undefined,
    receipt: SpawnReceipt,
  ): SpawnRefusal {
    this.trace(transport, "rejected", reason);
    const state = workerProcessState(transport);
    const ready = Promise.withResolvers<void>();
    ready.promise.catch(() => {});
    this.pendingAdmittedCleanup.add(state.pid);
    this.supervisor!.registerProcessQuiescence(state.pid, ready.promise);
    const cleanup = this.cleanupTransfer(transport, () =>
      this.rejectAdmitted(transport, error, codec, receipt, ready),
    );
    cleanup.catch(() => {});
    return { error, cleanup };
  }
  /**
   * Publish an unadmitted child's refusal inside a turn, and start its cleanup without holding
   * the queue. The cleanup joins the attach and confirms the child only after it.
   */
  private refuse(
    transport: WorkerProcessTransport,
    receipt: SpawnReceipt,
    error: unknown,
    reason: ProcessAdmissionEvent["reason"],
    codec?: WorkerDescriptorCodec,
  ): SpawnRefusal {
    this.trace(transport, "rejected", reason);
    const state = workerProcessState(transport);
    this.setTransport(state.pid, transport);
    this.failedCleanup.add(state.pid);
    claimOutcome(state.signals.outcome, startFailure(error), undefined, describeStartError(error));
    const cleanup = this.cleanupTransfer(transport, () =>
      this.rejectSpawn(transport, codec, receipt),
    );
    cleanup.catch(() => {});
    return { error, cleanup };
  }
  private async refused(refusal: SpawnRefusal): Promise<never> {
    await refusal.cleanup;
    throw refusal.error;
  }
  private registerPipeRevocations(
    supervisor: ProcessSupervisor,
    pid: number,
    transport: WorkerProcessTransport,
    descriptors: DescriptorTable,
  ): void {
    if (this.options.canExec) return;
    const resources = new Set<Resource>();
    for (const binding of transport.bindings) {
      const resource = descriptors.get(binding.fd)!.resource;
      if (resources.has(resource)) continue;
      resources.add(resource);
      if ((resource.kind === "pipe" || resource.kind === "terminal") && resource.revoke)
        supervisor.registerCurrentImageRevocation(pid, () => resource.revoke!());
    }
  }
  /** Defers pump observation for `job` while a mixed-target job signal is being published. */
  holdJobObservation(job: number): () => void {
    this.heldJobs.set(job, (this.heldJobs.get(job) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.heldJobs.get(job) ?? 0) - 1;
      if (next > 0) this.heldJobs.set(job, next);
      else this.heldJobs.delete(job);
    };
  }
  /** Deterministic host pump, also useful when the embedding owns a single relay loop. */
  pump(): void {
    this.options.pumpPipes?.();
    const supervisor = this.supervisor;
    if (!supervisor) return;
    for (const root of this.directories.values()) {
      settleDirectoryJobLifetimes(root.directory);
      // The group walk also finishes every job already sealed when it passes, claimant or not.
      for (const group of directoryGroups(root.directory)) {
        const local = supervisor.job(group.id);
        const lifetime = local ? loadUnlessCollected(group.lifetime) : undefined;
        if (local && lifetime !== undefined) local.lifetimeState = sharedLifetimeState(lifetime);
      }
    }
    for (const job of Array.from(supervisor.table.jobValues())) {
      if (this.heldJobs.has(job.id)) continue;
      supervisor.reconcileCollectedJob(job.id);
    }
    for (const [pid, transport] of this.transports) {
      const record = supervisor.get(pid);
      try {
        const state = workerProcessState(transport);
        if (!record || record.result || this.heldJobs.has(record.job)) continue;
        observeSharedOutcome(supervisor, pid, state.signals);
      } catch (error) {
        if (!isCollectedProcess(error)) throw error;
        if (record?.result) supervisor.table.remove(pid);
        if (!record || record.result) {
          this.dropTransport(pid);
          this.failedCleanup.delete(pid);
        }
      }
    }
    pruneSupervisorFatalSignals(supervisor);
  }
  /** A retired process has disposed its descriptors and stopped its worker, so the descriptor
   * tokens its spawn transferred are dead weight (each pipe token pins that pipe's shared
   * buffer). Drop them now, like a kernel closing an exiting task's files before its parent
   * waits, so an unwaited zombie keeps only its identity and exit status. Tokens whose
   * discard failed stay for disposal to retry. */
  private releaseRetiredResources(supervisor: ProcessSupervisor, job: number): void {
    for (const [pid, transport] of this.transports) {
      if (transport.resources.length === 0 || this.failedCleanup.has(pid)) continue;
      const record = supervisor.get(pid);
      if (record?.job !== job || record.retirement?.kind !== "complete") continue;
      transport.bindings = [];
      transport.resources = [];
    }
  }
  private publishRetirement(job: number): void {
    const shared = this.sharedJob(job);
    if (shared) {
      let state = 0;
      try {
        if (
          (!this.supervisor || this.supervisor.jobRetired(job)) &&
          controlLoad(shared.group.pending) === 0
        )
          state = 1;
      } catch (error) {
        state = error instanceof ProcessError ? -error.errno : -29;
      }
      if (state) this.storeRetirement(shared.group.retirement, state);
    }
    for (const root of this.directories.values()) wakeWorkerProcess(root);
  }
  private storeRetirement(cell: import("./control.js").TaggedCells, state: number): void {
    try {
      controlStore(cell, 0, state);
    } catch (error) {
      // A public wait may collect and reuse this job after the pending check. Its
      // tagged store cannot touch the replacement, which needs no old notification.
      if (!isCollectedProcess(error) || cell.valid()) throw error;
    }
  }
  private closeOwnedJobs(owner: number): Promise<void> | undefined {
    const pending: Promise<void>[] = [];
    for (const root of this.directories.values()) {
      settleDirectoryJobLifetimes(root.directory);
      this.closeDirectoryJobs(root, owner, pending);
    }
    return pending.length ? Promise.all(pending).then(() => {}) : undefined;
  }
  private closeDirectoryJobs(
    root: WorkerProcessTransport,
    owner: number,
    pending: Promise<void>[],
  ): void {
    for (const group of directoryGroups(root.directory)) {
      if (group.ownerPid !== owner || loadUnlessCollected(group.lifetime) !== 3) continue;
      pending.push(this.ownedJobWork(root, group));
    }
  }
  private ownedJobWork(
    root: WorkerProcessTransport,
    group: NonNullable<ReturnType<typeof findDirectoryJob>>,
  ): Promise<void> {
    const key = `${workerProcessDirectoryId(root)}:${group.id}`;
    const previous = this.ownedJobs.get(key);
    if (previous) return previous;
    const work = this.closeSharedJob(root, group);
    this.ownedJobs.set(key, work);
    // Settled work leaves the map either way. Its callers still see a failure, and a later
    // cleanup of the same job starts afresh instead of replaying that failure.
    const settle = () => {
      if (this.ownedJobs.get(key) === work) this.ownedJobs.delete(key);
    };
    void work.then(settle, settle);
    return work;
  }
  private async closeSharedJob(
    root: WorkerProcessTransport,
    group: NonNullable<ReturnType<typeof findDirectoryJob>>,
  ): Promise<void> {
    await Promise.resolve();
    const stop = this.supervisor!.onJobRetirement((job) => {
      if (job === group.id) wakeWorkerProcess(root);
    });
    let live: boolean;
    try {
      live = await this.waitSharedRetirement(root, group);
    } finally {
      stop();
    }
    // Another worker's wait may collect the job at any step below. That job is done.
    if (!live) return;
    this.storeRetirement(group.retirement, 1);
    this.reapSharedJob(group);
    if (group.outcome.valid()) collectUnlessCollected(root.directory, group);
  }
  /** When another worker's wait claimed or collected the job first, its host record retires
   * through reconcileCollectedJob instead. A reap failure while the job is unclaimed escapes. */
  private reapSharedJob(group: NonNullable<ReturnType<typeof findDirectoryJob>>): void {
    const job = this.supervisor!.job(group.id);
    if (!job) return;
    try {
      this.supervisor!.reapJob(job.controlParent, job.id);
    } catch (error) {
      if (!isCollectedProcess(error) || !sharedJobConsumed(group)) throw error;
    }
  }
  /** False when another worker collected the job first. */
  private async waitSharedRetirement(
    root: WorkerProcessTransport,
    group: NonNullable<ReturnType<typeof findDirectoryJob>>,
  ): Promise<boolean> {
    const wake = new Int32Array(root.directory, 4, 1);
    for (;;) {
      const expected = Atomics.load(wake, 0);
      this.pump();
      if (this.supervisor!.jobRetired(group.id)) {
        const pending = loadUnlessCollected(group.pending);
        if (pending === undefined) return false;
        if (pending === 0) return true;
      }
      await atomicsWaitAsync(wake, 0, expected).value;
    }
  }
  private async rejectAdmitted(
    transport: WorkerProcessTransport,
    error: unknown,
    codec: WorkerDescriptorCodec | undefined,
    receipt: SpawnReceipt,
    ready: { resolve(): void; reject(error: unknown): void },
  ): Promise<void> {
    const state = workerProcessState(transport);
    // Discard is idempotent with imported descriptions released by failStart.
    const errors = (await this.rollbackAttach(receipt)).concat(
      this.discardResources(transport, codec),
    );
    this.pendingAdmittedCleanup.delete(state.pid);
    if (errors.length === 0) {
      transport.bindings = [];
      transport.resources = [];
      ready.resolve();
    } else {
      this.failedCleanup.add(state.pid);
      ready.reject(
        errors.length === 1
          ? errors[0]
          : new AggregateError(errors, "Spawn transfer cleanup failed"),
      );
    }
    this.supervisor!.failStart(state.pid, error);
    if (transport.commandTransfer) this.throwCleanupErrors(errors, "Spawn transfer cleanup failed");
  }
  /** An unadmitted child's cleanup, after its refusal was published. */
  private async rejectSpawn(
    transport: WorkerProcessTransport,
    codec: WorkerDescriptorCodec | undefined,
    receipt: SpawnReceipt,
  ): Promise<void> {
    const state = workerProcessState(transport);
    const errors = (await this.rollbackAttach(receipt)).concat(
      this.discardResources(transport, codec),
    );
    const cleanup = { resourcesReleased: errors.length === 0, fenced: false };
    this.rejectedCleanup.set(state.pid, cleanup);
    if (transport.commandTransfer) {
      try {
        await this.options.quiesce?.(state.pid, transport);
      } catch (error) {
        errors.push(error);
      }
      this.throwCleanupErrors(errors, "Spawn transfer cleanup failed");
      await this.options.retireRejected?.(transport);
    } else {
      const returned = this.options.nativeReturn?.(transport) ?? captureNativeReturn(transport);
      await this.options.quiesce?.(state.pid, transport);
      returned();
    }
    cleanup.fenced = true;
    if (!cleanup.resourcesReleased) return;
    this.dropTransport(state.pid);
    this.failedCleanup.delete(state.pid);
    this.rejectedCleanup.delete(state.pid);
    confirmRejectedProcess(transport, cleanup);
    this.publishRetirement(state.job);
  }
  /** The receipt's attach rollback, with its failure as a cleanup error. */
  private async rollbackAttach(receipt: SpawnReceipt): Promise<unknown[]> {
    try {
      await receipt.rollback();
      return [];
    } catch (error) {
      this.report(error);
      return [error];
    }
  }
  private discardResources(
    transport: WorkerProcessTransport,
    codec?: WorkerDescriptorCodec,
  ): unknown[] {
    const errors: unknown[] = [];
    for (const token of transport.resources) {
      try {
        if (this.options.discard) this.options.discard(token);
        else (codec ??= this.codec(transport)).discard(token);
      } catch (error) {
        errors.push(error);
        this.report(error);
      }
    }
    return errors;
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.heldJobs.clear();
    this.accesses.dispose();
    const cleanup = new Map<number, { complete: boolean }>();
    for (const [pid, transport] of this.transports) {
      const record = this.supervisor?.get(pid);
      if (!record) continue;
      const gate = { complete: !this.failedCleanup.has(pid) };
      cleanup.set(pid, gate);
      // Exit waiters resolve at the host-work fence even if the embedding immediately
      // disposes the supervisor and clears its event listeners. Retain shared identity
      // only, never descriptor tokens, adapter payloads, or the broker itself.
      const identity: WorkerProcessTransport = {
        kind: "directory",
        generation: transport.generation,
        directory: transport.directory,
        lifetime: transport.lifetime,
        identity: transport.identity,
        slot: transport.slot,
        pid: transport.pid,
        bindings: [],
        resources: [],
        cwd: transport.cwd,
      };
      try {
        confirmDisposedProcess(
          this.supervisor!.waitForExit(record.parentPid, pid),
          identity,
          gate,
          this.options.onError,
        );
      } catch (error) {
        if (!isCollectedProcess(error)) throw error;
      }
    }
    for (const transport of Array.from(this.transports.values()).concat(
      Array.from(this.queued.values()),
    )) {
      try {
        requestSignal(workerProcessState(transport).signals, 9);
      } catch (error) {
        if (!(error instanceof ProcessError)) throw error;
      }
    }
    // A listener that throws while the pump drops a transport still leaves the rest of disposal.
    const failures = attemptEach([() => this.pump()]);
    for (const [pid, transport] of this.transports) {
      if (transport.resources.length === 0 || this.pendingAdmittedCleanup.has(pid)) {
        wakeWorkerProcess(transport);
        continue;
      }
      const released = this.discardResources(transport).length === 0;
      const gate = cleanup.get(pid);
      if (gate && !released) gate.complete = false;
      const rejected = this.rejectedCleanup.get(pid);
      if (rejected) {
        rejected.resourcesReleased = released;
        confirmRejectedProcess(transport, rejected);
      }
      wakeWorkerProcess(transport);
    }
    this.rejectedCleanup.clear();
    this.execOwners.clear();
    // Through dropTransport, as a reap does, so every holder of a transport's lanes hears it. A
    // listener that throws still leaves every transport dropped and the broker unsubscribed.
    const dropped = attemptEach(
      Array.from(this.transports.keys(), (pid) => () => this.dropTransport(pid)),
    );
    this.directories.clear();
    this.failedCleanup.clear();
    this.pendingAdmittedCleanup.clear();
    this.stopListening?.();
    this.stopListening = undefined;
    throwFailures(failures.concat(dropped), "Process transport listeners failed during disposal");
  }
  private trace(
    transport: WorkerProcessTransport,
    stage: ProcessAdmissionEvent["stage"],
    reason?: ProcessAdmissionEvent["reason"],
  ): void {
    if (this.options.onAdmission)
      reportProcessAdmission(
        this.options.onAdmission,
        workerProcessState(transport),
        stage,
        reason,
        workerProcessDirectoryId(transport),
      );
  }
  private report(error: unknown): void {
    try {
      this.options.onError?.(error);
    } catch {
      /* Diagnostics never own cleanup. */
    }
  }
}

/** A listed directory job can be collected by another worker before its words are read.
 * A collected job is gone, so callers skip it. Every other failure still escapes. */
function loadUnlessCollected(cells: ControlCells): number | undefined {
  try {
    return controlLoad(cells);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return undefined;
  }
}

/** A collector publishes its claim (pending -1) before it frees the header, so a claimed job
 * still looks valid until then. Either state means another worker consumed it. */
function sharedJobConsumed(group: NonNullable<ReturnType<typeof findDirectoryJob>>): boolean {
  const pending = loadUnlessCollected(group.pending);
  return pending === undefined || pending < 0;
}

/** CHILD here means another worker's wait won the collection, which finishes this job too. */
function collectUnlessCollected(
  directory: SharedArrayBuffer,
  group: NonNullable<ReturnType<typeof findDirectoryJob>>,
): void {
  try {
    collectDirectoryJob(directory, group.slot, group.id);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
  }
}

function sharedLifetimeState(value: number): "independent" | "attached" | "disarmed" | "closing" {
  if (value === 0) return "independent";
  if (value === 1) return "attached";
  if (value === 2) return "disarmed";
  if (value === 3) return "closing";
  throw new ProcessError(ProcessErrno.INVAL, "invalid shared job lifetime state");
}

/** No closure here retains the broker, descriptor tokens, or adapter payloads through a fence. */
function confirmDisposedProcess(
  waiting: Promise<unknown>,
  identity: WorkerProcessTransport,
  gate: { complete: boolean },
  onError: WorkerProcessBrokerOptions["onError"],
): void {
  void waiting.then(() => {
    if (!gate.complete) return;
    try {
      confirmWorkerProcessJob(identity);
    } catch (error) {
      if (isCollectedProcess(error)) return;
      try {
        onError?.(error);
      } catch {
        /* Diagnostics do not own the fence. */
      }
    }
  });
}

/** Rejected spawns have no supervisor record; their own cleanup state owns confirmation. */
function confirmRejectedProcess(
  transport: WorkerProcessTransport,
  cleanup: { resourcesReleased: boolean; fenced: boolean },
): void {
  if (!cleanup.resourcesReleased || !cleanup.fenced) return;
  try {
    controlStore(workerProcessState(transport).confirmed, 0, 1);
    confirmWorkerProcessJob(transport);
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
  }
}

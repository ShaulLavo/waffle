import { commandExecTransfer } from "./command-transfer.js";
import { captureNativeReturn } from "./observation.js";
import { EXEC_COMPLETION_BYTES, publishExecCompletion } from "./exec.js";
import { allocateSharedControl } from "../memory/control.ts";
import { isSharedBuffer, waitAsync } from "../memory/wait-async.js";
import { WorkerExecutableAccess, rejectWorkerAccess } from "./owner/access.js";
import { startFailure, spawnError } from "./start-failure.js";
import { describeStartError } from "./start-diagnostic.ts";
import {
  collectDirectoryProcess,
  collectDirectoryJob,
  directoryProcesses,
  directoryGroups,
  findDirectoryJob,
  helpDirectoryJobs,
  isCollectedProcess,
  settleDirectoryJobLifetimes,
} from "./directory.js";
import { controlLoad, controlStore, controlCas, type ControlCells } from "./control.js";
import { DescriptorTable, type Resource } from "../core/descriptors.js";
import { claimOutcome, readOutcome } from "./outcome.js";
import {
  reportProcessAdmission,
  type ProcessAdmissionEvent,
  type ProcessAdmissionObserver,
} from "./admission.js";
import { requestSignal, type SignalTransport } from "./signals.js";
import { OwnerLaneWaiters } from "./owner/lanes.js";
import { OwnerLaneView, type OwnerClaim } from "./owner/request.js";
import { checkSpawnMembership, selectProcessGroup, serveGroupRequest } from "./owner/groups.js";
import type { ProcessSupervisor } from "./supervisor.js";
import {
  ProcessErrno,
  ProcessError,
  checkedJobLifetime,
  checkedProcessCwd,
  checkedProcessKind,
  checkedSignal,
  type ProcessExit,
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

export interface WorkerProcessBrokerOptions {
  /** Reuse the host's supervisor and executable registry, including its legacy Bun children. */
  supervisor(): Promise<ProcessSupervisor>;
  codec: WorkerDescriptorCodec | ((transport: WorkerProcessTransport) => WorkerDescriptorCodec);
  /** Releases transferred lifetimes even if constructing the importing codec fails. */
  discard?(token: unknown): void;
  /** Optional pipe layer hooks; the ownership transport has no dependency on pipe primitives. */
  onPipe?(handle: unknown, transport: WorkerProcessTransport): void;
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
  /** Freeze a signal-killed process's shared endpoints, as guest-side delivery does. */
  revokeProcess?(pid: number, directoryId: string): void;
  discardExec?(transport: WorkerProcessTransport): void | Promise<void>;
}

/** Page-side admission over an existing supervisor. The worker has already retained every
 * transferred resource before its spawn message is queued. No request waits for page reply.
 */
export class WorkerProcessBroker {
  private readonly transports = new Map<number, WorkerProcessTransport>();
  private readonly queued = new Map<string, WorkerProcessTransport>();
  /** One root per active directory, not one tombstone per historical process. */
  private readonly directories = new Map<string, WorkerProcessTransport>();
  private readonly failedCleanup = new Set<number>();
  private readonly rejectedCleanup = new Map<
    number,
    { resourcesReleased: boolean; fenced: boolean }
  >();
  private readonly ownedJobs = new Map<string, Promise<void>>();
  /** Owner request lanes, bound to the exact registered image that first used them. */
  private readonly lanes = new WeakMap<WorkerProcessTransport, number>();
  private readonly laneWaiters = new OwnerLaneWaiters({
    current: (sender) => this.liveSender(sender),
    serve: (lane, claim, sender) =>
      this.serveRequest(lane, claim, sender, () => (this.liveSender(sender) ? sender : undefined)),
    report: (error) => this.report(error),
  });
  private acknowledgingJob?: number;
  private supervisor?: ProcessSupervisor;
  private activation?: Promise<ProcessSupervisor>;
  private stopListening?: () => void;
  private disposed = false;
  // Preserve admission ordering while the optional supervisor chunk is still loading.
  private admission: Promise<void> = Promise.resolve();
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
          await waitAsync(wake, 0, expected).value;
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
    this.transports.set(state.pid, transport);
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
      this.transports.delete(member);
      this.failedCleanup.delete(member);
    }
    this.directories.delete(directory);
  }
  get(pid: number): WorkerProcessTransport | undefined {
    return this.transports.get(pid);
  }
  getIdentity(pid: number, directory?: string): WorkerProcessTransport | undefined {
    const existing = this.get(pid);
    if (existing && (directory === undefined || workerProcessDirectoryId(existing) === directory))
      return existing;
    if (directory !== undefined) return this.queued.get(`${directory}:${pid}`);
    return Array.from(this.queued.values()).find((transport) => transport.pid === pid);
  }
  /** Includes queued rejection cleanup, not only supervisor activation. */
  settled(): Promise<void> {
    return this.admission;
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
      this.transports.delete(pid);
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
          this.transports.delete(record.pid);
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
    this.transports.delete(pid);
    this.failedCleanup.delete(pid);
  }
  handle(message: WorkerProcessMessage, senderPid?: number): Promise<void> {
    if (message.operation === "request") {
      // One owner turn, served before this returns: never behind the admission queue.
      this.ownerRequest(message, senderPid);
      return Promise.resolve();
    }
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
    if (
      senderPid !== undefined &&
      (message.operation === "spawn" ? state.parentPid : state.pid) !== senderPid
    ) {
      if (message.operation === "spawn") this.trace(message.transport, "rejected", "wrong-sender");
      return Promise.reject(
        new ProcessError(ProcessErrno.SRCH, "process message has the wrong sender"),
      );
    }
    if (message.operation === "spawn") {
      const key = `${workerProcessDirectoryId(message.transport)}:${state.pid}`;
      if (this.getIdentity(state.pid, workerProcessDirectoryId(message.transport))) {
        this.trace(message.transport, "dropped", "duplicate-process");
        return Promise.reject(
          new ProcessError(ProcessErrno.INVAL, "process identity is already registered"),
        );
      }
      this.queued.set(key, message.transport);
      this.trace(message.transport, "queued");
      const pending = this.admission
        .then(() => this.spawn(message.transport, message.request))
        .finally(() => this.queued.delete(key));
      this.admission = pending.catch((error) => {
        this.report(error);
      });
      return pending;
    }
    if (message.operation === "pipe") {
      if (!this.disposed) this.options.onPipe?.(message.handle, message.transport);
      return Promise.resolve();
    }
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
  private ownerRequest(
    message: Extract<WorkerProcessMessage, { operation: "request" }>,
    senderPid?: number,
  ): void {
    const lane = OwnerLaneView.attach(message.lane);
    const claim = lane?.claim(message.id);
    if (!lane || !claim) return;
    const sender = this.serveRequest(lane, claim, message.transport, () =>
      this.requestSender(message, lane.token, senderPid),
    );
    // Later requests from this image only notify the lane.
    if (sender) this.laneWaiters.park(lane, sender);
  }
  /** One owner turn for a claimed request; the result is published before the wake. */
  private serveRequest(
    lane: OwnerLaneView,
    claim: OwnerClaim,
    requester: WorkerProcessTransport,
    authenticate: () => WorkerProcessTransport | undefined,
  ): WorkerProcessTransport | undefined {
    let result = -ProcessErrno.SRCH;
    let sender: WorkerProcessTransport | undefined;
    try {
      sender = authenticate();
      const owner = sender;
      if (owner)
        result = serveGroupRequest(owner, claim, (targets, signal) =>
          this.deliverGroup(owner, targets, signal),
        );
    } finally {
      lane.complete(claim.id, result);
      wakeRequester(sender ?? requester);
    }
    return sender;
  }
  /** The exact registered image of a live process. */
  private liveSender(sender: WorkerProcessTransport): boolean {
    if (this.disposed || this.get(sender.pid) !== sender) return false;
    try {
      return !readOutcome(workerProcessState(sender).signals.outcome);
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
      return false;
    }
  }
  /** The sender is the registered current image of a live process, and owns this lane. */
  private requestSender(
    message: Extract<WorkerProcessMessage, { operation: "request" }>,
    token: number,
    senderPid?: number,
  ): WorkerProcessTransport | undefined {
    const sender = this.get(senderPid ?? message.transport.pid);
    if (!sender || this.disposed) return undefined;
    try {
      if (
        sender.pid !== message.transport.pid ||
        sender.generation !== message.transport.generation ||
        workerProcessDirectoryId(sender) !== workerProcessDirectoryId(message.transport) ||
        readOutcome(workerProcessState(sender).signals.outcome) ||
        workerProcessState(message.transport).pid !== sender.pid
      )
        return undefined;
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
      return undefined;
    }
    const bound = this.lanes.get(sender);
    if (bound === undefined) this.lanes.set(sender, token);
    else if (bound !== token) return undefined;
    return sender;
  }
  /** Publish every winner before revoking or observing, as job delivery does. */
  private deliverGroup(
    root: WorkerProcessTransport,
    targets: readonly { pid: number; signals: SignalTransport }[],
    signal: number,
  ): void {
    for (const target of targets) {
      try {
        requestSignal(target.signals, signal);
      } catch (error) {
        if (!isCollectedProcess(error)) throw error;
      }
    }
    settleDirectoryJobLifetimes(root.directory);
    const directoryId = workerProcessDirectoryId(root);
    for (const target of targets) {
      try {
        if (readOutcome(target.signals.outcome)?.kind === "signaled")
          this.options.revokeProcess?.(target.pid, directoryId);
      } catch (error) {
        if (!isCollectedProcess(error)) throw error;
      }
    }
    wakeWorkerProcess(root);
    // Admitted records adopt the shared outcome; queued children adopt it at admission.
    void this.admission
      .then(async () => {
        if (this.disposed) return;
        await this.ready();
        this.pump();
      })
      .catch((error) => this.report(error));
  }
  /**
   * Kernel-originated group signal, such as a terminal's ISIG or hangup. It needs no
   * authorization; `sid` scopes selection to the terminal's session. False when the group
   * has no member in that root.
   */
  signalProcessGroup(directoryId: string, pgid: number, signal: number, sid?: number): boolean {
    const root = this.directories.get(directoryId);
    if (!root || this.disposed) return false;
    const sig = checkedSignal(signal);
    const targets = selectProcessGroup(root.directory, pgid, {
      rootPid: root.pid,
      ...(sid === undefined ? {} : { sid }),
    });
    if (targets.length === 0) return false;
    this.deliverGroup(root, targets, sig);
    return true;
  }
  rejectExec(
    message: Extract<WorkerProcessMessage, { operation: "exec" }>,
    error: unknown,
  ): Promise<void> {
    const pending = this.admission.then(() => this.discardExec(message, error));
    this.admission = pending.catch((error) => this.report(error));
    return pending;
  }
  private completeExec(
    message: Extract<WorkerProcessMessage, { operation: "exec" }>,
    result: number,
    error?: unknown,
  ): void {
    if (
      !isSharedBuffer(message.completion) ||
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
    try {
      const handoff = commandExecTransfer(transport);
      return !handoff || controlLoad(handoff) === transport.generation;
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
      return false;
    }
  }
  private confirmExec(transport: WorkerProcessTransport): void {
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
    let descriptors: DescriptorTable | undefined;
    let codec: WorkerDescriptorCodec | undefined;
    try {
      const sender = this.get(senderPid ?? transport.pid);
      if (
        this.disposed ||
        !sender ||
        sender.pid !== transport.pid ||
        workerProcessDirectoryId(sender) !== workerProcessDirectoryId(transport) ||
        readOutcome(workerProcessState(sender).signals.outcome)
      )
        throw new ProcessError(ProcessErrno.SRCH, "exec sender has exited");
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
      codec = this.codec(transport);
      descriptors = new DescriptorTable();
      installWorkerBindings(transport, descriptors, codec);
      supervisor.beginReplacement(transport.pid, {
        request: message.request,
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
          this.transports.set(transport.pid, transport);
          this.confirmExec(transport);
        },
        discard: (staged) =>
          this.cleanupTransfer(transport, () => this.releaseExec(transport, staged, codec)),
      });
    } catch (error) {
      await this.discardExec(message, error, descriptors);
    }
  }
  private checkSpawnReservation(
    transport: WorkerProcessTransport,
    request: import("./types.js").SpawnRequest,
    state: ReturnType<typeof workerProcessState>,
  ): void {
    if (transport.generation !== 1)
      throw new ProcessError(ProcessErrno.INVAL, "spawn image generation must be one");
    if (checkedProcessKind(request.processKind) !== state.processKind)
      throw new ProcessError(ProcessErrno.INVAL, "spawn kind conflicts with published reservation");
    if (
      request.job <= 0 &&
      (checkedJobLifetime(request.job, request.jobLifetime) !== state.jobLifetime ||
        state.jobOwner !== state.parentPid)
    )
      throw new ProcessError(ProcessErrno.INVAL, "job lifetime conflicts with shared reservation");
    if (transport.cwd !== request.cwd)
      throw new ProcessError(ProcessErrno.INVAL, "spawn cwd conflicts with process transport");
    checkSpawnMembership(state);
  }
  private async spawn(
    transport: WorkerProcessTransport,
    request: import("./types.js").SpawnRequest,
  ): Promise<void> {
    const state = workerProcessState(transport);
    // A repeated message owns no new references. Reject without discarding the retained
    // lifetimes already held by the first accepted process.
    const existing = this.get(state.pid);
    if (existing && workerProcessDirectoryId(existing) === workerProcessDirectoryId(transport)) {
      this.trace(transport, "dropped", "duplicate-process");
      throw new ProcessError(ProcessErrno.INVAL, "process identity is already registered");
    }
    let codec: WorkerDescriptorCodec | undefined;
    let admitted = false;
    let reason: ProcessAdmissionEvent["reason"] = "admission-failed";
    try {
      codec = this.codec(transport);
      this.checkSpawnReservation(transport, request, state);
      if (existing)
        throw new ProcessError(
          ProcessErrno.SRCH,
          "process directory conflicts with registered identity",
        );
      if (this.disposed) {
        reason = "broker-disposed";
        throw new ProcessError(ProcessErrno.SRCH, "process broker is disposed");
      }
      const parentTransport =
        this.get(state.parentPid) ?? this.directories.get(workerProcessDirectoryId(transport));
      if (
        !parentTransport ||
        workerProcessDirectoryId(parentTransport) !== workerProcessDirectoryId(transport)
      ) {
        reason = parentTransport ? "directory-mismatch" : "unknown-parent";
        throw new ProcessError(ProcessErrno.SRCH, "unknown process parent");
      }
      reason = "activation-failed";
      const supervisor = await this.ready();
      if (this.disposed) {
        reason = "broker-disposed";
        throw new ProcessError(ProcessErrno.SRCH, "process broker is disposed");
      }
      this.options.beforeAdmit?.(transport);
      // Reserve the authoritative leader/owner before a codec can fail. Transferred
      // endpoints belong to this child, not the parent's mutable or already-reaped table.
      this.transports.set(state.pid, transport);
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
      admitted = true;
      this.options.onAdmitted?.(transport);
      this.trace(transport, "reserved");
      const descriptors = supervisor.get(state.pid)!.image.descriptors;
      reason = "binding-failed";
      installWorkerBindings(transport, descriptors, codec);
      this.trace(transport, "bound");
      const resources = new Set<Resource>();
      for (const binding of transport.bindings) {
        const resource = descriptors.get(binding.fd)!.resource;
        if (resources.has(resource)) continue;
        resources.add(resource);
        if (
          !this.options.canExec &&
          (resource.kind === "pipe" || resource.kind === "terminal") &&
          resource.revoke
        )
          supervisor.registerCurrentImageRevocation(state.pid, () => resource.revoke!());
      }
      // A kill may have won before lazy admission, including after the sender already exited.
      // start() adopts the shared decision and never launches an already-dead worker.
      if (this.options.onAdmission) {
        const selected = readOutcome(state.signals.outcome);
        this.trace(transport, selected ? "skipped" : "starting", preselectedReason(selected));
      }
      void supervisor.start(state.pid).catch((error) => this.report(error));
      this.pump();
    } catch (error) {
      this.trace(transport, "rejected", reason);
      await this.cleanupTransfer(transport, () =>
        this.rejectSpawn(transport, error, codec, admitted, existing),
      );

      throw error;
    }
  }
  /** Deterministic host pump, also useful when the embedding owns a single relay loop. */
  pump(): void {
    this.options.pumpPipes?.();
    const supervisor = this.supervisor;
    if (!supervisor) return;
    for (const root of this.directories.values()) {
      settleDirectoryJobLifetimes(root.directory);
      for (const group of directoryGroups(root.directory)) {
        const local = supervisor.job(group.id);
        const lifetime = local ? loadUnlessCollected(group.lifetime) : undefined;
        if (local && lifetime !== undefined) local.lifetimeState = sharedLifetimeState(lifetime);
      }
      helpDirectoryJobs(root.directory);
    }
    for (const job of Array.from(supervisor.table.jobValues()))
      supervisor.reconcileCollectedJob(job.id);
    for (const [pid, transport] of this.transports) {
      const record = supervisor.get(pid);
      try {
        const state = workerProcessState(transport);
        if (!record || record.result) continue;
        observeSharedOutcome(supervisor, pid, state.signals);
      } catch (error) {
        if (!isCollectedProcess(error)) throw error;
        if (record?.result) supervisor.table.remove(pid);
        if (!record || record.result) {
          this.transports.delete(pid);
          this.failedCleanup.delete(pid);
        }
      }
    }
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
      await waitAsync(wake, 0, expected).value;
    }
  }
  private async rejectSpawn(
    transport: WorkerProcessTransport,
    error: unknown,
    codec: WorkerDescriptorCodec | undefined,
    admitted: boolean,
    existing: WorkerProcessTransport | undefined,
  ): Promise<void> {
    const state = workerProcessState(transport);
    if (admitted) {
      // Discard is idempotent with imported descriptions released by failStart.
      const errors = this.discardResources(transport, codec);
      if (errors.length) this.failedCleanup.add(state.pid);
      this.supervisor!.failStart(state.pid, error);
      if (transport.commandTransfer)
        this.throwCleanupErrors(errors, "Spawn transfer cleanup failed");
      return;
    }
    if (!existing) {
      this.transports.set(state.pid, transport);
      this.failedCleanup.add(state.pid);
    }
    claimOutcome(state.signals.outcome, startFailure(error), undefined, describeStartError(error));
    const errors = this.discardResources(transport, codec);
    const cleanup = { resourcesReleased: errors.length === 0, fenced: false };
    if (!existing) this.rejectedCleanup.set(state.pid, cleanup);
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
    if (!existing) {
      this.transports.delete(state.pid);
      this.failedCleanup.delete(state.pid);
      this.rejectedCleanup.delete(state.pid);
    }
    confirmRejectedProcess(transport, cleanup);
    this.publishRetirement(state.job);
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
    this.accesses.dispose();
    this.laneWaiters.dispose();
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
    this.pump();
    for (const [pid, transport] of this.transports) {
      if (transport.resources.length === 0) {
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
    this.transports.clear();
    this.directories.clear();
    this.failedCleanup.clear();
    this.stopListening?.();
    this.stopListening = undefined;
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

/** A refused sender's request completes with ESRCH, so a page-realm caller never waits. */
export function rejectOwnerRequest(
  message: Extract<WorkerProcessMessage, { operation: "request" }>,
): void {
  const lane = OwnerLaneView.attach(message.lane);
  const claim = lane?.claim(message.id);
  if (!lane || !claim) return;
  lane.complete(claim.id, -ProcessErrno.SRCH);
  wakeRequester(message.transport);
}

/** The lane already holds the answer; a malformed or collected transport has no waiter. */
function wakeRequester(transport: WorkerProcessTransport): void {
  try {
    wakeWorkerProcess(transport);
  } catch (error) {
    if (!(error instanceof TypeError) && !isCollectedProcess(error)) throw error;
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

import { requireGroupPlan } from "../link/issuance.js";
import type { SharedLinkPlan } from "../link/image.js";
import { type ProcessObservationTransfer } from "../proc/observation.js";
import type { GraphicsGrant } from "./display/protocol.js";
import { type SharedControlGrant } from "../memory/control.js";
import { bytes, type Headroom } from "../memory/reservations.js";
import { type MemoryDeclaration } from "../memory/declarations.js";
import {
  atomicsLoad,
  BigInt64ArrayConstructor,
  reflectApply,
  isInstance,
} from "../proc/intrinsics.js";
import { SenderAdmission } from "./process-broker/sender-admission.js";
import { TerminalOutputs } from "./process-broker/terminal-outputs.js";
import { CommandLaunch } from "./process-broker/command-launch.js";
import { CommandScopes, requestSignalIfPresent } from "./process-broker/command-scopes.js";
import { ProcessImages, type ImageControllerBindings } from "./process-broker/process-images.js";
import { RootDirectories } from "./process-broker/root-directories.js";
import { GroupAdmission } from "./process-broker/group-admission.js";
import { ReadyWorkerPool } from "./process-broker/worker-pool.js";
import { yieldTask } from "./yield-task.js";
import {
  processStartRecord,
  startSnapshot,
  type ProcessStartRecord,
  type ProcessStartState,
} from "./process-start.js";
import { snapshotHostIdentity, type RuntimeHostIdentity } from "./process-context.js";
import { drainDiagnostic } from "./diagnostic.js";
import {
  MemoryGroups,
  type MemberLease,
  type MemoryGroupHandle,
  type MemoryGroupSnapshot,
} from "../group/state.js";
import { WorkerExecutableAccess } from "../proc/worker-access.js";
import {
  directoryProcesses,
  peekDirectoryJob,
  peekDirectoryProcess,
  isCollectedProcess,
} from "../proc/directory.js";
import { controlLoad } from "../proc/control.js";
import { type FilesystemIdentity, isRevoked } from "../fs/protocol.js";

import type { ProcessSupervisor, RootProcessOptions } from "../proc/supervisor.js";
import type { CommandPrograms } from "../proc/registry.js";
import type { ProcessJob, ProcessRecord } from "../proc/table.js";
import {
  type ProcessContext,
  type CommandProcessContext,
  type ProcessHandle,
  checkedKillSignal,
  ProcessErrno,
  ProcessError,
} from "../proc/types.js";
import { requestSignal, type SignalTransport } from "../proc/signals.js";
import { OutcomeCell, claimOutcome, readOutcome } from "../proc/outcome.js";
import { WorkerProcessBroker } from "../proc/worker-broker.js";
import {
  captureTerminalLifetime,
  type TerminalProcessLifetime,
} from "../proc/terminal-lifetime.js";
import { type ProcessAdmissionEvent } from "../proc/admission.js";
import {
  wakeWorkerProcess,
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import { createFilesystemDescriptorCodec } from "../proc/filesystem-codec.js";
import { WorkerPipeBroker, WorkerPipeHost } from "../proc/worker-pipes.js";
import { createRuntimeTerminalCodec } from "./runtime-terminals.js";
import { deliveredTerminalOutput } from "./terminal-output.js";
import type { RuntimeWorkerRequest } from "./worker.js";
import type { RuntimeNetworkPathScope } from "./net/runtime.js";
import type { FileHandle } from "../core/filesystem.js";
import type { OperationOwner } from "./operations/owner.js";
import type { OperationDiagnostics } from "./operations/types.js";

import { RootDescendantPreparations } from "./terminal/descendant-preparation.js";

export type {
  RootDescendantPreparation,
  RootPreparationCompletion,
  RuntimeDescendant,
} from "./terminal/descendant-preparation.js";

import {
  NativeObservationOwner,
  NativeReturnFollowers,
  nativeStopHandle,
  observationKey,
  type NativeStopHandle,
} from "./process-broker/native-consumers.js";
import type {
  BrowserProcessBrokerOptions,
  MemoryGroupLaunch,
  ProcessController,
  RootMemoryGroupMember,
  RuntimeRootOptions,
  WorkerLaunchOptions,
  WorkerMemoryObservation,
} from "./process-broker/contracts.js";
export type {
  BrowserProcessBrokerOptions,
  MemoryGroupLaunch,
  ProcessController,
  ProcessFilesystem,
  RootMemoryGroupMember,
  RuntimeRootOptions,
  WorkerLaunchOptions,
  WorkerMemoryObservation,
} from "./process-broker/contracts.js";

interface PendingLaunch {
  readonly observation: ProcessObservationTransfer;
  readonly start: ProcessStartRecord;
  acquiring: boolean;
  readonly acquired: Promise<void>;
  readonly settled: Promise<void>;
}
interface RuntimeLaunch {
  active: boolean;
  pending?: PendingLaunch;
}
export class BrowserProcessBroker {
  private readonly hostIdentity: RuntimeHostIdentity | null;
  private suspended = false;
  private readonly preparations = new RootDescendantPreparations({
    root: (pid) => this.rootDirectories.transportFor(pid),
    generation: (pid) => this.options.table.get(pid)?.image.generation,
    suspended: () => this.suspended,
    retainRoot: (pid) => this.retainRoot(pid),
    launch: (context) => this.launchAdapter(context),
    onSettled: () => this.groups?.settleStopping(),
    report: (error) => this.report(error),
  });
  private readonly retirementGate = Promise.withResolvers<void>();
  private disposing?: Promise<void>;
  private activation?: Promise<ProcessSupervisor>;
  private supervisor?: ProcessSupervisor;
  private readonly pipes: WorkerPipeBroker;
  private readonly workers = new ReadyWorkerPool();
  private readonly rootDirectories: RootDirectories;
  private readonly commands = new CommandScopes();
  private readonly commandLaunch: CommandLaunch;
  private readonly controllers = new Map<number, ProcessController>();
  private revokedControllers = new Set<number>();
  private quiescedControllers = new Set<number>();
  private controllerStops?: Map<number, { pending: Promise<void>; controllerStop: boolean }>;
  private launches?: Set<number>;
  private pendingLaunches?: Map<number, PendingLaunch>;
  private readonly settledGroupAcquisitions = new Set<string>();
  private readonly groupAdmission = new GroupAdmission(
    (directory) => this.groupIntentsSettled(directory),
    () => this.groups?.settleStopping(),
    (error) => this.report(error),
  );
  private readonly terminalOutputs: TerminalOutputs;
  private readonly images: ProcessImages;
  #operations?: OperationOwner;
  #operationsUnavailable = false;
  private readonly launchStates = new WeakMap<object, RuntimeLaunch>();
  private readonly fences = new Map<number, Promise<void>>();
  private readonly startupDiagnostics = new Set<Promise<void>>();
  private readonly admission: SenderAdmission;
  private cleanupCodec?: WorkerDescriptorCodec;
  private readonly acquiredProcesses = new Map<number, string>();
  private readonly retainedRootStops = new Map<number, ProcessController>();
  private readonly capturedControllerRevocations = new Map<number, () => void>();
  private readonly capturedControllerStops = new Map<number, () => void | Promise<void>>();
  private readonly controllerNativeReturns = new Map<number, NativeReturnFollowers>();
  private readonly controllerNativeStops = new Map<number, NativeStopHandle>();
  private readonly observationOwners = new Map<number, NativeObservationOwner>();
  private readonly neverConstructed = new WeakMap<object, number>();
  private readonly nativeLaunchReturns = new Map<number, () => void>();
  private readonly replacementDiagnostics = new WeakSet<object>();
  private readonly terminalLifetimes = new Map<number, TerminalProcessLifetime>();
  private groups?: MemoryGroups;
  private rootGroups?: Map<number, MemberLease>;
  private readonly stopTrackingConsumers: () => void;
  private readonly accesses = new WorkerExecutableAccess({
    active: (sender) => !this.suspended && !isRevoked(this.filesystem(sender)),
    check: async (_sender, path, cwd, active) => {
      await this.options.registry.check(path, cwd, active);
      return 0;
    },
  });
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly transport: WorkerProcessBroker;
  constructor(private readonly options: BrowserProcessBrokerOptions) {
    this.commandLaunch = new CommandLaunch(options, {
      suspended: () => this.suspended,
      transportFor: (pid) => this.transport.get(pid),
      filesystem: (transport) => this.filesystem(transport),
      controllerFor: (pid) => this.controllerFor(pid),
      signal: (pid, signal, target) => this.publishProcessSignal(pid, signal, target),
    });
    this.terminalOutputs = new TerminalOutputs(
      options,
      () => this.suspended,
      (error) => this.report(error),
    );
    this.pipes = new WorkerPipeBroker({
      allocateShared: (length) =>
        options.reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
      // Shell pipelines relay one write per reader request; a clamped timer would pace
      // each of those writes at 4 ms.
      relayYield: yieldTask,
    });
    void this.retirementGate.promise.catch(() => {});
    this.hostIdentity = snapshotHostIdentity(options.hostIdentity);
    this.transport = new WorkerProcessBroker({
      supervisor: () => this.ready(),
      codec: (transport) => this.descriptorCodec(transport),
      discard: (token) => this.discardCodec().discard(token),
      onPipe: (handle) =>
        this.pipes.attach(handle as import("../proc/pipes.js").PipeEndpointHandle),
      pumpPipes: () => this.pipes.pump(),
      onError: (error) => this.report(error),
      onAdmission: options.onProcessAdmission,
      nativeReturn: (transport) => this.processNativeReturn(transport),
      onAdmitted: (transport) => this.acquireProcess(transport),
      quiesce: (_pid, transport) => this.quiesceUnstarted(transport),
      beforeAdmit: (transport) => this.commands.checkAdmission(transport),
      transferCleanup: (transport, cleanup) => this.commands.trackTransfer(transport, cleanup),
      retireRejected: (transport) => this.retireRejectedCommand(transport),
      canExec: (transport) => this.images.canExec(transport),
      discardExec: (transport) => {
        const filesystem = this.filesystem(transport);
        this.options.filesystem.revoke(filesystem);
        if (this.commands.contains(transport)) return this.options.filesystem.quiesce(filesystem);
        this.options.filesystem.reap(filesystem);
      },
    });
    this.rootDirectories = new RootDirectories(
      options,
      {
        transport: this.transport,
        commands: this.commands,
        commandLaunch: this.commandLaunch,
        terminalOutputs: this.terminalOutputs,
        preparations: this.preparations,
      },
      {
        suspended: () => this.suspended,
        supervisor: () => this.supervisor,
        controllerFor: (pid) => this.controllerFor(pid),
        registerController: (pid, controller) => this.registerController(pid, controller),
        reserveRoot: (root, controller) => this.reserveRoot(root, controller),
        acquireObservation: (observation) => this.acquireObservation(observation),
        retainObservation: (pid) => this.observationOwners.get(pid)?.acquire(),
        retireReadyRoots: () => this.retireRoots(),
        filesystem: (transport) => this.filesystem(transport),
        acquireProcess: (transport) => this.acquireProcess(transport),
        acquireController: (pid) => this.acquireController(pid),
        revokeController: (pid) => this.revokeController(pid),
        revokeRuntimeProcess: (pid) => this.revokeRuntimeProcess(pid),
        descriptorCodec: (transport) => this.descriptorCodec(transport),
        report: (error) => this.report(error),
      },
    );
    this.admission = new SenderAdmission(this.transport, this.commands, options, {
      suspended: () => this.suspended,
      filesystem: (sender) => this.filesystem(sender),
      keepsDirectory: (directory) =>
        Array.from(this.rootDirectories.transports()).some(
          (root) => workerProcessDirectoryId(root) === directory,
        ),
      accessFor: (pid) => this.images.accessFor(pid) ?? this.accesses,
      revoke: (pid, directory) => this.revokeRuntimeProcess(pid, directory),
      discardCodec: () => this.discardCodec(),
      quiesceUnstarted: (transport) => this.quiesceUnstarted(transport),
      retireRejectedCommand: (transport) => this.retireRejectedCommand(transport),
      report: (error) => this.report(error),
    });
    this.images = new ProcessImages(
      options,
      {
        transport: this.transport,
        workers: this.workers,
        pipes: this.pipes,
        rootDirectories: this.rootDirectories,
        terminalOutputs: this.terminalOutputs,
        admission: this.admission,
        commands: this.commands,
        hostIdentity: this.hostIdentity,
      },
      {
        suspended: () => this.suspended,
        filesystem: (transport) => this.filesystem(transport),
        launchState: (context) => this.launchState(context),
        nativeReturn: (pid) => this.nativeLaunchReturns.get(pid),
        takeController: (pid) => this.takeImageController(pid),
        forgetController: (pid) => this.forgetImageController(pid),
        neverConstructed: (error, pid) => this.neverConstructed.set(error, pid),
        checkGuestImage: (pid, generation) => this.checkGuestImage(pid, generation),
        admitGroupMember: (pid, transport, join, ticket) =>
          this.admitGroupMember(pid, transport, join, ticket),
        acknowledgeReplacement: (pid, generation) =>
          this.supervisor?.acknowledgeReplacement(pid, generation),
        checkGroupIntents: (pid, directory, buffer) =>
          this.checkGroupIntents(pid, directory, buffer),
        collect: (pid) => this.collectRuntimeProcess(pid),
        closeObservation: (pid) => this.observationOwners.get(pid)?.close(),
        failObservation: (pid, error) => this.observationOwners.get(pid)?.fail(error),
        finalizeProcess: (pid) => this.finalizeProcess(pid),
        retireController: (pid, controller) => this.retireChildController(pid, { controller }),
        quiesceProcess: (pid) => this.quiesceProcess(pid),
        signalStop: (pid) => this.signalStop(pid),
        watch: () => this.watch(),
        report: (error) => this.report(error),
        runtimeMessage: (message, pid) => this.runtimeMessage(message, pid),
        rejectRuntimeMessage: (message, pid, reason) =>
          this.rejectRuntimeMessage(message, pid, reason),
      },
    );
    this.stopTrackingConsumers = options.table.onRemove((record) => {
      this.releaseAcquiredProcess(record.pid);
      this.settledGroupAcquisitions.delete(observationKey(record.observation));
      this.groups?.settleStopping();
    });
  }
  ready(): Promise<ProcessSupervisor> {
    return (this.activation ??= (this.options.activate?.() ?? import("../proc/index.js")).then(
      (proc) => {
        const supervisor = (this.supervisor = new proc.ProcessSupervisor({
          registry: this.options.registry,
          commandPrograms: (rootPid) => this.commands.programsFor(rootPid),
          table: this.options.table,
          launch: (context) => this.launchPrepared(context),
          launchCommand: (context) => this.launchPrepared(context),
          canConfirmExit: (pid) => {
            return (
              this.suspended ||
              (this.images.canConfirmExit(pid) ??
                this.controllerFor(pid)?.canConfirmExit?.() ??
                true)
            );
          },
          quiesce: (pid) => this.quiesceProcess(pid),
          retire: (pid) => this.retireProcess(pid),
          stopImage: (pid, generation, active) => this.stopImage(pid, generation, active),
          commitReplacement: (pid, generation, resolved) =>
            this.images.commitReplacement(pid, generation, resolved),
          replacementFailed: (pid, error) => this.reportReplacementFailure(pid, error),
          staleImage: (pid) => {
            const record = this.options.table.get(pid);
            if (record) this.admission.traceProcess(record, "dropped", "stale-image");
          },
          startFailed: (pid, error, active) => this.writeStartupDiagnostic(pid, error, active),
          onError: (error) => this.report(error),
        }));
        supervisor.onChildExit((event) => {
          this.revokeRuntimeProcess(event.pid);
          const transport = this.transport.get(event.pid);
          if (transport && !this.images.acknowledged(event.pid))
            this.options.filesystem.revoke(this.filesystem(transport));
          void (async () => {
            try {
              this.controllerFor(event.pid)?.exited?.(event);
            } finally {
              // Notification failures cannot skip failed-start cleanup. Report them only
              // after the same fenced physical stop used by successful notifications.
              const stopping = this.images.stopFor(event.pid);
              if (stopping) await stopping;
              else {
                await this.pendingLaunches?.get(event.pid)?.settled;
                if (!this.launches?.has(event.pid)) await this.stopController(event.pid);
              }
              this.observationOwners.get(event.pid)?.close();
              this.retireRoots();
            }
          })().catch((error) => this.report(error));
        });
        supervisor.onProcessQuiescent((event) => {
          this.fences.delete(event.pid);
          this.releaseAcquiredProcess(event.pid);
          this.groups?.settleStopping();
        });
        supervisor.onJobReap(() => this.retireRoots());
        this.rootDirectories.activateExisting(supervisor);
        if (this.suspended) supervisor.dispose();
        return supervisor;
      },
    ));
  }
  private async launchPrepared(
    context: ProcessContext | CommandProcessContext,
  ): Promise<ProcessHandle> {
    return this.preparations.launch(context, this.transport.get(context.pid));
  }
  private launchAdapter(
    context: ProcessContext | CommandProcessContext,
  ): ProcessHandle | Promise<ProcessHandle> {
    if (this.suspended) throw new Error("Process broker is disposed");
    const transport = this.transport.get(context.pid);
    const command = transport && this.commands.contains(transport);
    if (command) {
      this.admission.traceProcess(context, "launching");
      this.commands.checkAdmission(transport);
    }
    this.acquireObservation(context.observation, true);
    const observation = this.observationOwners.get(context.pid);
    const nativeReturned = this.nativeLaunchReturns.get(context.pid) ?? observation?.acquire();
    let controllerReturn: NativeReturnFollowers | undefined;
    const failedLaunch = (error: unknown) => {
      if (this.images.generation(context.pid) === context.generation) return;
      if (
        typeof error === "object" &&
        error !== null &&
        this.neverConstructed.get(error) === context.pid
      ) {
        if (context.generation === 1) nativeReturned?.();
      } else if (controllerReturn && nativeReturned) controllerReturn.follow(nativeReturned);
      else {
        this.images.forgetStop(context.pid);
        observation?.fail(error);
      }
    };
    const invokeLauncher = (): ProcessHandle | Promise<ProcessHandle> => {
      if ("command" in context) return this.commandLaunch.launch(context);
      if (command || context.execution?.kind === "host") return this.options.launch(context);
      const controller = this.controllerFor(context.pid);
      if (!controller?.launch) return this.options.launch(context);
      controllerReturn = this.controllerNativeReturnFor(context.pid);
      const candidate = controller.launch(context);
      if (candidate !== undefined && candidate !== null) return candidate;
      controllerReturn = undefined;
      return this.options.launch(context);
    };
    if (nativeReturned) this.nativeLaunchReturns.set(context.pid, nativeReturned);
    if (!command) this.admission.traceProcess(context, "launching");
    const launch = this.launchState(context);
    launch.active = true;
    (this.launches ??= new Set()).add(context.pid);
    let acquireLaunch!: () => void, settleLaunch!: () => void;
    // A launcher may select an outcome synchronously before returning its handle.
    // Retain its cleanup authority before invoking any adapter code.
    const pendingLaunch = {
      observation: context.observation,
      start: processStartRecord(context),
      acquiring: true,
      acquired: new Promise<void>((resolve) => {
        acquireLaunch = resolve;
      }),
      settled: new Promise<void>((resolve) => {
        settleLaunch = resolve;
      }),
    };
    launch.pending = pendingLaunch;
    this.settledGroupAcquisitions.delete(observationKey(context.observation));
    (this.pendingLaunches ??= new Map()).set(context.pid, pendingLaunch);
    const settled = () => {
      pendingLaunch.acquiring = false;
      this.settledGroupAcquisitions.add(observationKey(context.observation));
      launch.pending = undefined;
      if (this.pendingLaunches?.get(context.pid) === pendingLaunch)
        this.pendingLaunches.delete(context.pid);
      this.releaseAcquiredProcess(context.pid);
      acquireLaunch();
      settleLaunch();
      this.groups?.settleStopping();
    };
    let launched: ProcessHandle | Promise<ProcessHandle>;
    try {
      launched = invokeLauncher();
    } catch (error) {
      failedLaunch(error);
      launch.active = false;
      this.launches.delete(context.pid);
      settled();
      throw error;
    }
    const track = (handle: ProcessHandle): ProcessHandle => {
      pendingLaunch.acquiring = false;
      this.settledGroupAcquisitions.add(observationKey(context.observation));
      // Worker acquisition already clears the previous image's stop. A late handle
      // must retain the stop started while its adapter acquisition was pending.
      this.admission.traceProcess(context, "launched");
      const terminal = this.terminalLifetimes.get(context.pid);
      if (this.images.has(context.pid) || !this.controllerFor(context.pid)) {
        const adapter = this.images.acceptAdapter(context.pid, context.generation, handle);
        launch.active = false;
        this.launches?.delete(context.pid);
        settled();
        return this.images.has(context.pid)
          ? (adapter ?? handle)
          : this.bindRootGroup(
              context.pid,
              nativeStopHandle(
                handle,
                terminal,
                nativeReturned,
                () => observation?.close(),
                (error) => observation?.fail(error),
              ),
            );
      }
      acquireLaunch();
      const ownedHandle = this.bindRootGroup(
        context.pid,
        nativeStopHandle(
          handle,
          terminal,
          nativeReturned,
          () => observation?.close(),
          (error) => observation?.fail(error),
        ),
      );
      this.groups?.settleStopping();
      // External launchers own their physical handle. Keep controller authority until
      // that handle's asynchronous cleanup settles, not merely its child-exit event.
      return {
        terminate: () => {
          let pending: void | Promise<void>;
          try {
            const stopped = ownedHandle.terminate();
            const stopController = this.controllerNativeStopFor(context.pid);
            const stopCapturedController = () => stopController?.terminate();
            pending = stopped ? stopped.then(stopCapturedController) : stopCapturedController();
          } catch (error) {
            settled();
            throw error;
          }
          if (pending) {
            const stopping = pending
              .then(() => {
                this.controllerStops?.delete(context.pid);
                launch.active = false;
                this.launches?.delete(context.pid);
                this.retireChildController(context.pid);
              })
              .finally(settled);
            (this.controllerStops ??= new Map()).set(context.pid, {
              pending: stopping,
              controllerStop: false,
            });
            return stopping;
          }
          launch.active = false;
          this.launches?.delete(context.pid);
          this.retireChildController(context.pid);
          settled();
        },
      };
    };
    if (!("then" in launched)) return track(launched);
    // Disposal owns late external handles too. Settlement follows physical cleanup,
    // not just promise resolution, so retirement cannot outrun a pending launcher.
    return Promise.resolve(launched).then(track, (error) => {
      failedLaunch(error);
      launch.active = false;
      this.launches?.delete(context.pid);
      settled();
      // A terminal outcome can win while this external launcher is still pending.
      if (readOutcome(context.outcome))
        void this.stopController(context.pid)?.catch((error) => this.report(error));
      throw error;
    });
  }
  /** Register an explicit adapter controller (including legacy transports), not a default adapter. */
  registerController(pid: number, controller: ProcessController): void {
    if (this.suspended) throw new Error("Process broker is disposed");
    if (this.controllerFor(pid)) throw new Error(`Process ${pid} already has a controller`);
    const observation =
      this.rootDirectories.reserved(pid)?.observation ?? this.options.table.get(pid)?.observation;
    if (observation) this.acquireObservation(observation);
    const stop = controller.stop;
    const capturedStop = stop
      ? () => reflectApply(stop, controller, []) as void | Promise<void>
      : undefined;
    const revoke = this.controllerRevocation(controller);
    if (!this.images.registerController(pid, controller, revoke, capturedStop)) {
      if (capturedStop) this.capturedControllerStops.set(pid, capturedStop);
      this.controllers.set(pid, controller);
      this.capturedControllerRevocations.set(pid, revoke);
    }
    this.captureControllerStop(pid);
    this.acquireController(pid);
    if (this.supervisor?.get(pid)) this.supervisor.registerCurrentImageRevocation(pid, revoke);
  }
  /** Reserve an externally executed root without activating the optional supervisor. */
  reserveRoot(root: RootProcessOptions, controller: ProcessController = {}): number {
    return this.rootDirectories.reserve(root, controller);
  }
  /** Keep an accepted external spawn's ancestry until its asynchronous admission finishes. */
  retainRoot(pid: number): () => void {
    return this.rootDirectories.retain(pid);
  }
  private retireRoots(): void {
    for (const { pid, root } of this.rootDirectories.retirable()) {
      const controller = this.controllerFor(pid);
      this.observationOwners.get(pid)?.close();
      this.transport.releaseRoot(pid);
      this.options.table.remove(pid);
      if (root && !this.options.table.job(root.job)?.members.size)
        this.options.table.removeJob(root.job);
      this.rootDirectories.forgetCompleted(pid);
      this.commands.delete(pid);
      this.rootDirectories.forgetReservation(pid);
      this.preparations.removeRoot(pid);
      this.commandLaunch.remove(pid);
      if (controller && this.capturedControllerStops.has(pid))
        this.retainedRootStops.set(pid, controller);
      this.controllers.delete(pid);
      this.capturedControllerRevocations.delete(pid);
      this.quiescedControllers.delete(pid);
      this.revokedControllers.delete(pid);
      this.rootDirectories.forgetTransport(pid);
      this.terminalOutputs.retire(pid);
      this.rootDirectories.forgetRegistry(pid);
      this.fences.delete(pid);
      this.releaseAcquiredProcess(pid);
      try {
        controller?.retired?.();
      } catch (error) {
        this.report(error);
      }
    }
  }
  async adoptRoot(
    root: RootProcessOptions & { readonly memory: readonly MemoryDeclaration[] },
    controller: ProcessController = {},
  ): Promise<number> {
    const pid = this.rootDirectories.reserveExternal(root, controller);
    // Reservation transfers an external consumer's teardown capabilities to this owner.
    // Activation may fail after creating its table record; keep those capabilities until
    // disposal even when the caller observes a rejected admission promise.
    await this.ready();
    if (this.suspended) throw new Error("Process broker is disposed");
    return pid;
  }
  async adoptRuntimeRoot(
    transport: WorkerProcessTransport,
    options: RuntimeRootOptions,
  ): Promise<void> {
    this.rootDirectories.adopt(transport, options);
    if (this.activation) {
      const supervisor = await this.activation;
      if (this.suspended) throw new Error("Process broker is disposed");
      this.rootDirectories.activateRuntime(supervisor, transport);
    }
  }
  async adoptCommandRoot(
    transport: WorkerProcessTransport,
    options: RuntimeRootOptions,
    programs: CommandPrograms,
  ): Promise<void> {
    if (this.suspended || !this.supervisor) throw new Error("Process broker is unavailable");
    this.commands.register(transport, options, programs, this.options);
    try {
      await this.adoptRuntimeRoot(transport, options);
    } catch (error) {
      if (!this.rootDirectories.transportFor(transport.pid)) this.commands.delete(transport.pid);
      throw error;
    }
  }
  private async retireRejectedCommand(transport: WorkerProcessTransport): Promise<void> {
    const returned = this.processNativeReturn(transport);
    if (this.acquiredProcesses.get(transport.pid) === this.processLifetime(transport)) {
      await this.retireProcess(transport.pid, true);
      this.retireChildController(transport.pid);
    }
    returned();
  }
  commandPipeHost(
    transport: WorkerProcessTransport,
    postMessage: (message: WorkerProcessMessage) => void,
  ): WorkerPipeHost {
    const registry = this.rootDirectories.registryFor(transport.pid);
    if (!registry || !this.commands.rootFor(transport.pid))
      throw new Error("Command root is not admitted");
    return new WorkerPipeHost({
      transport,
      registry,
      postMessage,
      allocateShared: (length) =>
        this.options.reservations.buffer("control", {
          kind: "fixed-buffer",
          length: bytes(length),
        }),
    });
  }
  stopCommandRoot(root: WorkerProcessTransport): void {
    this.commands.stop(root, (pid, directory) => this.revokeRuntimeProcess(pid, directory));
  }
  checkCommandCleanup(root: WorkerProcessTransport, mayCollect: boolean): boolean {
    return this.commands.checkCleanup(
      root,
      this.supervisor,
      mayCollect,
      (pid, directory) => this.revokeRuntimeProcess(pid, directory),
      () => {
        this.transport.pump();
        this.terminalOutputs.service(root.pid);
      },
      () => this.terminalOutputs.pending(root.pid),
    );
  }
  async retireCommandRoot(root: WorkerProcessTransport): Promise<void> {
    const owner = this.observationOwners.get(root.pid);
    await this.quiesceProcess(root.pid);
    await this.rootExit(root.pid, 0);
    this.rootStopped(root.pid);
    await owner?.join();
    this.pipes.pump();
  }

  private filesystem(transport: WorkerProcessTransport): FilesystemIdentity {
    const identity = (transport.data as { filesystem?: FilesystemIdentity } | undefined)
      ?.filesystem;
    if (
      !identity ||
      typeof identity !== "object" ||
      !Number.isSafeInteger(identity.owner) ||
      identity.owner <= 0 ||
      ![
        identity.epoch,
        identity.signal,
        identity.shared,
        identity.capabilities,
        identity.sections,
        identity.ownerStates,
        identity.requestBudget,
      ].every((buffer) => buffer instanceof SharedArrayBuffer && buffer.byteLength >= 4) ||
      identity.ownerStates.byteLength < (identity.owner + 1) * 4 ||
      !Array.isArray(identity.revocations) ||
      !identity.revocations.length ||
      !identity.revocations.every(
        (buffer) => buffer instanceof SharedArrayBuffer && buffer.byteLength >= 4,
      ) ||
      !Array.isArray(identity.segments) ||
      !identity.segments.every((buffer) => buffer instanceof SharedArrayBuffer) ||
      !Array.isArray(identity.reservations) ||
      !Number.isFinite(identity.maxBytes)
    )
      throw new TypeError("runtime process has no valid filesystem identity");
    return identity;
  }
  private descriptorCodec(transport: WorkerProcessTransport) {
    return this.pipes.codec(
      createRuntimeTerminalCodec({
        fallback: createFilesystemDescriptorCodec(this.filesystem(transport), undefined, () =>
          this.options.filesystem.sweep?.(),
        ),
        output: deliveredTerminalOutput((target, data) => {
          const destination = this.terminalOutputs.forProcess(workerProcessState(transport).pid);
          return destination ? destination(target, data) : data.length;
        }),
      }),
    );
  }
  private discardCodec() {
    return (this.cleanupCodec ??= this.pipes.codec(
      createRuntimeTerminalCodec({
        fallback: createFilesystemDescriptorCodec(undefined, undefined, () =>
          this.options.filesystem.sweep?.(),
        ),
      }),
    ));
  }
  private processLifetime(transport: WorkerProcessTransport): string {
    return `${workerProcessDirectoryId(transport)}:${transport.slot}:${transport.pid}`;
  }
  private runtimeProcessLifetime(
    pid: number,
  ): { key: string; terminal: TerminalProcessLifetime } | undefined {
    // Only adopted directories can resolve a controller registered before publication.
    for (const root of this.rootDirectories.transports()) {
      const state = Array.from(directoryProcesses(root.directory)).find(
        (state) => state.pid === pid,
      );
      if (state)
        return {
          key: `${workerProcessDirectoryId(root)}:${state.slot}:${pid}`,
          terminal: captureTerminalLifetime({ directory: root.directory, slot: state.slot, pid }),
        };
    }
    return undefined;
  }
  private processNativeReturn(transport: WorkerProcessTransport): () => void {
    this.acquireController(transport.pid);
    const acquired = this.acquiredProcesses.get(transport.pid);
    const existing = this.observationOwners.get(transport.pid);
    if (
      (acquired && acquired !== this.processLifetime(transport)) ||
      (existing && !existing.matches(transport))
    )
      return () => {};
    this.acquireObservation(transport, true);
    const owner = this.observationOwners.get(transport.pid)!;
    return () => owner.close();
  }
  private captureControllerStop(pid: number): void {
    const stop = this.capturedControllerStopFor(pid);
    if (
      (this.options.table.get(pid)?.image.generation ?? 1) > 1 &&
      this.nativeLaunchReturns.has(pid)
    )
      return;
    if (!stop || !this.observationOwners.has(pid) || this.controllerNativeStopFor(pid)) return;
    const image = this.images.has(pid);
    const returned = new NativeReturnFollowers();
    const captured = this.captureConsumerStop(pid, stop, () => {
      if (!image) {
        this.controllerNativeStops.delete(pid);
        this.capturedControllerStops.delete(pid);
        this.controllerNativeReturns.delete(pid);
      }
      this.retainedRootStops.delete(pid);
      returned.returned();
      this.rootStopped(pid);
    });
    if (image) this.images.bindControllerStop(pid, returned, captured);
    else {
      this.controllerNativeReturns.set(pid, returned);
      this.controllerNativeStops.set(pid, captured);
      this.bindRootGroup(pid, captured);
    }
  }
  private acquireObservation(transfer: ProcessObservationTransfer, execution = false): void {
    const existing = this.observationOwners.get(transfer.pid);
    if (existing) {
      if (!existing.matches(transfer))
        throw new ProcessError(
          ProcessErrno.INVAL,
          "Process observation owner differs from admission",
        );
      if (execution) existing.acceptExecution();
      return;
    }
    this.observationOwners.set(
      transfer.pid,
      new NativeObservationOwner(
        transfer,
        () => this.releaseObservationOwner(transfer.pid),
        execution,
      ),
    );
    const controller = this.controllerFor(transfer.pid);
    if (controller) this.captureControllerStop(transfer.pid);
  }
  /** Capture this admitted association before handing it to an external worker. */
  rootObservation(pid: number): ProcessObservationTransfer {
    const observation =
      this.rootDirectories.reserved(pid)?.observation ?? this.options.table.get(pid)?.observation;
    if (!observation) throw new ProcessError(ProcessErrno.SRCH, "Process is not admitted");
    return observation;
  }
  private acquireProcess(transport: WorkerProcessTransport): void {
    const lifetime = this.processLifetime(transport);
    const acquired = this.acquiredProcesses.get(transport.pid);
    if (acquired && acquired !== lifetime)
      throw new Error("process consumer belongs to another lifetime");
    this.acquiredProcesses.set(transport.pid, lifetime);
    if (!acquired && this.supervisor?.get(transport.pid))
      this.supervisor.registerRevocation(transport.pid, () =>
        this.revokeRuntimeProcess(transport.pid),
      );
    this.acquireObservation(transport, workerProcessState(transport).parentPid !== 0);
    if (!this.terminalLifetimes.has(transport.pid))
      this.terminalLifetimes.set(transport.pid, captureTerminalLifetime(transport));
  }
  private acquireController(pid: number): void {
    if (this.acquiredProcesses.has(pid) || !this.controllerFor(pid)) return;
    const lifetime = this.runtimeProcessLifetime(pid);
    if (!lifetime) return;
    this.acquiredProcesses.set(pid, lifetime.key);
    this.terminalLifetimes.set(pid, lifetime.terminal);
  }
  private releaseObservationOwner(pid: number): void {
    this.observationOwners.delete(pid);
    this.nativeLaunchReturns.delete(pid);
    this.controllerNativeStops.delete(pid);
    this.capturedControllerStops.delete(pid);
    this.controllerNativeReturns.delete(pid);
    this.retainedRootStops.delete(pid);
  }
  private releaseAcquiredProcess(pid: number): void {
    if (
      this.options.table.get(pid) ||
      this.nativeLaunchReturns.has(pid) ||
      this.images.pendingStop(pid) ||
      !!this.controllerFor(pid) ||
      this.images.has(pid) ||
      this.launches?.has(pid) ||
      this.pendingLaunches?.has(pid) ||
      this.fences.has(pid)
    )
      return;
    this.acquiredProcesses.delete(pid);
    this.terminalLifetimes.delete(pid);
    if (this.observationOwners.get(pid)?.completed) this.observationOwners.delete(pid);
    this.nativeLaunchReturns.delete(pid);
  }
  private async quiesceUnstarted(transport: WorkerProcessTransport): Promise<void> {
    // prepareSpawn may register before publication; resolve against our adopted roots.
    this.acquireController(transport.pid);
    const acquired = this.acquiredProcesses.get(transport.pid) === this.processLifetime(transport);
    let filesystem: FilesystemIdentity | undefined;
    try {
      filesystem = this.filesystem(transport);
    } catch (error) {
      // Invalid metadata proves nothing about an acquired consumer, but foreign PID
      // aliases never inherit a local lifetime's physical cleanup obligations.
      if (acquired) throw error;
    }
    const pending: Promise<void>[] = [];
    if (filesystem) {
      this.options.filesystem.revoke(filesystem);
      pending.push(this.options.filesystem.quiesce(filesystem));
    }
    // The payload's identity cannot replace a controller's distinct identity or adapter fence.
    if (acquired) pending.push(Promise.resolve(this.quiesceProcess(transport.pid)));
    await Promise.all(pending);
    this.collectRuntimeProcess(transport.pid, workerProcessDirectoryId(transport));
  }
  /** A bounded root destination reports room for its writers' buffered terminal output. */
  outputDrained(rootPid: number): void {
    this.terminalOutputs.service(rootPid);
  }
  revokeRuntimeProcess(pid: number, directoryId?: string): void {
    this.accesses.revoke(pid, directoryId);
    this.images.disposeAccess(pid);
    if (directoryId === undefined) this.images.shutdownNotifications(pid);
    // A root directory owns its publication registry. Rejected foreign identities cannot
    // revoke an admitted or still-pending process that happens to use the same numeric PID.
    for (const [rootPid, transport] of this.rootDirectories.entries()) {
      if (directoryId !== undefined && workerProcessDirectoryId(transport) !== directoryId)
        continue;
      for (const state of directoryProcesses(transport.directory))
        if (state.pid === pid) {
          this.images.shutdownNotifications(pid);
          this.rootDirectories.registryFor(rootPid)?.revoke(pid);
          return;
        }
    }
  }
  async runtimeMessage(message: WorkerProcessMessage, senderPid: number): Promise<void> {
    const sender = this.admission.authorize(message, senderPid);
    if (!sender) return;
    if (message.operation === "access" || message.operation === "access-cancel") {
      await this.admission.accessMessage(message, senderPid, sender.transport, sender.result);
      return;
    }
    await this.transport.handle(message, senderPid);
    this.retireRoots();
    if (message.operation !== "pipe") this.watch();
  }
  rejectRuntimeMessage(
    message: WorkerProcessMessage,
    senderPid?: number,
    reason: ProcessAdmissionEvent["reason"] = "external-rejection",
  ): void {
    this.admission.rejectRuntimeMessage(message, senderPid, reason);
  }
  transportFor(pid: number): WorkerProcessTransport | undefined {
    return this.transport.get(pid);
  }
  /** Legacy handle ABIs have no job waiter; release their empty, unshared completion metadata. */
  releaseLegacyJob(job: number): void {
    this.retireRoots();
    const record = this.options.table.job(job);
    if (
      !record ||
      record.members.size ||
      record.pendingMembers ||
      this.states().some((state) => state.job === job)
    )
      return;
    this.supervisor?.reapJob(record.ownerPid, job);
  }
  /**
   * A fresh single-use module worker for a root the consumer launches itself.
   * It stays inert until the consumer posts its request; the consumer owns its termination.
   */
  takeWorker(workerUrl: string): Worker {
    if (this.suspended) throw new Error("Process broker is disposed");
    return this.workers.take(workerUrl);
  }
  /** Trusted external-root bootstrap field, never guest environment configuration. */
  rootControlGrant(pid: number): SharedControlGrant {
    return this.rootDirectories.rootControlGrant(pid);
  }
  /** Trusted root launcher must enroll before its bootstrap post or graphics port transfer. */
  retainRootGraphics(pid: number, graphics: GraphicsGrant, worker: Worker): void {
    this.rootDirectories.retainRootGraphics(pid, graphics, worker);
  }
  /** Capture before handing process controls to an externally owned native consumer. */
  captureRootStop(pid: number, stop: () => void | Promise<void>): () => void | Promise<void> {
    const captured = this.captureConsumerStop(pid, stop);
    return () => captured.terminate();
  }
  /** Only the native root consumer is bound. Independent captureRootStop helpers are excluded. */
  private bindRootGroup(pid: number, handle: NativeStopHandle): NativeStopHandle {
    const group = this.rootGroups?.get(pid);
    if (group) handle.bindGroup(group);
    return handle;
  }
  private captureConsumerStop(
    pid: number,
    stop: () => void | Promise<void>,
    onReturned?: () => void,
  ): NativeStopHandle {
    const owner = this.observationOwners.get(pid);
    if (!owner) throw new ProcessError(ProcessErrno.SRCH, "Root is not admitted");
    const returned = owner.acquire();
    const handle = nativeStopHandle(
      { terminate: stop },
      undefined,
      () => {
        owner.removeStop(handle);
        onReturned?.();
        returned();
      },
      () => owner.close(),
      (error) => owner.fail(error),
    );
    owner.addStop(handle);
    return handle;
  }
  /** A successful external native return acknowledges only this root's controller consumer. */
  rootStopped(pid: number): void {
    const stop = this.controllerNativeStopFor(pid);
    if (stop) {
      stop.acknowledgeReturn();
      return;
    }
    this.rootDirectories.allocationStopped(pid);
  }
  rootControlAllocated(pid: number, buffer: SharedArrayBuffer): void {
    this.rootDirectories.rootControlAllocated(pid, buffer);
  }
  /** Always false: workers transfer to their caller immediately, with no idle residency. */
  isIdleWorker(worker: Worker): boolean {
    return this.workers.isIdle(worker);
  }
  /** Includes pending/failed physical cleanup. Each result is a fresh, authority-free snapshot. */
  workerMemory(): readonly WorkerMemoryObservation[] {
    return this.images.workerMemory();
  }
  async prepareOperationDiagnostics(): Promise<void> {
    try {
      const { OperationOwner } = await import("./operations/owner.js");
      this.#operations = new OperationOwner(
        (length) =>
          this.options.reservations.buffer("control", {
            kind: "fixed-buffer",
            length: bytes(length),
          }),
        ({ pid, generation, captureId }) => {
          return this.images.ownsOperation(pid, generation, captureId);
        },
      );
    } catch {
      this.#operationsUnavailable = true;
    }
  }
  operationDiagnostics(): OperationDiagnostics {
    if (!this.options.observeOperations) return { status: "disabled" };
    try {
      return (
        this.#operations?.snapshot() ?? {
          status: this.#operationsUnavailable ? "unavailable" : "empty",
        }
      );
    } catch {
      return { status: "unavailable" };
    }
  }
  /** Snapshots for live launches, including adapters still acquiring their worker image. */
  startStates(): readonly ProcessStartState[] {
    const states = this.images.startStates();
    for (const launch of this.pendingLaunches?.values() ?? []) {
      if (!this.images.observedStart(launch.start)) states.push(startSnapshot(launch.start));
    }
    return states;
  }
  /**
   * Trusted launcher pairing for RuntimeNetwork.createHelper: the live admitted process's own
   * filesystem identity with `directory`. Nothing is attached here; the network authenticates the
   * pair (same filesystem, live identity, a directory the guest's table holds) on the guest's first
   * path request. The caller keeps owning `directory` and releases it after the helper is disposed.
   */
  networkPathScope(context: ProcessContext, directory: FileHandle): RuntimeNetworkPathScope {
    if (this.suspended) throw new Error("Process broker is disposed");
    if (!Number.isSafeInteger(directory) || directory < 0)
      throw new TypeError("Network path scope requires a directory handle");
    const transport = this.transport.get(context.pid);
    if (!transport) throw new Error("process has no admitted worker transport");
    const state = workerProcessState(transport);
    if (state.parentPid !== context.parentPid || state.job !== context.job)
      throw new Error("process context does not match its admitted transport");
    if (readOutcome(context.outcome)) throw new Error("process has already exited");
    const filesystem = this.filesystem(transport);
    if (isRevoked(filesystem)) throw new Error("process filesystem is revoked");
    return Object.freeze({ filesystem, directory });
  }
  launchWorker<T extends RuntimeWorkerRequest>(
    context: ProcessContext,
    options: WorkerLaunchOptions<T>,
  ): ProcessHandle {
    return this.images.launchWorker(context, options, this.#operations);
  }
  /** The group whose launched member runs as `pid`. Trusted embedder use only. */
  memoryGroupOf(pid: number): MemoryGroupHandle | undefined {
    return this.groups?.groupOf(pid);
  }
  /** Owner-side counters for every live group on this page. */
  memoryGroups(): readonly MemoryGroupSnapshot[] {
    return this.groups?.snapshot() ?? [];
  }
  /** Admit an adopted runtime root before posting its worker request. Successful disposal
   * stop of a root with `stop`, or the embedder's `stopped()`, settles it once. */
  admitRootMemoryGroup(
    pid: number,
    program: { readonly module: WebAssembly.Module; readonly linkPlan: SharedLinkPlan },
    join: MemoryGroupLaunch = "new",
  ): RootMemoryGroupMember {
    this.checkGuestImage(pid);
    requireGroupPlan(program?.module, program?.linkPlan);
    if (this.suspended) throw new Error("Process broker is disposed");
    const transport = this.rootDirectories.transportFor(pid);
    if (!transport) throw new Error(`Unknown runtime root ${pid}`);
    if (this.rootGroups?.has(pid)) throw new Error(`Root ${pid} already has a memory group`);
    const ticket = this.options.reservations.admit({
      pid,
      executable: "root memory group",
      guest: { kind: "group" },
      group:
        join === "new"
          ? {
              create: this.options.reservations.sizing.groupShape(
                this.options.memoryGroups?.maximumPages,
              ),
            }
          : "join",
      connection: false,
      controls: false,
    });
    let lease: MemberLease | undefined;
    let bootstrap: ReturnType<MemberLease["launch"]> | undefined;
    try {
      const admitted = (lease = this.admitGroupMember(pid, transport, join, ticket.group));
      // Finish bootstrap preparation before committing ownership of the external member.
      admitted.group.buffer();
      const { request, transfer } = (bootstrap = admitted.launch());
      ticket.launched();
      this.controllerNativeStopFor(pid)?.bindGroup(admitted);
      (this.rootGroups ??= new Map()).set(pid, admitted);
      return Object.freeze({
        group: admitted.group,
        request,
        transfer: Object.freeze(transfer),
        terminating: () => admitted.stopRequested(),
        stopped: () => this.settleRootGroup(pid, admitted),
      });
    } catch (error) {
      // No bootstrap request escaped, so no external agent can hold this incarnation.
      bootstrap?.request.port.close();
      lease?.stopped();
      ticket.abort();
      throw error;
    }
  }
  /** A settled root lease must not keep its group's backing reachable; debt stays tracked. */
  private settleRootGroup(pid: number, lease: MemberLease): void {
    lease.stopped();
    if (!lease.settled() || this.rootGroups?.get(pid) !== lease) return;
    this.rootStopped(pid);
    if (this.rootGroups?.get(pid) === lease) this.rootGroups.delete(pid);
  }
  private admitGroupMember(
    pid: number,
    transport: WorkerProcessTransport,
    join: MemoryGroupLaunch,
    headroom: Headroom | null = null,
  ): MemberLease {
    const groups = (this.groups ??= new MemoryGroups(
      this.options.memoryGroups,
      this.options.reservations.groups,
      this.options.reservations.sizing,
    ));
    const target =
      join === "inherit" ? groups.groupOf(workerProcessState(transport).parentPid) : join;
    if (!target) throw new ProcessError(ProcessErrno.SRCH, "parent has no memory group");
    const directory = transport.directory;
    return groups.admit(pid, workerProcessDirectoryId(transport), target, headroom, () =>
      this.groupAdmission.commit(directory),
    );
  }

  private groupIntentsSettled(directory: SharedArrayBuffer): boolean {
    const domain = atomicsLoad(new BigInt64ArrayConstructor(directory, 8, 1), 0);
    const domainWords = new Uint32Array(directory, 8, 2);
    const lifetimeDomain = `${domainWords[0]}:${domainWords[1]}`;
    const sameDirectory = (source: ProcessObservationTransfer) =>
      source.kind === "directory" &&
      atomicsLoad(new BigInt64ArrayConstructor(source.directory, 8, 1), 0) === domain;
    for (const launch of this.pendingLaunches?.values() ?? [])
      if (launch.acquiring && sameDirectory(launch.observation)) return false;
    if (this.preparations.blocksAdmission(sameDirectory)) return false;
    for (const state of directoryProcesses(directory)) {
      const key = `directory:${domain}:${state.slot}:${state.pid}`;
      const root = this.rootDirectories.transportFor(state.pid);
      if (root && observationKey(root) === key) continue;
      const acquiring = this.images.groupAcquisition(state.pid, key);
      if (acquiring) return false;
      if (acquiring === false) continue;
      if (this.settledGroupAcquisitions.has(key)) continue;
      if (this.settledGroupRecord(state.pid, key)) continue;
      if (
        controlLoad(state.confirmed) &&
        this.acquiredProcesses.get(state.pid) !== `${lifetimeDomain}:${state.slot}:${state.pid}`
      )
        continue;
      return false;
    }
    return true;
  }

  private settledGroupRecord(pid: number, key: string): boolean {
    const record = this.options.table.get(pid);
    if (!record || observationKey(record.observation) !== key) return false;
    // A selected outcome prevents the not-yet-invoked adapter from ever acquiring a member.
    return (
      record.image.execution?.kind === "host" ||
      (record.image.nativeAcquisition.kind === "not-invoked" && !!readOutcome(record.outcome))
    );
  }

  private writeStartupDiagnostic(
    pid: number,
    error: unknown,
    active: () => boolean,
  ): void | Promise<void> {
    const record = this.options.table.get(pid);
    if (record?.state === "starting")
      this.admission.traceProcess(record, "rejected", "start-failed");
    // Host spawns can also have a bookkeeping parent. Only an admitted runtime_proc child
    // has a parent consuming START_FAILED; keep its full diagnostic on the host, not fd 2.
    const runtimeChild =
      record !== undefined && record.parentPid !== 0 && this.transport.get(pid) !== undefined;
    if (runtimeChild) this.report(error);
    const controller = this.controllerFor(pid);
    if (controller?.startFailed) return controller.startFailed(error, active);
    if (runtimeChild) return;
    const stderr = this.images.diagnosticStderr(pid) ?? record?.image.descriptors.get(2)?.resource;
    if (stderr?.kind !== "pipe" && stderr?.kind !== "terminal") return;
    const bytes = new TextEncoder().encode(`runtime: process start failed: ${String(error)}\n`);
    const write = stderr.tryWrite;
    if (!write)
      throw new ProcessError(
        ProcessErrno.NOTSUP,
        "startup diagnostic requires immediate stderr writes",
      );
    const pending = drainDiagnostic(
      bytes,
      (bytes) => write.call(stderr, [bytes]),
      () => active() && !this.suspended,
    );
    if (pending) {
      // Await only our cancellable drains during broker teardown, never an arbitrary adapter
      // promise. The supervisor explicitly retires custom sink ownership on disposal.
      this.startupDiagnostics.add(pending);
      void pending.finally(() => this.startupDiagnostics.delete(pending)).catch(() => {});
    }
    return pending;
  }
  private collectRuntimeProcess(pid: number, directory?: string): void {
    for (const [rootPid, transport] of this.rootDirectories.entries()) {
      if (directory !== undefined && workerProcessDirectoryId(transport) !== directory) continue;
      const root = this.options.table.get(pid)?.rootPid;
      if (root !== undefined && root !== rootPid) continue;
      this.rootDirectories.registryFor(rootPid)?.collectProcess(pid);
    }
  }
  private quiesceProcess(pid: number): void | Promise<void> {
    this.preparations.cancel(pid);
    if (this.images.has(pid) && !this.rootDirectories.hasRoot(pid))
      return this.images.quiesceFinal(pid, () => this.terminalLifetimes.get(pid)?.quiesce());
    const pending = this.fences.get(pid);
    if (pending) return pending;
    const controller = this.controllerFor(pid);
    // The supervisor drops settled fence promises before physical stop is scheduled.
    // Retain completion only while this process still owns its controller.
    if (controller && this.quiescedControllers.has(pid)) return;
    const complete = () => {
      this.collectRuntimeProcess(pid);
      if (controller) this.quiescedControllers.add(pid);
    };
    let fence: void | Promise<void>;
    try {
      fence = this.processFence(pid);
    } catch (error) {
      fence = Promise.reject(error);
    }
    if (fence) {
      const pending = Promise.resolve(fence).then(complete);
      this.fences.set(pid, pending);
      return pending;
    }
    complete();
  }
  private revokeController(pid: number): void {
    const controller = this.controllerFor(pid);
    if (this.images.revokeController(pid)) return;
    const captured = this.capturedControllerRevocations.get(pid);
    if (captured) {
      captured();
      return;
    }
    if (!controller || this.revokedControllers.has(pid)) return;
    this.revokedControllers.add(pid);
    if (controller.filesystem) this.options.filesystem.revoke(controller.filesystem);
    controller.revoke?.();
  }
  private processFence(pid: number): void | Promise<void> {
    const pending: Promise<void>[] = [];
    const preparation = this.preparations.settlement(pid);
    if (preparation) pending.push(preparation);
    const terminal = this.terminalLifetimes.get(pid)?.quiesce();
    if (terminal) pending.push(terminal);
    // Lazy/external roots may have no supervisor record to invoke their revocation hook.
    this.revokeController(pid);
    const controller = this.controllerFor(pid);
    const threadFence = this.images.fenceThread(pid, controller, pending);
    if (threadFence) return threadFence;
    const adapter = controller?.quiesce?.();
    if (adapter) pending.push(adapter);
    if (controller?.filesystem && !controller.acknowledged?.())
      pending.push(this.options.filesystem.quiesce(controller.filesystem));
    if (this.images.has(pid)) {
      const filesystem = this.images.filesystemFence(pid);
      if (filesystem) pending.push(filesystem);
    } else {
      const transport = this.transport.get(pid);
      if (transport) {
        const filesystem = this.filesystem(transport);
        // An adapter acknowledgement covers only its own identity, not another transport.
        if (!controller?.filesystem || filesystem.sections !== controller.filesystem.sections) {
          pending.push(this.options.filesystem.quiesce(filesystem));
        }
      }
    }
    const transport = this.transport.get(pid);
    if (transport && this.commands.contains(transport))
      return Promise.all(pending).then(() => this.commands.joinExec(transport));
    if (pending.length) return Promise.all(pending).then(() => {});
  }
  private launchState(context: object): RuntimeLaunch {
    let launch = this.launchStates.get(context);
    if (!launch) {
      launch = { active: false };
      this.launchStates.set(context, launch);
    }
    return launch;
  }
  private controllerFor(pid: number): ProcessController | undefined {
    return this.images.controller(pid) ?? this.controllers.get(pid);
  }
  private capturedControllerStopFor(pid: number): (() => void | Promise<void>) | undefined {
    return this.images.capturedControllerStop(pid) ?? this.capturedControllerStops.get(pid);
  }
  private controllerNativeStopFor(pid: number): NativeStopHandle | undefined {
    return this.images.controllerNativeStop(pid) ?? this.controllerNativeStops.get(pid);
  }
  private controllerNativeReturnFor(pid: number): NativeReturnFollowers | undefined {
    return this.images.controllerNativeReturn(pid) ?? this.controllerNativeReturns.get(pid);
  }
  private takeImageController(pid: number): ImageControllerBindings {
    const controller = this.controllers.get(pid);
    const controllerQuiet = this.quiescedControllers.has(pid);
    this.quiescedControllers.delete(pid);
    this.revokedControllers.delete(pid);
    const revokeController = this.capturedControllerRevocations.get(pid);
    this.capturedControllerRevocations.delete(pid);
    const bindings = {
      controller,
      controllerQuiet,
      revokeController,
      capturedControllerStop: this.capturedControllerStops.get(pid),
      controllerNativeStop: this.controllerNativeStops.get(pid),
      controllerNativeReturn: this.controllerNativeReturns.get(pid),
      fence: this.fences.get(pid),
      controllerStopping: this.controllerStops?.get(pid),
    };
    this.controllerStops?.delete(pid);
    this.launches?.delete(pid);
    this.pendingLaunches?.delete(pid);
    return bindings;
  }
  private forgetImageController(pid: number): void {
    this.controllers.delete(pid);
    this.capturedControllerStops.delete(pid);
    this.controllerNativeStops.delete(pid);
    this.controllerNativeReturns.delete(pid);
    this.fences.delete(pid);
  }
  private controllerRevocation(controller: ProcessController): () => void {
    let revoked = false;
    return () => {
      if (revoked) return;
      revoked = true;
      if (controller.filesystem) this.options.filesystem.revoke(controller.filesystem);
      controller.revoke?.();
    };
  }
  private checkGuestImage(pid: number, generation?: number): void {
    const image = this.options.table.get(pid)?.image;
    if (image?.execution?.kind === "host")
      throw new ProcessError(
        ProcessErrno.NOTSUP,
        "host-only image cannot acquire a guest consumer",
      );
    if (generation !== undefined && image?.generation !== generation)
      throw new ProcessError(ProcessErrno.SRCH, "guest consumer image is no longer current");
  }
  private checkGroupIntents(pid: number, directory: string, buffer: SharedArrayBuffer): void {
    for (const state of directoryProcesses(buffer)) {
      if (state.pid === pid) continue;
      if (this.pendingLaunches?.has(state.pid))
        throw new ProcessError(
          ProcessErrno.NOTSUP,
          "same-directory adapter acquisition is unresolved",
        );
      if (this.rootDirectories.transportFor(state.pid)) continue;
      const intent = this.images.groupIntent(state.pid);
      if (intent === "pending")
        throw new ProcessError(
          ProcessErrno.NOTSUP,
          "same-directory adapter acquisition is unresolved",
        );
      if (intent === "current") continue;
      const image = this.options.table.get(state.pid)?.image;
      if (image?.execution?.kind === "host") continue;
      if (controlLoad(state.confirmed) && !this.acquiredProcesses.has(state.pid)) continue;
      throw new ProcessError(ProcessErrno.NOTSUP, "same-directory group intent is unresolved");
    }
    if (this.preparations.blocksReplacement(pid, directory))
      throw new ProcessError(ProcessErrno.NOTSUP, "same-directory preparation is unresolved");
  }
  private reportReplacementFailure(pid: number, error: unknown): void {
    const image = this.options.table.get(pid)?.image;
    if (image && this.replacementDiagnostics.has(image)) return;
    if (image) this.replacementDiagnostics.add(image);
    this.report(error);
  }
  private async stopImage(pid: number, generation: number, active: () => boolean): Promise<void> {
    await this.images.stopReplacing(pid, generation);
    if (!active()) return;
    const terminal = this.terminalLifetimes.get(pid);
    if (terminal && !(await terminal.handoff(active)) && active())
      throw new ProcessError(
        ProcessErrno.CANCELED,
        "terminal image handoff is permanently revoked",
      );
  }
  private async finalizeProcess(pid: number): Promise<void> {
    const stopped = this.images.pendingStop(pid);
    if (!stopped) return;
    await stopped;
    const returned = this.nativeLaunchReturns.get(pid);
    this.nativeLaunchReturns.delete(pid);
    returned?.();
    this.observationOwners.get(pid)?.close();
    this.terminalLifetimes.get(pid)?.stopped();
    this.collectRuntimeProcess(pid);
    this.revokeRuntimeProcess(pid);
    this.images.forgetStop(pid);
    this.releaseAcquiredProcess(pid);
  }
  private retireChildController(
    pid: number,
    child?: { readonly controller?: ProcessController },
  ): void {
    if (this.rootDirectories.hasRoot(pid) || (!child && this.suspended)) return;
    const controller = child?.controller ?? this.controllers.get(pid);
    if (!child) {
      this.controllers.delete(pid);
      this.capturedControllerRevocations.delete(pid);
    }
    this.quiescedControllers.delete(pid);
    this.revokedControllers.delete(pid);
    if (!child) this.fences.delete(pid);
    this.releaseAcquiredProcess(pid);
    try {
      controller?.retired?.();
    } catch (error) {
      this.report(error);
    }
  }
  private stopController(pid: number): Promise<void> | undefined {
    if (this.suspended || this.rootDirectories.reserved(pid)) return;
    const pending = this.controllerStops?.get(pid);
    if (pending) return pending.pending;
    const controller = this.controllerFor(pid);
    if (!controller) return;
    const nativeStop = this.controllerNativeStopFor(pid);
    const capturedStop = nativeStop?.terminate ?? this.capturedControllerStopFor(pid);
    const terminal = capturedStop ? this.terminalLifetimes.get(pid) : undefined;
    const group = nativeStop?.membership();
    const stopping = Promise.resolve(this.quiesceProcess(pid))
      .then(() => capturedStop?.())
      .then(() => {
        terminal?.stopped();
        if (group) this.settleRootGroup(pid, group);
        this.controllerStops?.delete(pid);
        this.retireChildController(pid);
      });
    (this.controllerStops ??= new Map()).set(pid, { pending: stopping, controllerStop: true });
    return stopping;
  }
  private async retireProcess(pid: number, rejectedTransferFenced = false): Promise<void> {
    await (this.images.launchPending(pid) ?? this.pendingLaunches?.get(pid))?.acquired;
    this.observationOwners.get(pid)?.close();
    // A rejected transfer never entered a guest adapter. Its own fence is already
    // complete, and shutdown waits for that rejection before it opens the global stop gate.
    if (this.suspended && !rejectedTransferFenced) {
      await this.retirementGate.promise;
      return;
    }
    const owner = this.observationOwners.get(pid);
    const stopping = this.images.stopFor(pid);
    if (stopping) await stopping;
    else {
      await this.stopController(pid);
      await this.finalizeProcess(pid);
    }
    await owner?.join();
  }
  private states() {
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
  async kill(pid: number, signal: number): Promise<void> {
    const sig = checkedKillSignal(signal);
    if (sig === 0) {
      if (this.suspended || this.hasProcess(pid)) return;
      throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
    }
    const found = this.publishProcessSignal(pid, sig);
    const supervisor = await this.ready();
    if (this.suspended) return;
    if (supervisor.get(pid)) supervisor.observeSignal(pid, sig);
    else if (!found) supervisor.kill(pid, sig);
  }
  private publishProcessSignal(pid: number, signal: number, captured?: ProcessRecord): boolean {
    const target =
      captured ??
      this.states().find((state) => state.pid === pid)?.signals ??
      this.options.table.get(pid) ??
      this.rootDirectories.reserved(pid);
    if (!target) return false;
    requestSignal(target, signal);
    if (readOutcome(target.outcome)?.kind === "signaled") this.revokeRuntimeProcess(pid);
    this.wake();
    if (captured && this.supervisor?.get(pid) === captured)
      this.supervisor.observeSignal(pid, signal);
    return true;
  }
  /**
   * A physical stop's SIGKILL is a courtesy to a polling guest: if publishing it throws, the
   * stop reports that and goes on, so the worker is still fenced and terminated.
   */
  private signalStop(pid: number): void {
    try {
      this.publishStopSignal(pid);
    } catch (error) {
      this.report(error);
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
  async killJob(
    job: number,
    signal: number,
    reserved: readonly { pid: number; signals: SignalTransport }[] = [],
  ): Promise<void> {
    const sig = checkedKillSignal(signal);
    if (sig === 0) {
      if (this.suspended || this.hasJob(job, reserved)) return;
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
        if (readOutcome(state.signals.outcome)?.kind === "signaled")
          this.revokeRuntimeProcess(state.pid);
      } catch (error) {
        if (!isCollectedProcess(error)) throw error;
      }
    }
    this.wake();
    const supervisor = await this.ready();
    if (this.suspended) return;
    for (const pid of published) if (supervisor.get(pid)) supervisor.observeSignal(pid, sig);
  }
  private wake(): void {
    for (const root of this.rootDirectories.transports()) wakeWorkerProcess(root);
    for (const controller of this.controllers.values()) controller.wake?.();
    this.images.wake();
  }
  async rootExit(pid: number, code: number): Promise<void> {
    this.revokeRuntimeProcess(pid);
    if (!this.activation) {
      const root = this.rootDirectories.reserved(pid);
      if (root) claimOutcome(root.outcome, { kind: "exited", code });
      await this.quiesceProcess(pid);
      this.rootDirectories.confirm(pid);
      if (root) this.rootDirectories.complete(pid);
      this.observationOwners.get(pid)?.close();
      this.retireRoots();
      return;
    }
    let supervisor: ProcessSupervisor | undefined;
    try {
      supervisor = await this.activation;
    } catch (error) {
      this.report(error);
      supervisor = this.supervisor;
    }
    if (supervisor?.get(pid)) {
      supervisor.exit(pid, code);
      await supervisor.waitForExit(0, pid);
    } else await this.quiesceProcess(pid);
    this.rootDirectories.confirm(pid);
    if (this.rootDirectories.reserved(pid)) this.rootDirectories.complete(pid);
    this.observationOwners.get(pid)?.close();
    this.retireRoots();
  }
  private watch(): void {
    if (this.timer !== null || this.suspended) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        this.transport.pump();
      } catch (error) {
        this.report(error);
      }
      if (this.images.size) this.watch();
    }, 4);
  }
  suspend(): void {
    if (this.suspended) return;
    this.suspended = true;
    this.preparations.cancel();
    this.workers.dispose();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    // Publish every outcome before running user revocation callbacks.
    for (const state of this.states()) requestSignalIfPresent(state.signals, 9);
    for (const root of this.rootDirectories.reservations()) requestSignalIfPresent(root, 9);
    for (const record of this.options.table.values()) requestSignalIfPresent(record, 9);
    for (const state of this.states()) {
      this.revokeRuntimeProcess(state.pid);
      const transport = this.transport.get(state.pid);
      if (transport) this.options.filesystem.revoke(this.filesystem(transport));
    }
    for (const pid of this.controllers.keys()) {
      try {
        this.revokeController(pid);
      } catch (error) {
        this.report(error);
      }
    }
    // Retain every fence before transport disposal drops reservations and supervisor disposal
    // removes table records. Neither logical death nor terminate() proves admission quiescence.
    const pids = new Set(
      Array.from(this.options.table.values(), (record) => record.pid).concat(
        Array.from(this.controllers.keys()),
        this.states().map((state) => state.pid),
      ),
    );
    for (const pid of pids)
      try {
        const pending = this.quiesceProcess(pid);
        if (pending) void pending.catch((error) => this.report(error));
      } catch (error) {
        this.fences.set(pid, Promise.reject(error));
      }
    this.transport.dispose();
    this.supervisor?.dispose();
  }
  async quiesce(): Promise<void> {
    await this.transport.settled();
    await Promise.all(this.admission.rejections());
    for (const fence of this.commands.cleanupFences()) {
      await fence.pending;
      const failure = fence.failure();
      if (failure) throw failure;
    }
    const pids = new Set(
      Array.from(this.options.table.values(), (record) => record.pid).concat(
        Array.from(this.controllers.keys()),
        Array.from(this.images.pids()),
      ),
    );
    for (const pid of pids) this.quiesceProcess(pid);
    await Promise.all(Array.from(this.fences.values()).concat(this.images.fences()));
  }
  private stopDisposalController(
    pid: number,
    controller: ProcessController,
    failed: Set<ProcessController>,
  ): Promise<void> {
    this.observationOwners.get(pid)?.close();
    const stopping = this.controllerStops?.get(pid);
    // A controller's auxiliary cleanup cannot certify a separately owned launch handle
    // or generic Worker, especially when that consumer's stop has failed.
    const nativeStop = this.controllerNativeStopFor(pid);
    const capturedStop = nativeStop?.terminate ?? this.capturedControllerStopFor(pid);
    const ownsConsumer = capturedStop && !this.launches?.has(pid) && !this.images.has(pid);
    const terminal = ownsConsumer ? this.terminalLifetimes.get(pid) : undefined;
    const pending = stopping?.controllerStop
      ? stopping.pending
      : Promise.resolve().then(() => capturedStop?.());
    const group = ownsConsumer ? nativeStop?.membership() : undefined;
    return pending
      .then(() => {
        terminal?.stopped();
        if (group) this.settleRootGroup(pid, group);
        if (ownsConsumer) {
          this.rootStopped(pid);
        }
      })
      .catch((error) => {
        group?.failed();
        if (ownsConsumer) this.rootDirectories.allocationFailed(pid, error);
        failed.add(controller);
        throw error;
      });
  }
  private retireDisposedControllers(
    failed: ReadonlySet<ProcessController>,
    errors: unknown[],
  ): void {
    const retainedRoots = new Set(this.images.rootPids());
    for (const [pid, controller] of this.controllers) {
      if (
        failed.has(controller) ||
        retainedRoots.has(pid) ||
        this.images.has(pid) ||
        this.launches?.has(pid) ||
        this.controllerStops?.has(pid)
      )
        continue;
      try {
        controller.retired?.();
      } catch (error) {
        errors.push(error);
      }
    }
  }
  dispose(): Promise<void> {
    if (this.disposing) return this.disposing;
    let resolve!: () => void, reject!: (error: unknown) => void;
    const disposal = (this.disposing = new Promise<void>((accept, fail) => {
      resolve = accept;
      reject = fail;
    }));
    // Revocation callbacks may synchronously dispose their owner again.
    try {
      this.suspend();
    } catch (error) {
      reject(error);
      return disposal;
    }
    void (async () => {
      if (this.activation) {
        try {
          await this.activation;
        } catch (error) {
          this.report(error);
        }
        this.supervisor?.dispose();
      }
      await Promise.allSettled(this.startupDiagnostics);
      await Promise.all(this.preparations.settlements());
      await this.quiesce();
      // A controller stop may release a physical handle, but cannot consume authority
      // before a pending launcher acquires it. Then settle both stops before retirement.
      await Promise.all(
        Array.from(this.pendingLaunches?.values() ?? [], (launch) => launch.acquired).concat(
          this.images.launches().map((launch) => launch.pending?.acquired ?? Promise.resolve()),
        ),
      );
      const physicalHandles = this.supervisor?.retireFencedProcesses();
      // Suspension freezes every owned pipe cursor; the filesystem fence above is still
      // mandatory. Attempt and settle every physical stop even if another consumer fails.
      const failedControllers = new Set<ProcessController>();
      const stops = this.images.stopAll().concat(
        Array.from(this.controllers, ([pid, controller]) =>
          this.stopDisposalController(pid, controller, failedControllers),
        ),
        Array.from(this.retainedRootStops, ([pid, controller]) =>
          this.stopDisposalController(pid, controller, failedControllers),
        ),
        Array.from(this.controllerStops?.values() ?? [], (stopping) => stopping.pending),
        Array.from(this.pendingLaunches?.values() ?? [], (launch) => launch.settled).concat(
          this.images.launches().map((launch) => launch.pending?.settled ?? Promise.resolve()),
        ),
      );
      if (physicalHandles) stops.push(physicalHandles);
      const errors: unknown[] = [];
      for (const result of await Promise.allSettled(stops))
        if (result.status === "rejected") errors.push(result.reason);
      try {
        this.pipes.dispose();
      } catch (error) {
        errors.push(error);
      }
      for (const pid of Array.from(this.images.stops())) {
        try {
          await this.finalizeProcess(pid);
        } catch (error) {
          if (!errors.includes(error)) errors.push(error);
        }
      }
      for (const owner of Array.from(this.observationOwners.values())) {
        const failures = await owner.stopAll();
        for (const failure of failures) if (!errors.includes(failure)) errors.push(failure);
      }
      this.retireDisposedControllers(failedControllers, errors);
      const unsettled = this.groups?.unsettled() ?? 0;
      if (unsettled)
        errors.push(new Error(`${unsettled} memory group members have no proven physical stop`));
      if (errors.length) {
        const failure = new AggregateError(errors, "Process broker cleanup failed");
        this.retirementGate.reject(failure);
        throw failure;
      }
      this.retirementGate.resolve();
      this.clearDisposedState();
      if (errors.length) throw new AggregateError(errors, "Process broker cleanup failed");
    })().then(resolve, reject);
    return disposal;
  }
  private clearDisposedState(): void {
    this.rootDirectories.clear();
    this.preparations.clearRoots();
    this.commandLaunch.clear();
    this.commands.clear();
    this.terminalOutputs.clear();
    this.controllers.clear();
    this.capturedControllerRevocations.clear();
    this.retainedRootStops.clear();
    this.controllerNativeStops.clear();
    this.capturedControllerStops.clear();
    this.controllerNativeReturns.clear();
    this.quiescedControllers.clear();
    this.revokedControllers.clear();
    this.controllerStops?.clear();
    this.launches?.clear();
    this.pendingLaunches?.clear();
    this.fences.clear();
    this.acquiredProcesses.clear();
    this.settledGroupAcquisitions.clear();
    this.groupAdmission.close();
    for (const owner of this.observationOwners.values()) owner.close();
    this.terminalLifetimes.clear();
    this.stopTrackingConsumers();
  }
  private report(error: unknown): void {
    try {
      if (this.options.onError) this.options.onError(error);
      else console.error("runtime: process controller failed", error);
    } catch {
      /* Diagnostics must not interrupt consumer fencing or cleanup. */
    }
  }
}

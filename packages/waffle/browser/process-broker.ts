import type { WorkerSource } from "./worker/source.js"

import { SharedMemoryHost } from "./process-broker/threads/shared-memory.js"
import { StartupDiagnostics } from "./process-broker/startup-diagnostics.js"
import {
  buildProcessFence,
  captureBrokerConsumerStop,
  clearDisposedBrokerState,
  collectDisposalStopTasks,
  collectPendingFences,
  completeBrokerRootExit,
  disposeBrokerProcesses,
  finalizeStoppedBrokerProcess,
  findRuntimeProcessLifetime,
  processLifetimeKey,
  quiesceUnstartedTransport,
  revokeRootProcess,
  runSuspendFences,
} from "./process-broker/broker-helpers.js"
import {
  admittedNetworkPath,
  DescriptorTransport,
  filesystemIdentity,
} from "./process-broker/descriptor-transport.js"
import type { SharedLinkPlan } from "../link/image.js"
import {
  type ProcessObservationSource,
  type ProcessObservationTransfer,
} from "../proc/observation.js"
import { SpawnFinalizerState, type SpawnFinalizer } from "../proc/supervisor/spawn-finalizer.js"
import type { GraphicsGrant } from "./display/protocol.js"
import { type SharedControlGrant } from "../memory/control.js"
import { bytes } from "../memory/reservations.js"
import { type MemoryDeclaration } from "../memory/declarations.js"
import {
  createBrowserExecAccessBroker,
  SenderAdmission,
} from "./process-broker/sender-admission.js"
import { TerminalOutputs } from "./process-broker/terminal-outputs.js"
import { CommandLaunch } from "./process-broker/command-launch.js"
import { requestSignalIfPresent, SignalDispatch } from "./process-broker/signal-dispatch.js"
import { CommandScopes } from "./process-broker/command-scopes.js"
import { ExecStaging } from "./process-broker/exec-staging.js"
import { ForkPrecommitCache } from "./process-broker/fork-precommit.js"
import { ProcessImages } from "./process-broker/process-images.js"
import { RootDirectories } from "./process-broker/root-directories.js"
import { GroupMembership } from "./process-broker/group-membership.js"
import { ReadyWorkerPool } from "./process-broker/worker-pool.js"
import { yieldTask } from "./yield-task.js"
import { type ProcessStartState } from "./process-start.js"
import { snapshotHostIdentity, type RuntimeHostIdentity } from "./process-context.js"
import { type MemoryGroupHandle, type MemoryGroupSnapshot } from "../group/state.js"
import { type ExecAccessBroker } from "../proc/exec-access.js"
import type { VfsIdentity as FilesystemIdentity } from "../vfs/runtime-bridge.js"

import type { ProcessSupervisor, RootProcessOptions } from "../proc/supervisor.js"
import {
  type CommandPrograms,
  ProcessExitKind,
  type ProcessContext,
  type ProcessHandle,
  ProcessErrno,
  ProcessError,
  ObservationSourceKind,
} from "../proc/types.js"
import { type SignalTransport } from "../proc/signals.js"
import { claimOutcome } from "../proc/outcome.js"
import { attemptEach, throwFailures, WorkerProcessBroker } from "../proc/worker-broker.js"
import {
  wakeWorkerProcess,
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client.js"
import { type WorkerPipeHost, WorkerPipeBroker } from "../proc/worker-pipes.js"
import type { RuntimeWorkerRequest } from "./worker.js"
import type { RuntimeNetworkPathScope } from "./net/runtime.js"
import type { FileHandle } from "../core/filesystem.js"
import type { OperationDiagnostics } from "./operations/types.js"
import type { ProcessOwnerChannel } from "./process-broker/process-owner.js"
import { OwnerRoots, type HostSpawn } from "./process-broker/owner-roots.js"
import {
  lazyThreadParkReceiptHooks,
  lazyThreadParkStagingHooks,
  reportBrokerError,
  subscribeVfsRuntimeHooks,
} from "./process-broker/threads/park.js"

import { NativeObservationOwner, type NativeStopHandle } from "./process-broker/native-consumers.js"
import { ProcessControllers } from "./process-broker/process-controllers.js"
import { AdapterLaunches } from "./process-broker/adapter-launches.js"
import { kernelEndpointServer } from "./process-broker/mapped-directories.js"
import { ServedAttachments } from "./process-broker/served-attachments.js"
import type {
  BrowserProcessBrokerOptions,
  MemoryGroupLaunch,
  ProcessController,
  RootMemoryGroupMember,
  RuntimeRootOptions,
  WorkerLaunchOptions,
  WorkerMemoryObservation,
} from "./process-broker/contracts.js"
export type {
  BrowserProcessBrokerOptions,
  MemoryGroupLaunch,
  ProcessController,
  ProcessFilesystem,
  RootMemoryGroupMember,
  RuntimeRootOptions,
  WorkerLaunchOptions,
  WorkerMemoryObservation,
} from "./process-broker/contracts.js"
import { ProcOperation } from "../proc/owner/proc-operation.js"

/** Schedules the transport pump while images are live. The broker calls both without a receiver. */
export interface BrokerPumpClock {
  readonly set: (pump: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  readonly clear: (timer: ReturnType<typeof setTimeout>) => void
}

type CollectRuntimeProcess = (pid: number, directory?: string) => void

/** What a test may replace in one broker. Each is resolved once, at construction. */
interface BrokerStrategies {
  readonly pumpClock?: BrokerPumpClock
  readonly retirementClock?: BrokerPumpClock
  /** Wraps the broker's process collection, so a test can fail or observe it. */
  readonly collectProcess?: (collect: CollectRuntimeProcess) => CollectRuntimeProcess
  /** Proves the process-owner Worker's exit through these locks instead of the host's own. */
  readonly ownerLocks?: LockManager
}

const hostPumpClock: BrokerPumpClock = { set: setTimeout, clear: clearTimeout }

/** The strategies `createBrokerWith` hands one construction. Module-private, so no export reaches it. */
const constructionStrategies = new WeakMap<BrowserProcessBrokerOptions, BrokerStrategies>()

/**
 * Removes the handoff before the constructor builds anything, so a broker built while a strategy
 * runs, even from the same options, gets the host's behaviour.
 */
function takeStrategies(options: BrowserProcessBrokerOptions): BrokerStrategies | undefined {
  const strategies = constructionStrategies.get(options)
  constructionStrategies.delete(options)
  return strategies
}

/**
 * Builds a broker with test strategies in place of the host's pump clock, process collection or
 * process-owner exit proof. The package does not export it: `adapter/host` re-exports only the
 * class, whose constructor takes the options alone and always uses the host's behaviour.
 */
export function createBrokerWith(
  options: BrowserProcessBrokerOptions,
  strategies: BrokerStrategies,
): BrowserProcessBroker {
  constructionStrategies.set(options, strategies)
  try {
    return new BrowserProcessBroker(options)
  } finally {
    // A backstop: the constructor takes the entry first, unless something throws before it runs.
    constructionStrategies.delete(options)
  }
}

export class BrowserProcessBroker {
  private readonly hostIdentity: RuntimeHostIdentity | null
  private suspended = false
  private readonly retirementGate = Promise.withResolvers<void>()
  private disposing?: Promise<void>
  private activation?: Promise<ProcessSupervisor>
  private supervisor?: ProcessSupervisor
  private readonly pipes: WorkerPipeBroker
  private readonly workers = new ReadyWorkerPool()
  private readonly rootDirectories: RootDirectories
  private readonly signals: SignalDispatch
  private readonly commands = new CommandScopes()
  private readonly commandLaunch: CommandLaunch
  private readonly controllers: ProcessControllers
  private readonly launches: AdapterLaunches
  private readonly terminalOutputs: TerminalOutputs
  /** The page's pipes and the cursor cells guests posted, as the fs kernel maps them. */
  private readonly served: ServedAttachments
  private readonly images: ProcessImages
  private readonly sharedGuests: SharedMemoryHost
  private readonly fences = new Map<number, Promise<void>>()
  /** Fences the supervisor took for a retirement, which reports their failure itself. */
  private readonly retirementFences = new WeakSet<Promise<void>>()
  private readonly diagnostics: StartupDiagnostics
  private readonly admission: SenderAdmission
  private readonly descriptors: DescriptorTransport
  private readonly acquiredProcesses = new Map<number, string>()
  private readonly observationOwners = new Map<number, NativeObservationOwner>()
  private readonly noWorkerFinalizers = new Set<SpawnFinalizer>()
  private readonly nativeLaunchReturns = new Map<number, () => void>()
  private readonly membership: GroupMembership
  private readonly stopTracking: () => void
  private readonly accesses: ExecAccessBroker
  private readonly forkPrecommit = new ForkPrecommitCache()
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly pumpClock: BrokerPumpClock
  private readonly collectRuntimeProcess: CollectRuntimeProcess
  private readonly transport: WorkerProcessBroker
  private readonly owners: OwnerRoots
  constructor(private readonly options: BrowserProcessBrokerOptions) {
    const strategies = takeStrategies(options)
    this.pumpClock = strategies?.pumpClock ?? hostPumpClock
    this.sharedGuests = new SharedMemoryHost(
      options.reservations,
      (error) => this.report(error),
      strategies?.retirementClock ?? hostPumpClock,
    )
    // The host's collection is the method itself, called with the broker as its receiver.
    this.collectRuntimeProcess =
      strategies?.collectProcess?.((pid, directory) => this.collectFromRoots(pid, directory)) ??
      this.collectFromRoots
    this.accesses = createBrowserExecAccessBroker({
      registry: options.registry,
      table: options.table,
      commands: this.commands,
      suspended: () => this.suspended,
      childState: (pid, generation) => this.images.childExecAccessState(pid, generation),
    })
    this.commandLaunch = new CommandLaunch(options, {
      suspended: () => this.suspended,
      faulted: () => this.owners.fault() !== undefined,
      transportFor: (pid) => this.transport.get(pid),
      controllerFor: (pid) => this.controllers.get(pid),
      signal: (pid, signal, target) => this.signals.publishProcessSignal(pid, signal, target),
    })
    this.terminalOutputs = new TerminalOutputs(
      options,
      () => this.suspended,
      (error) => this.report(error),
    )
    this.pipes = new WorkerPipeBroker({
      allocateShared: (length) =>
        options.reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
      // Shell pipelines relay one write per reader request; a clamped timer would pace
      // each of those writes at 4 ms.
      relayYield: yieldTask,
      forward: {
        register: (rootPid, pipe) => this.owners.pipeRegistered(rootPid, pipe),
        retire: (rootPid, id) => this.owners.pipeRetired(rootPid, id),
      },
      onReleaseTtyTransfer: (transferId) => this.owners.releaseTtyTransfer(transferId),
    })
    this.served = new ServedAttachments(this.pipes, {
      rootOf: (context) => this.images.rootPidForContextKey(context),
      noticesArrived: (rootPid) => this.owners.host.joins.noticesArrived(rootPid),
    })
    void this.retirementGate.promise.catch(() => {})
    this.hostIdentity = snapshotHostIdentity(options.hostIdentity)
    this.descriptors = new DescriptorTransport(options, this.pipes, this.terminalOutputs)
    this.owners = new OwnerRoots({
      options,
      ...(strategies?.ownerLocks ? { ownerLocks: strategies.ownerLocks } : {}),
      suspended: () => this.suspended,
      registered: (pid) => this.transport.hasBinding(pid),
      sourceEgress: (sourceImage) => this.images.egress.ofImage(sourceImage),
      holdEgress: (pid, record) => this.images.egress.hold(pid, record),
      releaseEgress: (imageKey) => this.images.egress.releaseImage(imageKey),
      executableName: (parentPid, executable) => this.images.executableName(parentPid, executable),
      attachPipe: (handle, rootPid) => this.served.attachPipe(handle, rootPid),
      postCursor: (rootPid, cursorId, cell) => this.served.cursors.post(rootPid, cursorId, cell),
      withdrawCursor: (cursorId) => this.served.cursors.withdrawn(cursorId),
      attachmentsNoticed: (rootPid) => this.served.noticed(rootPid),
      bindPipe: (reservation, fdflags) => this.pipes.bind(reservation, fdflags),
      releasePipe: (reservation) => this.pipes.release(reservation),
      settlePorts: (key) => this.images.settleOwnerPorts(key),
      launchThread: (payload) => this.images.launchThread(payload),
      forkPrecommit: this.forkPrecommit,
      pipeRegistry: (rootPid) => this.rootDirectories.registryFor(rootPid),
      rollbackSpawn: (pid, staged) => this.images.rollbackSpawn(pid, staged),
      ...lazyThreadParkReceiptHooks(() => this.images.threadParks),
      handedOut: (transport) => this.images.handedOut(transport),
      allocateLifetime: (directory, pid) => this.images.allocateLifetime(directory, pid),
      releaseLifetime: (lifetime) => this.images.releaseLifetime(lifetime),
      discard: (token) => this.descriptors.discard().discard(token),
      collectProcess: (pid, directory) => this.collectRuntimeProcess(pid, directory),
      admitPresetOutcome: (handle, outcome, stamp, untrack, open) =>
        this.transport
          .admitPresetOutcome(handle, outcome, stamp, untrack, open)
          .finally(() => this.retireAndWatch()),
      retryGroupSeals: () => this.membership.retrySeals(),
      unendedGroups: () => this.membership.unendedGroups(),
      admit: (transport, request, receipt) =>
        this.transport
          .admitSpawned(transport, request, receipt)
          .finally(() => this.retireAndWatch()),
      signalNotice: (directoryId, pids, fatalPids, signal) =>
        this.signals.handleOwnerNotice(directoryId, pids, fatalPids, signal),
      transportFor: (pid) => this.transport.get(pid),
      execSuccessorFor: (pid) => this.transport.execSuccessor(pid),
      kernelMapsDirectory: (transport) => this.images.kernelMapsDirectory(transport),
      revokeFatal: (pid, directoryId) => this.signals.revokeAndWake(pid, directoryId),
      socketLanes: () => this.images.socketLanes,
      report: (error) => this.report(error),
      dispose: () => this.dispose(),
    })
    const staging = new ExecStaging(
      options.filesystem,
      this.pipes,
      this.descriptors,
      this.owners.execTtyHooks(() => this.images),
      lazyThreadParkStagingHooks(() => this.images.threadParks),
    )
    this.transport = new WorkerProcessBroker({
      supervisor: () => this.ready(),
      onTransportChanged: (pid) => this.images.transportChanged(pid),
      codec: (transport) => this.descriptors.forProcess(transport),
      discard: (token) => this.descriptors.discard().discard(token),
      pumpPipes: () => this.pipes.pump(),
      onError: (error) => this.report(error),
      onAdmission: options.onProcessAdmission,
      nativeReturn: (transport, deferred) => this.processNativeReturn(transport, deferred),
      clearDeferredObservation: (pid) => this.observationOwners.get(pid)?.setDeferred(false),
      abandonObservation: (pid) => this.observationOwners.get(pid)?.abandon(),
      trackNoWorkerFinalizer: (finalizer) => {
        this.noWorkerFinalizers.add(finalizer)
        return () => {
          if (!this.suspended && finalizer.state !== SpawnFinalizerState.FAILED)
            this.noWorkerFinalizers.delete(finalizer)
        }
      },
      onAdmitted: (transport) => this.acquireProcess(transport),
      quiesce: (_pid, transport) => this.quiesceUnstarted(transport),
      beforeAdmit: (transport) => this.commands.checkAdmission(transport),
      transferCleanup: (transport, cleanup) => this.commands.trackTransfer(transport, cleanup),
      retireRejected: (transport) => this.retireRejectedCommand(transport),
      canExec: (transport) => this.images.canExec(transport),
      reserveExec: (...exec) => staging.reserve(...exec),
      publishExec: (transport) => staging.publish(transport),
      discardExec: (transport) => staging.discard(transport),
      confirmProcess: (handle, retire) => this.owners.confirmProcess(handle, retire),
      onAutoReaped: () => this.retireAndWatch(),
    })
    this.rootDirectories = new RootDirectories(
      options,
      {
        transport: this.transport,
        commands: this.commands,
        commandLaunch: this.commandLaunch,
        terminalOutputs: this.terminalOutputs,
      },
      {
        suspended: () => this.suspended,
        supervisor: () => this.supervisor,
        controllerFor: (pid) => this.controllers.get(pid),
        registerController: (pid, controller) => this.registerController(pid, controller),
        reserveRoot: (root, controller) => this.reserveRoot(root, controller),
        acquireObservation: (observation) => this.acquireObservation(observation),
        retainObservation: (pid) => this.observationOwners.get(pid)?.acquire(),
        retireReadyRoots: () => this.retireRoots(),
        acquireProcess: (transport) => this.acquireProcess(transport),
        acquireController: (pid) => this.acquireController(pid),
        revokeController: (pid) => this.controllers.revoke(pid),
        revokeRuntimeProcess: (pid) => this.revokeRuntimeProcess(pid),
        descriptorCodec: (transport) => this.descriptors.forProcess(transport),
        report: (error) => this.report(error),
      },
    )
    this.signals = new SignalDispatch(options, this.rootDirectories, this.owners, {
      suspended: () => this.suspended,
      ready: () => this.ready(),
      supervisor: () => this.supervisor,
      holdJobObservation: (job) => this.transport.holdJobObservation(job),
      revoke: (pid, directoryId) => this.revokeRuntimeProcess(pid, directoryId),
      wake: () => this.wake(),
      pumpAndWatch: () => this.retireAndWatch(),
      report: (error) => this.report(error),
    })
    this.admission = new SenderAdmission(this.transport, this.commands, options, {
      suspended: () => this.suspended,
      keepsDirectory: (directory) =>
        Array.from(this.rootDirectories.transports()).some(
          (root) => workerProcessDirectoryId(root) === directory,
        ),
      accessFor: () => this.accesses,
      revoke: (pid, directory) => this.revokeRuntimeProcess(pid, directory),
      discardCodec: () => this.descriptors.discard(),
      quiesceUnstarted: (transport) => this.quiesceUnstarted(transport),
      retireRejectedCommand: (transport) => this.retireRejectedCommand(transport),
      report: (error) => this.report(error),
    })
    this.membership = new GroupMembership(options, this.rootDirectories, {
      suspended: () => this.suspended,
      ownerProvenClosed: () => this.owners.provenClosed,
      controllerNativeStopFor: (pid) => this.controllers.nativeStop(pid),
      rootStopped: (pid) => this.rootStopped(pid),
      pendingLaunches: () => this.launches.pendingLaunches.values(),
      hasPendingLaunch: (pid) => this.launches.pendingLaunches.has(pid),
      groupAcquisition: (pid, key) => this.images.groupAcquisition(pid, key),
      groupIntent: (pid) => this.images.groupIntent(pid),
      acquiredProcess: (pid) => this.acquiredProcesses.get(pid),
      report: (error) => this.report(error),
    })
    this.images = new ProcessImages(
      options,
      {
        transport: this.transport,
        sharedGuests: this.sharedGuests,
        workers: this.workers,
        pipes: this.pipes,
        rootDirectories: this.rootDirectories,
        terminalOutputs: this.terminalOutputs,
        admission: this.admission,
        commands: this.commands,
        signals: this.signals,
        hostIdentity: this.hostIdentity,
      },
      {
        suspended: () => this.suspended,
        processOwnerImage: (t, fs, extra) => this.owners.image(t, fs, extra),
        threadReady: (key) => this.owners.threadReady(key),
        threadFailed: (ticket) => this.owners.threadFailed(ticket),
        retireProcessOwnerImage: (key) => {
          this.forkPrecommit.retirePending(key)
          return this.owners.host.retireImage(key)
        },
        processOwnerImageStopSettled: (key) => this.owners.host.imageStopSettled(key),
        processOwnerImageStopped: (key, unmapped) => this.owners.host.imageStopped(key, unmapped),
        processOwnerGroupMemberStopped: (key) => this.owners.host.notifyImageStopped(key),
        processOwnerImageDrain: (key, fenced) => this.owners.host.imageDrain(key, fenced),
        launchState: (context) => this.launches.state(context),
        nativeReturn: (pid) => this.nativeLaunchReturns.get(pid),
        takeController: (pid) => this.controllers.takeForImage(pid),
        forgetController: (pid) => this.controllers.forgetForImage(pid),
        neverConstructed: (error, pid) => this.launches.markNeverConstructed(error, pid),
        admitGroupMember: (pid, transport, join, ticket) =>
          this.membership.admitMember(pid, transport, join, ticket),
        acknowledgeReplacement: (pid, generation) =>
          this.supervisor?.acknowledgeReplacement(pid, generation),
        checkGroupIntents: (pid, directory, buffer) =>
          this.membership.checkReplacement(pid, directory, buffer),
        collect: (pid) => this.collectRuntimeProcess(pid),
        closeObservation: (pid) => this.observationOwners.get(pid)?.close(),
        failObservation: (pid, error) => this.observationOwners.get(pid)?.fail(error),
        finalizeProcess: (pid) => this.finalizeProcess(pid),
        retireController: (pid, controller) => this.controllers.retireChild(pid, { controller }),
        quiesceProcess: (pid) => this.quiesceProcess(pid),
        signalStop: (pid) => this.signals.signalStop(pid),
        watch: () => this.watch(),
        report: (error) => this.report(error),
        runtimeMessage: (message, pid) => this.runtimeMessage(message, pid),
        rejectRuntimeMessage: (message, pid) => this.rejectRuntimeMessage(message, pid),
        revokeExecAccess: (pid, directory, generation) =>
          this.accesses.revoke(pid, directory, generation),
      },
    )
    // Before any process lane attaches: every pipe end a process installs hands its ring over.
    options.filesystem
      .serveKernelEndpoints(
        kernelEndpointServer(
          this.served,
          this.images.kernelPipes,
          this.pipes,
          (context) => this.images.rootPidForContextKey(context),
          (endpointId, installer) => this.owners.host.releaseTtyHold(installer, endpointId),
          (error) => this.report(error),
        ),
      )
      .catch((error: unknown) => this.report(error))
    this.controllers = new ProcessControllers(
      options,
      {
        images: this.images,
        rootDirectories: this.rootDirectories,
        membership: this.membership,
        fences: this.fences,
      },
      {
        suspended: () => this.suspended,
        quiesce: (pid) => this.quiesceProcess(pid),
        releaseAcquired: (pid) => this.releaseAcquiredProcess(pid),
        observed: (pid) => this.observationOwners.has(pid),
        closeObservation: (pid) => this.observationOwners.get(pid)?.close(),
        nativeLaunchReturned: (pid) => this.nativeLaunchReturns.has(pid),
        captureConsumerStop: (pid, stop, onReturned) =>
          this.captureConsumerStop(pid, stop, onReturned),
        launching: (pid) => this.launches.isActive(pid),
        rootStopped: (pid) => this.rootStopped(pid),
        forgetLaunch: (pid) => this.launches.forget(pid),
        report: (error) => this.report(error),
      },
    )
    this.launches = new AdapterLaunches(
      options,
      {
        transport: this.transport,
        commands: this.commands,
        commandLaunch: this.commandLaunch,
        admission: this.admission,
        images: this.images,
        membership: this.membership,
        controllers: this.controllers,
      },
      {
        suspended: () => this.suspended,
        acquireObservation: (transfer, execution) => this.acquireObservation(transfer, execution),
        observationOwner: (pid) => this.observationOwners.get(pid),
        nativeLaunchReturn: (pid) => this.nativeLaunchReturns.get(pid),
        setNativeLaunchReturn: (pid, returned) => this.nativeLaunchReturns.set(pid, returned),
        releaseAcquired: (pid) => this.releaseAcquiredProcess(pid),
        report: (error) => this.report(error),
      },
    )
    this.diagnostics = new StartupDiagnostics(options.table, this.admission, {
      controllerFor: (pid) => this.controllers.get(pid),
      report: (error) => this.report(error),
    })
    this.stopTracking = subscribeVfsRuntimeHooks(
      options.filesystem,
      (contextKey) => this.images.rootTransportForContextKey(contextKey),
      () => this.rootDirectories.transports(),
      () => this.owners.host.notifyVfsOwnerLost(),
      options.table.onRemove((record) => {
        this.releaseAcquiredProcess(record.pid)
        this.membership.pendingAcquisition(record.observation)
        this.membership.settleStopping()
      }),
    )
  }
  ready(): Promise<ProcessSupervisor> {
    // Signal delivery can request a supervisor after suspension. It must not attach
    // roots whose fences suspension already owns. An activation in flight still retires them.
    const attachRoots = !this.suspended
    return (this.activation ??= (this.options.activate?.() ?? import("../proc/index.js")).then(
      (proc) => {
        const supervisor = (this.supervisor = new proc.ProcessSupervisor({
          registry: this.options.registry,
          commandPrograms: (rootPid) => this.commands.programsFor(rootPid),
          table: this.options.table,
          launch: (context) => this.launches.launch(context),
          launchCommand: (context) => this.launches.launch(context),
          canConfirmExit: (pid) => {
            return (
              this.suspended ||
              (this.images.canConfirmExit(pid) ??
                this.controllers.get(pid)?.canConfirmExit?.() ??
                true)
            )
          },
          quiesce: (pid) => this.retirementFence(pid),
          retire: (pid) => this.retireProcess(pid),
          stopImage: (pid, generation, active) => this.stopImage(pid, generation, active),
          reserveReplacement: (...args) => this.images.reserveReplacement(...args),
          commitReplacement: (pid, generation, resolved) =>
            this.images.commitReplacement(pid, generation, resolved),
          commitExec: (pid, generation) => this.owners.commitExec(pid, generation),
          imageResolved: (pid, generation, argv, exePath) =>
            this.publishImage(pid, generation, argv, exePath),
          deliverSignal: (pid, signal) => this.signals.deliverManaged(pid, signal),
          deliverJobSignal: (jobId, signal) => this.signals.deliverManagedJob(jobId, signal),
          replacementFailed: (pid, error) => this.diagnostics.replacementFailed(pid, error),
          staleImage: (pid) => {
            const record = this.options.table.get(pid)
            if (record) this.admission.traceProcess(record, "dropped", "stale-image")
          },
          startFailed: (pid, error, active) => this.diagnostics.startFailed(pid, error, active),
          onError: (error) => this.report(error),
          assertProgramsCoherent: this.rootDirectories.assertCoherent,
        }))
        supervisor.onChildExit((event) => {
          this.revokeRuntimeProcess(event.pid)
          const transport = this.transport.get(event.pid)
          if (transport && !this.images.acknowledged(event.pid))
            this.options.filesystem.revoke(filesystemIdentity(transport))
          void (async () => {
            const stopping = this.images.stopFor(event.pid)
            if (stopping) await stopping
            else {
              await this.launches.pendingLaunches.get(event.pid)?.settled
              if (!this.launches.isActive(event.pid)) await this.controllers.stop(event.pid)
            }
            this.observationOwners.get(event.pid)?.close()
            this.retireRoots()
          })().catch((error) => this.report(error))
        })
        supervisor.onProcessQuiescent((event) => {
          this.fences.delete(event.pid)
          this.releaseAcquiredProcess(event.pid)
          this.membership.settleStopping()
        })
        supervisor.onJobReap(() => this.retireRoots())
        if (attachRoots) this.rootDirectories.activateExisting(supervisor)
        if (this.suspended) supervisor.dispose()
        return supervisor
      },
    ))
  }
  /** Register an explicit adapter controller (including legacy transports), not a default adapter. */
  registerController(pid: number, controller: ProcessController): void {
    if (this.suspended) throw new Error("Process broker is disposed")
    if (this.controllers.get(pid)) throw new Error(`Process ${pid} already has a controller`)
    const observation =
      this.rootDirectories.reserved(pid)?.observation ?? this.options.table.get(pid)?.observation
    if (observation) this.acquireObservation(observation)
    const revoke = this.controllers.register(pid, controller)
    this.acquireController(pid)
    if (this.supervisor?.get(pid)) this.supervisor.registerCurrentImageRevocation(pid, revoke)
  }
  /** Reserve an externally executed root without activating the optional supervisor. */
  reserveRoot(root: RootProcessOptions, controller: ProcessController = {}): number {
    return this.rootDirectories.reserve(root, controller)
  }
  /** Keep an accepted external spawn's ancestry until its asynchronous admission finishes. */
  retainRoot(pid: number): () => void {
    return this.rootDirectories.retain(pid)
  }
  private retireRoots(): void {
    for (const { pid, root } of this.rootDirectories.retirable()) {
      const controller = this.controllers.get(pid)
      this.observationOwners.get(pid)?.close()
      this.transport.releaseRoot(pid)
      this.options.table.remove(pid)
      if (root && !this.options.table.job(root.job)?.members.size)
        this.options.table.removeJob(root.job)
      this.rootDirectories.forgetCompleted(pid)
      const command = this.commands.delete(pid)
      this.rootDirectories.forgetReservation(pid)
      this.commandLaunch.remove(pid)
      this.controllers.clearRoot(pid, controller)
      this.images.rootRetired(pid, command, this.owners.release(pid))
      this.signals.clearRoot(pid)
      this.rootDirectories.forgetTransport(pid)
      this.terminalOutputs.retire(pid)
      this.served.cursors.rootRetired(pid)
      // Before the registry lookup ends: the holder row keeps the registry it was enrolled in.
      this.images.kernelPipes.rootRetired(pid)
      this.rootDirectories.forgetRegistry(pid)
      this.releaseAcquiredProcess(pid)
      try {
        controller?.retired?.()
      } catch (error) {
        this.report(error)
      }
    }
  }
  async adoptRoot(
    root: RootProcessOptions & { readonly memory: readonly MemoryDeclaration[] },
    controller: ProcessController = {},
  ): Promise<number> {
    const pid = this.rootDirectories.reserveExternal(root, controller)
    // Reservation transfers an external consumer's teardown capabilities to this owner.
    // Activation may fail after creating its table record; keep those capabilities until
    // disposal even when the caller observes a rejected admission promise.
    await this.ready()
    if (this.suspended) throw new Error("Process broker is disposed")
    return pid
  }
  adoptRuntimeRoot(transport: WorkerProcessTransport, options: RuntimeRootOptions): Promise<void> {
    return this.rootDirectories.adoptRuntime(transport, options, this.owners, this.activation)
  }
  async adoptCommandRoot(
    transport: WorkerProcessTransport,
    options: RuntimeRootOptions,
    programs: CommandPrograms,
  ): Promise<void> {
    if (this.suspended || !this.supervisor) throw new Error("Process broker is unavailable")
    this.options.assertProgramsCoherent?.()
    this.commands.register(transport, options, programs, this.options)
    try {
      await this.adoptRuntimeRoot(transport, options)
      if (!this.options.processesPrivate?.()) this.images.exposeCommandRoot(transport)
      this.owners.registerCommandImage(transport)
    } catch (error) {
      if (!this.rootDirectories.transportFor(transport.pid)) this.commands.delete(transport.pid)
      throw error
    }
  }
  private async retireRejectedCommand(transport: WorkerProcessTransport): Promise<void> {
    const lifetime = this.processLifetime(transport)
    const acquired = this.acquiredProcesses.get(transport.pid)
    const owner = this.observationOwners.get(transport.pid)
    const matchesOwner = owner?.matches(transport) ?? false
    if (acquired && acquired !== lifetime) return
    if (acquired === lifetime || matchesOwner) {
      await this.retireProcess(transport.pid, true)
      this.controllers.retireChild(transport.pid)
    }
  }
  /**
   * The process-owner channel of an adopted runtime root's image, for an embedder that runs
   * that root's guest itself. Registered once per root; the root's retirement retires it.
   */
  processOwner(pid: number): ProcessOwnerChannel {
    return this.owners.channel(pid, this.rootDirectories.transportFor(pid))
  }
  /**
   * A command root's host spawn, served by the process owner. The caller keeps the source
   * descriptors alive until this settles.
   */
  commandSpawn(root: WorkerProcessTransport, spawn: HostSpawn): Promise<number> {
    if (!this.commands.rootFor(root.pid))
      return Promise.reject(new ProcessError(ProcessErrno.SRCH, "command root is not admitted"))
    return this.owners.commandSpawn(root.pid, spawn)
  }
  /** Resolves once a child spawned through the owner is registered or refused on the page. */
  admitted(pid: number): Promise<void> {
    return this.owners.receipts.admitted(pid)
  }
  /** A command root's pipe host. Its pipes announce on its image's attachment port. */
  commandPipeHost(transport: WorkerProcessTransport): WorkerPipeHost {
    const registry = this.rootDirectories.registryFor(transport.pid)
    const notice = this.owners.commandPipeNotice(transport.pid)
    return this.commands.pipeHost(transport, registry, notice, this.options)
  }
  stopCommandRoot(root: WorkerProcessTransport): void {
    this.commands.stop(root, (pid, directory) => this.revokeRuntimeProcess(pid, directory))
  }
  stopCommandJob(root: WorkerProcessTransport, jobId: number): void {
    this.commands.stopJob(root, jobId, (pid, directory) =>
      this.revokeRuntimeProcess(pid, directory),
    )
  }
  checkCommandCleanup(root: WorkerProcessTransport, mayCollect: boolean): boolean {
    return this.commands.checkCleanup(
      root,
      this.supervisor,
      mayCollect,
      (pid, directory) => this.revokeRuntimeProcess(pid, directory),
      () => {
        this.transport.pump()
        this.terminalOutputs.service(root.pid)
      },
      () => this.terminalOutputs.pending(root.pid),
    )
  }
  checkCommandJobCleanup(
    root: WorkerProcessTransport,
    jobId: number,
    mayCollect: boolean,
    jobStopped: boolean,
  ): boolean {
    return this.commands.checkJobCleanup(
      root,
      this.supervisor,
      jobId,
      mayCollect,
      jobStopped,
      (pid, directory) => this.revokeRuntimeProcess(pid, directory),
      () => {
        this.transport.pump()
        this.terminalOutputs.service(root.pid)
      },
    )
  }
  hostTtyOpen(
    rootPid: number,
    cols: number,
    rows: number,
  ): Promise<{ readonly slot: number; readonly generation: number; readonly endpointId: number }> {
    return this.owners.hostTtyOpen(rootPid, cols, rows)
  }
  hostTtyWrite(rootPid: number, endpointId: number, bytes: Uint8Array): Promise<number> {
    return this.owners.hostTtyWrite(rootPid, endpointId, bytes)
  }
  hostTtyRead(
    rootPid: number,
    endpointId: number,
    maxBytes: number,
  ): {
    readonly id: number
    readonly promise: Promise<{ readonly bytes: Uint8Array; readonly eof: boolean }>
  } {
    return this.owners.hostTtyRead(rootPid, endpointId, maxBytes)
  }
  hostTtyReadCancel(rootPid: number, id: number): void {
    this.owners.hostTtyReadCancel(rootPid, id)
  }
  hostTtyResize(rootPid: number, endpointId: number, cols: number, rows: number): void {
    this.owners.hostTtyResize(rootPid, endpointId, cols, rows)
  }
  hostTtyClose(rootPid: number, endpointId: number): void {
    this.owners.hostTtyClose(rootPid, endpointId)
  }
  /** The process-owner fault, latched when the page receives it; undefined while healthy. */
  processFault(): { readonly error: unknown } | undefined {
    return this.owners.fault()
  }
  /** Settles once a latched process-owner fault has torn this broker down. */
  processFaultSettled(): Promise<unknown> {
    return this.owners.faultSettled()
  }
  /** Embedder code may now reach every live command root: their buffers keep their charges. */
  exposeCommandRoots(): void {
    this.images.exposeAllThreadParks()
    for (const root of this.commands.roots()) this.images.exposeCommandRoot(root)
  }
  /**
   * A command root whose adoption failed never ran: its lanes return once the kernel let go and
   * no admitted transport names them, since a partial adoption may have left its transport.
   */
  commandRootFailed(pid: number, filesystem: FilesystemIdentity): void {
    this.images.lanesStopped(pid, filesystem, true)
  }
  async retireCommandRoot(root: WorkerProcessTransport): Promise<void> {
    const owner = this.observationOwners.get(root.pid)
    await this.quiesceProcess(root.pid)
    await this.rootExit(root.pid, 0)
    this.rootStopped(root.pid)
    // A command root runs in this page: once the kernel let go, nothing else holds its lanes.
    this.images.lanesStopped(root.pid, filesystemIdentity(root), true)
    await owner?.join()
    this.pipes.pump()
  }

  private processLifetime(transport: WorkerProcessTransport): string {
    return processLifetimeKey(transport)
  }
  private runtimeProcessLifetime(pid: number): string | undefined {
    // Only adopted directories can resolve a controller registered before publication.
    return findRuntimeProcessLifetime(this.rootDirectories.transports(), pid)
  }
  private processNativeReturn(transport: WorkerProcessTransport, deferred = false): () => void {
    this.acquireController(transport.pid)
    const acquired = this.acquiredProcesses.get(transport.pid)
    const existing = this.observationOwners.get(transport.pid)
    if (
      (acquired && acquired !== this.processLifetime(transport)) ||
      (existing && !existing.matches(transport))
    )
      return () => {}
    this.acquireObservation(transport, true)
    const owner = this.observationOwners.get(transport.pid)!
    if (deferred) {
      owner.setDeferred(true)
      return () => owner.publishNativeReturn()
    }
    return () => owner.close()
  }
  private acquireObservation(transfer: ProcessObservationSource, execution = false): void {
    const existing = this.observationOwners.get(transfer.pid)
    if (existing) {
      if (!existing.matches(transfer))
        throw new ProcessError(
          ProcessErrno.INVAL,
          "Process observation owner differs from admission",
        )
      if (execution) existing.acceptExecution()
      return
    }
    this.observationOwners.set(
      transfer.pid,
      new NativeObservationOwner(
        transfer,
        () => this.releaseObservationOwner(transfer.pid),
        execution,
      ),
    )
    const controller = this.controllers.get(transfer.pid)
    if (controller) this.controllers.captureStop(transfer.pid)
  }
  /** Capture this admitted association before handing it to an external worker. */
  rootObservation(pid: number): ProcessObservationTransfer {
    const observation =
      this.rootDirectories.reserved(pid)?.observation ?? this.options.table.get(pid)?.observation
    if (!observation || observation.kind === ObservationSourceKind.DIRECTORY_PRESET)
      throw new ProcessError(ProcessErrno.SRCH, "Process is not admitted")
    return observation
  }
  private acquireProcess(transport: WorkerProcessTransport): void {
    const lifetime = this.processLifetime(transport)
    const acquired = this.acquiredProcesses.get(transport.pid)
    if (acquired && acquired !== lifetime)
      throw new Error("process consumer belongs to another lifetime")
    this.acquiredProcesses.set(transport.pid, lifetime)
    if (!acquired && this.supervisor?.get(transport.pid))
      this.supervisor.registerRevocation(transport.pid, () =>
        this.revokeRuntimeProcess(transport.pid),
      )
    this.acquireObservation(transport, workerProcessState(transport).parentPid !== 0)
  }
  private acquireController(pid: number): void {
    if (this.acquiredProcesses.has(pid) || !this.controllers.get(pid)) return
    const lifetime = this.runtimeProcessLifetime(pid)
    if (!lifetime) return
    this.acquiredProcesses.set(pid, lifetime)
  }
  private releaseObservationOwner(pid: number): void {
    this.observationOwners.delete(pid)
    this.nativeLaunchReturns.delete(pid)
    this.controllers.releaseObservation(pid)
  }
  private releaseAcquiredProcess(pid: number): void {
    const active =
      Boolean(this.options.table.get(pid)) ||
      this.nativeLaunchReturns.has(pid) ||
      Boolean(this.images.pendingStop(pid)) ||
      Boolean(this.controllers.get(pid)) ||
      this.images.has(pid) ||
      this.launches.isActive(pid) ||
      this.launches.pendingLaunches.has(pid) ||
      this.fences.has(pid)
    if (active) return
    this.acquiredProcesses.delete(pid)
    if (this.observationOwners.get(pid)?.completed) this.observationOwners.delete(pid)
    this.nativeLaunchReturns.delete(pid)
  }
  private quiesceUnstarted(transport: WorkerProcessTransport): Promise<void> {
    // Page receipt attaches the filesystem before registration; resolve against our adopted roots.
    this.acquireController(transport.pid)
    return quiesceUnstartedTransport(
      transport,
      this.acquiredProcesses.get(transport.pid) === this.processLifetime(transport),
      this.options.filesystem,
      (pid) => this.quiesceProcess(pid),
      (pid, directoryId) => this.collectRuntimeProcess(pid, directoryId),
    )
  }
  /** A bounded root destination reports room for its writers' buffered terminal output. */
  outputDrained(rootPid: number): void {
    this.terminalOutputs.service(rootPid)
  }
  revokeRuntimeProcess(pid: number, directoryId?: string): void {
    this.accesses.revoke(pid, directoryId)
    this.forkPrecommit.retirePending(
      this.images.ownerImageKey(pid) ?? this.owners.imageKey(pid),
      pid,
    )
    if (directoryId === undefined) this.images.releasePorts(pid)
    // A root directory owns its publication registry. Rejected foreign identities cannot
    // revoke an admitted or still-pending process that happens to use the same numeric PID.
    revokeRootProcess(this.rootDirectories.entries(), pid, directoryId, (rootPid) => {
      this.images.releasePorts(pid)
      this.rootDirectories.registryFor(rootPid)?.revoke(pid)
    })
  }
  async runtimeMessage(message: WorkerProcessMessage, senderPid: number): Promise<void> {
    const sender = this.admission.authorize(message, senderPid)
    if (!sender) return
    if (message.operation === ProcOperation.EXEC_ACCESS) {
      await this.admission.accessMessage(message, senderPid, sender.transport, sender.result)
      return
    }
    if (message.operation === ProcOperation.FORK_EXEC_RESOLVE) {
      await this.forkPrecommit.dispatchMessage(
        message,
        senderPid,
        sender.transport,
        sender.result,
        {
          sourceImage: this.images.ownerImageKey(senderPid) ?? this.owners.imageKey(senderPid),
          registry: this.options.registry,
          executableName: (pid, name) => this.images.executableName(pid, name),
          commandPrograms: (rootPid) =>
            this.options.table.get(senderPid)?.commandPrograms ??
            this.commands.programsFor(rootPid),
          assertCoherent: this.options.assertProgramsCoherent,
          suspended: () => this.suspended,
        },
      )
      return
    }
    await this.transport.handle(message, senderPid)
    this.retireAndWatch()
  }
  private retireAndWatch(): void {
    this.retireRoots()
    this.watch()
  }
  rejectRuntimeMessage(message: WorkerProcessMessage, senderPid?: number): void {
    this.admission.rejectRuntimeMessage(message, senderPid)
  }
  /** `pid`'s admitted transport. Its caller may pass its lanes on: they keep their charges. */
  transportFor(pid: number): WorkerProcessTransport | undefined {
    return this.images.handOut(pid)
  }
  /** Legacy handle ABIs have no job waiter; release their empty, unshared completion metadata. */
  releaseLegacyJob(job: number): void {
    this.retireRoots()
    const record = this.options.table.job(job)
    if (
      !record ||
      record.members.size ||
      record.pendingMembers ||
      this.states().some((state) => state.job === job)
    )
      return
    this.supervisor?.reapJob(record.ownerPid, job)
  }
  /**
   * A fresh single-use module worker for a root the consumer launches itself.
   * It stays inert until the consumer posts its request; the consumer owns its termination.
   */
  takeWorker(source: WorkerSource): Worker {
    if (this.suspended) throw new Error("Process broker is disposed")
    return this.workers.take(source)
  }
  /** Trusted external-root bootstrap field, never guest environment configuration. */
  rootControlGrant(pid: number): SharedControlGrant {
    return this.rootDirectories.rootControlGrant(pid)
  }
  /** Trusted root launcher must enroll before its bootstrap post or graphics port transfer. */
  retainRootGraphics(pid: number, graphics: GraphicsGrant, worker: Worker): void {
    this.rootDirectories.retainRootGraphics(pid, graphics, worker)
  }
  /** Capture before handing process controls to an externally owned native consumer. */
  captureRootStop(pid: number, stop: () => void | Promise<void>): () => void | Promise<void> {
    const captured = this.captureConsumerStop(pid, stop)
    return () => captured.terminate()
  }
  private captureConsumerStop(
    pid: number,
    stop: () => void | Promise<void>,
    onReturned?: () => void,
  ): NativeStopHandle {
    return captureBrokerConsumerStop(this.observationOwners.get(pid), stop, onReturned)
  }
  /** A successful external native return acknowledges only this root's controller consumer. */
  rootStopped(pid: number): void {
    this.controllers.acknowledgeRootStop(pid)
  }
  rootControlAllocated(pid: number, buffer: SharedArrayBuffer): void {
    this.rootDirectories.rootControlAllocated(pid, buffer)
  }
  /** Always false: workers transfer to their caller immediately, with no idle residency. */
  isIdleWorker(worker: Worker): boolean {
    return this.workers.isIdle(worker)
  }
  /** Includes pending/failed physical cleanup. Each result is a fresh, authority-free snapshot. */
  workerMemory(): readonly WorkerMemoryObservation[] {
    return this.images.workerMemory()
  }
  prepareOperationDiagnostics(): Promise<void> {
    return this.images.prepareOperationDiagnostics()
  }
  operationDiagnostics(): OperationDiagnostics {
    return this.images.operationDiagnostics()
  }
  /** Snapshots for live launches, including adapters still acquiring their worker image. */
  startStates(): readonly ProcessStartState[] {
    return this.launches.startStates(this.images.startStates())
  }
  /**
   * Trusted launcher pairing for RuntimeNetwork.createHelper: the live admitted process's own
   * filesystem identity with `directory`. Nothing is attached here; the network authenticates the
   * pair (same filesystem, live identity, a directory the guest's table holds) on the guest's first
   * path request. The caller keeps owning `directory` and releases it after the helper is disposed.
   */
  networkPathScope(context: ProcessContext, directory: FileHandle): RuntimeNetworkPathScope {
    if (this.suspended) throw new Error("Process broker is disposed")
    return admittedNetworkPath(this.transport, context, directory)
  }
  launchWorker<T extends RuntimeWorkerRequest>(
    context: ProcessContext,
    options: WorkerLaunchOptions<T>,
  ): ProcessHandle {
    return this.images.launchWorker(context, options)
  }
  /** The group whose launched member runs as `pid`. Trusted embedder use only. */
  memoryGroupOf(pid: number): MemoryGroupHandle | undefined {
    return this.membership.groupOf(pid)
  }
  /** Owner-side counters for every live group on this page. */
  memoryGroups(): readonly MemoryGroupSnapshot[] {
    return this.membership.snapshot()
  }
  /** Admit a runtime root before posting its worker request. */
  admitRootMemoryGroup(
    pid: number,
    program: { readonly module: WebAssembly.Module; readonly linkPlan: SharedLinkPlan },
    join: MemoryGroupLaunch = "new",
  ): RootMemoryGroupMember {
    return this.membership.admitRoot(pid, program, join)
  }
  private collectFromRoots(pid: number, directory?: string): void {
    for (const [rootPid, transport] of this.rootDirectories.entries()) {
      if (directory !== undefined && workerProcessDirectoryId(transport) !== directory) continue
      const root = this.options.table.get(pid)?.rootPid
      if (root !== undefined && root !== rootPid) continue
      this.rootDirectories.registryFor(rootPid)?.collectProcess(pid)
      this.owners.notifyProcessExit(rootPid, pid, transport, this.images.has(pid))
    }
  }
  /** `/proc` shows a launching image's resolved argv and executable from its own context. */
  private publishImage(
    pid: number,
    generation: number,
    argv: readonly string[],
    exePath: string | undefined,
  ): void {
    const transport = this.transport.get(pid)
    if (transport?.generation !== generation) return
    const identity = (transport.data as { filesystem?: FilesystemIdentity } | undefined)?.filesystem
    if (identity) this.options.filesystem.publishImage?.(identity, argv, exePath)
  }
  private reportSuspendedFence(
    activation: Promise<ProcessSupervisor> | undefined,
    fence: Promise<void>,
    error: unknown,
  ): void {
    this.owners.noteFenceFailure(error)
    const report = () => {
      if (!this.retirementFences.has(fence)) this.report(error)
    }
    // A pending activation can still attach reserved roots and retire them. Decide who
    // reports only once it settles, including when the supervisor could not load.
    if (activation) void activation.then(report, report)
    else report()
  }
  private retirementFence(pid: number): void | Promise<void> {
    const fence = this.quiesceProcess(pid)
    if (fence) this.retirementFences.add(fence)
    return fence
  }
  private quiesceProcess(pid: number): void | Promise<void> {
    if (this.images.has(pid) && !this.rootDirectories.hasRoot(pid))
      return this.images.quiesceFinal(pid)
    const pending = this.fences.get(pid)
    if (pending) return pending
    const controller = this.controllers.get(pid)
    // The supervisor drops settled fence promises before physical stop is scheduled.
    // Retain completion only while this process still owns its controller.
    if (controller && this.controllers.quiesced(pid)) return
    const complete = () => {
      this.collectRuntimeProcess(pid)
      if (controller) this.controllers.markQuiesced(pid)
    }
    let fence: void | Promise<void>
    try {
      fence = this.processFence(pid)
    } catch (error) {
      fence = Promise.reject(error)
    }
    if (fence) {
      const pending = Promise.resolve(fence).then(complete)
      this.fences.set(pid, pending)
      return pending
    }
    // Completion can throw (a pipe cell at its hold limit); that is this process's fence failing,
    // so quiescing never throws and a caller's loop reaches every process.
    try {
      complete()
    } catch (error) {
      const failed = Promise.reject(error)
      this.fences.set(pid, failed)
      return failed
    }
  }
  private processFence(pid: number): void | Promise<void> {
    const controller = this.controllers.get(pid)
    const transport = this.transport.get(pid)
    return buildProcessFence({
      revokeController: () => this.controllers.revoke(pid),
      adapterQuiesce: () => controller?.quiesce?.(),
      controllerFilesystemFence: () =>
        controller?.filesystem && !controller.acknowledged?.()
          ? this.options.filesystem.quiesce(controller.filesystem)
          : undefined,
      imageFilesystemFence: () =>
        this.images.has(pid)
          ? this.images.filesystemFence(pid)
          : this.images.pageFilesystemFence(pid, controller),
      joinCommandExec: () =>
        transport && this.commands.contains(transport)
          ? this.commands.joinExec(transport)
          : undefined,
    })
  }
  private async stopImage(pid: number, generation: number, active: () => boolean): Promise<void> {
    await this.images.stopReplacing(pid, generation, active)
  }
  private finalizeProcess(pid: number): Promise<void> {
    return finalizeStoppedBrokerProcess(pid, this.images.pendingStop(pid), {
      nativeLaunchReturns: this.nativeLaunchReturns,
      observationOwners: this.observationOwners,
      collect: () => this.collectRuntimeProcess(pid),
      revoke: () => this.revokeRuntimeProcess(pid),
      forgetStop: () => this.images.forgetStop(pid),
      releaseAcquired: () => this.releaseAcquiredProcess(pid),
    })
  }
  private async retireProcess(pid: number, rejectedTransferFenced = false): Promise<void> {
    await (this.images.launchPending(pid) ?? this.launches.pendingLaunches.get(pid))?.acquired
    this.observationOwners.get(pid)?.close()
    // A rejected transfer never entered a guest adapter. Its own fence is already
    // complete, and shutdown waits for that rejection before it opens the global stop gate.
    if (this.suspended && !rejectedTransferFenced) {
      await this.retirementGate.promise
      return
    }
    const owner = this.observationOwners.get(pid)
    const stopping = this.images.stopFor(pid)
    if (stopping) await stopping
    else {
      await this.controllers.stop(pid, rejectedTransferFenced)
      await this.finalizeProcess(pid)
    }
    await owner?.join()
  }
  private states() {
    return this.signals.states()
  }
  kill(pid: number, signal: number): Promise<void> {
    return this.signals.kill(pid, signal)
  }
  killJob(
    job: number,
    signal: number,
    reserved: readonly { pid: number; signals: SignalTransport }[] = [],
  ): Promise<void> {
    return this.signals.killJob(job, signal, reserved)
  }
  private wake(): void {
    for (const root of this.rootDirectories.transports()) wakeWorkerProcess(root)
    this.images.wake()
    this.controllers.wakeAll()
  }
  rootExit(pid: number, code: number): Promise<void> {
    return completeBrokerRootExit(pid, code, {
      revoke: () => this.revokeRuntimeProcess(pid),
      activation: this.activation,
      supervisor: () => this.supervisor,
      reserved: () => this.rootDirectories.reserved(pid),
      claim: (outcome, exitCode) =>
        claimOutcome(outcome, { kind: ProcessExitKind.EXITED, code: exitCode }),
      quiesce: () => this.quiesceProcess(pid),
      confirm: () => this.rootDirectories.confirm(pid),
      complete: () => this.rootDirectories.complete(pid),
      closeObservation: () => this.observationOwners.get(pid)?.close(),
      retireRoots: () => this.retireRoots(),
      report: (error) => this.report(error),
    })
  }
  private watch(): void {
    if (this.timer !== null || this.suspended) return
    const { set } = this.pumpClock
    this.timer = set(() => {
      this.timer = null
      try {
        this.transport.pump()
      } catch (error) {
        this.report(error)
      }
      if (this.images.size) this.watch()
    }, 4)
  }
  suspend(): void {
    if (this.suspended) return this.owners.retryStop()
    // Only an activation begun before suspension can attach these roots.
    const activation = this.activation
    this.suspended = true
    this.forkPrecommit.dispose()
    this.accesses.dispose()
    this.images.cancelExecWaits()
    this.owners.host.dispose()
    this.workers.dispose()
    const { clear } = this.pumpClock
    if (this.timer !== null) clear(this.timer)
    this.timer = null
    // Publish every outcome before running user revocation callbacks.
    for (const state of this.states()) requestSignalIfPresent(state.signals, 9)
    for (const root of this.rootDirectories.reservations()) requestSignalIfPresent(root, 9)
    for (const record of this.options.table.values()) requestSignalIfPresent(record, 9)
    for (const state of this.states()) {
      this.revokeRuntimeProcess(state.pid)
      const transport = this.transport.get(state.pid)
      if (transport) this.options.filesystem.revoke(filesystemIdentity(transport))
    }
    this.controllers.revokeAll()
    // Retain every fence before transport disposal drops reservations and supervisor disposal
    // removes table records. Neither logical death nor terminate() proves admission quiescence.
    const pids = collectPendingFences(
      Array.from(this.options.table.values(), (record) => record.pid),
      this.controllers.pids(),
      this.states().map((state) => state.pid),
    )
    runSuspendFences(
      pids,
      (pid) => this.quiesceProcess(pid),
      this.fences,
      (fence, error) => this.reportSuspendedFence(activation, fence, error),
    )
    // Both run whatever the other throws; disposal reports every failure after its full teardown.
    const steps = [() => this.transport.dispose(), () => this.supervisor?.dispose()]
    throwFailures(attemptEach(steps), "Process broker suspension failed")
  }
  async quiesce(): Promise<void> {
    await this.transport.settled()
    for (const fence of this.commands.cleanupFences()) {
      await fence.pending
      const failure = fence.failure()
      if (failure) throw failure
    }
    const pids = collectPendingFences(
      Array.from(this.options.table.values(), (record) => record.pid),
      this.controllers.pids(),
      this.images.pids(),
    )
    // Each fence is kept in `fences` or its image's, and both are awaited next.
    for (const pid of pids) void this.quiesceProcess(pid)
    await Promise.all(Array.from(this.fences.values()).concat(this.images.fences()))
  }
  /** Number of memory groups that have not yet ended (excludes already-ended draining groups). */
  unendedMemoryGroups(): number {
    return this.membership.unendedGroups()
  }
  get ownerStopFailure() {
    return this.owners.host.stopFailure
  }
  dispose(): Promise<void> {
    // OwnerRoots publishes the shared disposal promise before running synchronous revocations.
    return this.owners.dispose(() => (this.disposing ??= this.disposeProcesses()))
  }
  private disposeProcesses(): Promise<void> {
    return disposeBrokerProcesses({
      suspend: () => {
        if (!this.suspended) this.suspend()
      },
      activation: this.activation,
      disposeSupervisor: () => this.supervisor?.dispose(),
      fenceAndSweep: () => this.owners.fenceAndSweep(),
      fenceReceipts: () => this.owners.receipts.fence(false),
      quiesce: () => this.quiesce(),
      pendingLaunches: this.launches.pendingLaunches,
      imageLaunches: () => this.images.launches(),
      retireFencedProcesses: () => this.supervisor?.retireFencedProcesses(),
      collectStops: (physicalHandles, failedControllers) => {
        const imageStops = this.images.stopAll()
        const records = this.controllers.disposalRecords()
        return collectDisposalStopTasks({
          imageStops,
          controllers: records.controllers,
          retainedRootStops: records.retainedRootStops,
          controllerStops: records.stopping,
          pendingLaunches: this.launches.pendingLaunches,
          imageLaunches: this.images.launches(),
          physicalHandles,
          stopController: (pid, controller) =>
            this.controllers.stopForDisposal(pid, controller, failedControllers),
        })
      },
      disposePipes: () => this.pipes.dispose(),
      imageStops: () => this.images.stops(),
      joinSharedGuests: () => this.sharedGuests.joinRetirements(),
      finalizeProcess: (pid) => this.finalizeProcess(pid),
      observationOwners: () => this.observationOwners.values(),
      retireDisposedControllers: (failed, errors) =>
        this.controllers.retireDisposed(failed, errors),
      unsettledGroupMembers: () => this.membership.unsettled(),
      retirementGate: this.retirementGate,
      noWorkerFinalizers: this.noWorkerFinalizers,
      retryGroupSeals: () => this.membership.retrySeals(),
      clearState: () =>
        clearDisposedBrokerState(
          [
            this.rootDirectories,
            this.commandLaunch,
            this.commands,
            this.terminalOutputs,
            this.controllers,
            this.fences,
            this.acquiredProcesses,
            this.signals,
            this.launches,
            this.images.unproven,
          ],
          {
            disposeForkPrecommit: () => this.forkPrecommit.dispose(),
            closeWatches: () => this.membership.closeWatches(),
            observationOwners: this.observationOwners.values(),
            stopTracking: this.stopTracking,
          },
        ),
      report: (error) => this.report(error),
    })
  }
  private report(error: unknown): void {
    reportBrokerError(this.options.onError, error)
  }
}

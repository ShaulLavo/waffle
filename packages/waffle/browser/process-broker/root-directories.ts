import { filesystemIdentity } from "./descriptor-transport.js";
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js";
import { allocateSharedControl, type SharedControlGrant } from "../../memory/control.js";
import { isInt32Array } from "../../proc/intrinsics/host.js";
import type { MemoryDeclaration } from "../../memory/declarations.js";
import { bytes, GroupPlan, type LaunchedTicket, type Ticket } from "../../memory/reservations.js";
import { controlLoad, TaggedCells, type ControlCells } from "../../proc/control.js";
import { directoryGroups, directoryProcesses, isCollectedProcess } from "../../proc/directory.js";
import {
  admitProcessObservation,
  type ProcessObservationTransfer,
} from "../../proc/observation.js";
import { outcomeWord, readOutcome } from "../../proc/outcome.js";
import {
  attachPipePublicationRegistry,
  PipePublicationRegistry,
  type PipePublicationRegistryHandle,
} from "../../proc/pipes.js";
import { createSignalState, type SignalTransport } from "../../proc/signals.js";
import { TTY_TABLE_BYTES } from "../../proc/tty/table.js";
import type { ProcessSupervisor, RootProcessOptions } from "../../proc/supervisor.js";
import {
  ProcessExitKind,
  checkedProcessCwd,
  snapshotLogicalProcessIdentity,
  ProcessErrno,
  ProcessError,
  type LogicalProcessIdentity,
} from "../../proc/types.js";
import type { WorkerProcessBroker } from "../../proc/worker-broker.js";
import {
  confirmWorkerProcessJob,
  installWorkerBindings,
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js";
import { bindGraphicsLaunch, retainAllocationReceipts } from "../display/launch-retention.js";
import type { GraphicsGrant } from "../display/protocol.js";
import { captureSignalPolicy, type CommandLaunch } from "./command-launch.js";
import type { CommandScopes } from "./command-scopes.js";
import type {
  BrowserProcessBrokerOptions,
  ProcessController,
  ProgramRequest,
  RuntimeRootOptions,
} from "./contracts.js";
import { requestedImage, type ImageRecord } from "../../vfs/kernel/image-record.js";
import { rootOutput, type TerminalOutputs } from "./terminal-outputs.js";

type ReservedRoot = RootProcessOptions &
  SignalTransport & {
    pid: number;
    job: number;
    observation: ProcessObservationTransfer;
    processIdentity: LogicalProcessIdentity;
  };

interface RootHost {
  suspended(): boolean;
  supervisor(): ProcessSupervisor | undefined;
  controllerFor(pid: number): ProcessController | undefined;
  registerController(pid: number, controller: ProcessController): void;
  reserveRoot(root: RootProcessOptions, controller: ProcessController): number;
  acquireObservation(transfer: ProcessObservationTransfer): void;
  retainObservation(pid: number): (() => void) | undefined;
  retireReadyRoots(): void;
  acquireProcess(transport: WorkerProcessTransport): void;
  acquireController(pid: number): void;
  revokeController(pid: number): void;
  revokeRuntimeProcess(pid: number): void;
  descriptorCodec(transport: WorkerProcessTransport): WorkerDescriptorCodec;
  report(error: unknown): void;
}

/** Owns root reservations, adopted directories, and their bootstrap allocations. */
export class RootDirectories {
  #attachingRoot = false;
  readonly assertCoherent = (): void => {
    if (!this.#attachingRoot) this.options.assertProgramsCoherent?.();
  };
  readonly #roots = new Map<number, WorkerProcessTransport>();
  readonly #reservedRoots = new Map<number, ReservedRoot>();
  readonly #completedRoots = new Set<number>();
  readonly #rootLeases = new Map<number, number>();
  readonly #registries = new Map<number, PipePublicationRegistry>();
  readonly #ttyTables = new Map<number, SharedArrayBuffer>();
  readonly #rootAdmissions = new Map<number, Ticket>();
  readonly #rootTickets = new Map<number, LaunchedTicket>();
  readonly #rootGrants = new Map<number, SharedControlGrant>();

  constructor(
    private readonly options: Pick<
      BrowserProcessBrokerOptions,
      "reservations" | "table" | "identities" | "assertProgramsCoherent" | "filesystem"
    >,
    private readonly owners: {
      readonly transport: WorkerProcessBroker;
      readonly commands: CommandScopes;
      readonly commandLaunch: CommandLaunch;
      readonly terminalOutputs: TerminalOutputs;
    },
    private readonly host: RootHost,
  ) {}

  transportFor(pid: number): WorkerProcessTransport | undefined {
    return this.#roots.get(pid);
  }

  transports(): IterableIterator<WorkerProcessTransport> {
    return this.#roots.values();
  }

  entries(): Iterable<readonly [number, WorkerProcessTransport]> {
    return this.#roots.entries();
  }

  reserved(pid: number): ReservedRoot | undefined {
    return this.#reservedRoots.get(pid);
  }

  reservations(): IterableIterator<ReservedRoot> {
    return this.#reservedRoots.values();
  }

  hasRoot(pid: number): boolean {
    return this.#roots.has(pid) || this.#reservedRoots.has(pid);
  }

  hasAllocation(pid: number): boolean {
    return this.#rootAdmissions.has(pid);
  }

  registryFor(pid: number): PipePublicationRegistry | undefined {
    return this.#registries.get(pid);
  }

  confirm(pid: number): void {
    const transport = this.#roots.get(pid);
    if (!transport) return;
    confirmWorkerProcessJob(transport);
  }

  complete(pid: number): void {
    this.#completedRoots.add(pid);
  }

  forgetCompleted(pid: number): void {
    this.#completedRoots.delete(pid);
  }

  forgetReservation(pid: number): void {
    this.#reservedRoots.delete(pid);
  }

  forgetTransport(pid: number): void {
    this.#roots.delete(pid);
  }

  forgetRegistry(pid: number): void {
    this.#registries.delete(pid);
    this.#ttyTables.delete(pid);
  }

  allocationFailed(pid: number, error: unknown): void {
    this.#rootTickets.get(pid)?.failed([error]);
  }

  clear(): void {
    this.#reservedRoots.clear();
    this.#completedRoots.clear();
    this.#rootLeases.clear();
    this.#roots.clear();
    this.#registries.clear();
    this.#ttyTables.clear();
  }

  snapshot(): { reserved: number; transports: number; registries: number } {
    return {
      reserved: this.#reservedRoots.size,
      transports: this.#roots.size,
      registries: this.#registries.size,
    };
  }

  private attachAdmittedRoot(supervisor: ProcessSupervisor, options: RootProcessOptions): number {
    this.#attachingRoot = true;
    try {
      return supervisor.createRoot(options);
    } finally {
      this.#attachingRoot = false;
    }
  }

  activateExisting(supervisor: ProcessSupervisor): void {
    for (const root of this.#reservedRoots.values())
      if (!supervisor.get(root.pid)) {
        this.attachAdmittedRoot(supervisor, root);
        supervisor.registerRevocation(root.pid, () => this.host.revokeController(root.pid));
      }
    for (const transport of this.#roots.values()) this.activateRuntime(supervisor, transport);
  }

  *retirable(): Iterable<{ pid: number; root: ReservedRoot | undefined }> {
    if (this.host.suspended()) return;
    for (const pid of this.#completedRoots) {
      if (this.#rootLeases.has(pid)) continue;
      // Control ancestry is compressed past exited parents. Immutable rootPid, not that
      // mutable chain, owns controller/output lifetime until the last descendant is safe.
      if (
        Array.from(this.options.table.values()).some(
          (record) => record.pid !== pid && record.rootPid === pid && !record.result,
        )
      )
        continue;
      const transport = this.#roots.get(pid),
        root = this.#reservedRoots.get(pid);
      if (transport && this.retainsRoot(transport, pid, root?.job)) continue;
      yield { pid, root };
    }
  }

  /** Reserve an externally executed root without activating the optional supervisor. */
  reserve(root: RootProcessOptions, controller: ProcessController = {}): number {
    if (this.host.suspended()) throw new Error("Process broker is disposed");
    this.options.assertProgramsCoherent?.();
    const initialCwd = root.cwd;
    const cwd = checkedProcessCwd(initialCwd === undefined ? "/" : initialCwd);
    const pid = root.pid ?? this.options.identities.pid(),
      job = root.job ?? this.options.identities.job();
    this.options.identities.observePid(pid);
    this.options.identities.observeJob(job);
    const reserved = {
      ...root,
      pid,
      job,
      cwd,
      signalState: createSignalState(root.signalState),
      outcome: outcomeWord(root.outcome),
      interrupt: rootControlWord(root.interrupt),
      requestedSignal: rootControlWord(root.requestedSignal),
      jobStop: root.jobStop ? rootControlWord(root.jobStop) : undefined,
      jobStopAck: root.jobStopAck ? rootControlWord(root.jobStopAck) : undefined,
      processIdentity: snapshotLogicalProcessIdentity({ pid, parentPid: 0 }),
    };
    const observation = admitProcessObservation(pid, reserved.outcome, root.observation);
    const admitted = { ...reserved, observation };
    this.host.acquireObservation(observation);
    const policy = captureSignalPolicy(controller);
    if (this.host.controllerFor(pid)) throw new Error(`Process ${pid} already has a controller`);
    this.host.supervisor()?.createRoot(admitted);
    this.host.registerController(pid, controller);
    this.#reservedRoots.set(pid, admitted);
    if (policy) this.owners.commandLaunch.register(pid, policy);
    return pid;
  }
  /** Keep an accepted external spawn's ancestry until its asynchronous admission finishes. */
  retain(pid: number): () => void {
    if (this.host.suspended()) throw new Error("Process broker is disposed");
    if (!this.#reservedRoots.has(pid)) throw new Error(`Unknown root process ${pid}`);
    const releaseObservation = this.host.retainObservation(pid);
    this.#rootLeases.set(pid, (this.#rootLeases.get(pid) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseObservation?.();
      const remaining = (this.#rootLeases.get(pid) ?? 1) - 1;
      if (remaining) this.#rootLeases.set(pid, remaining);
      else this.#rootLeases.delete(pid);
      this.host.retireReadyRoots();
    };
  }
  private retainsRoot(
    transport: WorkerProcessTransport,
    pid: number,
    job: number | undefined,
  ): boolean {
    if (Array.from(directoryGroups(transport.directory)).some((group) => group.id !== job))
      return true;
    return Array.from(directoryProcesses(transport.directory)).some((state) => {
      try {
        return (
          state.pid !== pid &&
          (controlLoad(state.confirmed, 0) === 0 ||
            (state.job !== job && controlLoad(state.jobPending, 0) >= 0))
        );
      } catch (error) {
        if (!isCollectedProcess(error)) throw error;
        return false;
      }
    });
  }
  reserveExternal(
    root: RootProcessOptions & { readonly memory: readonly MemoryDeclaration[] },
    controller: ProcessController = {},
  ): number {
    this.options.assertProgramsCoherent?.();
    const ticket = this.options.reservations.admit({
      pid: root.pid ?? 0,
      executable: "external root",
      guest: { kind: "declared", memories: root.memory },
      group: GroupPlan.NONE,
      connection: false,
      controls: true,
    });
    let pid: number;
    try {
      pid = this.host.reserveRoot(root, controller);
    } catch (error) {
      ticket.abort();
      throw error;
    }
    this.#rootAdmissions.set(pid, ticket);
    this.#rootTickets.set(pid, ticket.launched());
    this.#rootGrants.set(pid, ticket.control);
    return pid;
  }

  validateAdopt(
    transport: WorkerProcessTransport,
    program: RuntimeRootOptions["program"],
  ): {
    readonly cwd: string;
    readonly image: ImageRecord | undefined;
    readonly identity: FilesystemIdentity;
    readonly state: ReturnType<typeof workerProcessState>;
    readonly data: {
      filesystem: FilesystemIdentity;
      pipeRegistry?: PipePublicationRegistryHandle;
      ttyTable?: { readonly buffer: SharedArrayBuffer };
    };
  } {
    if (this.host.suspended()) throw new Error("Process broker is disposed");
    this.options.assertProgramsCoherent?.();
    const cwd = checkedProcessCwd(transport.cwd);
    const image = checkedProgramImage(program);
    const state = workerProcessState(transport);
    if (this.host.controllerFor(state.pid))
      throw new Error(`Process ${state.pid} already has a controller`);
    if (state.parentPid !== 0) throw new TypeError("root process has a parent");
    if (
      state.processKind !== "process" ||
      state.processIdentity.pid !== state.pid ||
      state.processIdentity.parentPid !== 0
    )
      throw new ProcessError(
        ProcessErrno.INVAL,
        "root process identity conflicts with reservation",
      );
    const existing = this.owners.transport.get(state.pid);
    if (existing && workerProcessDirectoryId(existing) !== workerProcessDirectoryId(transport))
      throw new TypeError("process identity is already registered");
    if (transport.identity !== this.options.identities.buffer)
      throw new TypeError("root must borrow the runtime identity allocator");
    const identity = filesystemIdentity(transport);
    const data = transport.data as {
      filesystem: FilesystemIdentity;
      pipeRegistry?: PipePublicationRegistryHandle;
      ttyTable?: { readonly buffer: SharedArrayBuffer };
    };
    if (
      data.pipeRegistry &&
      !this.options.reservations.ownsBuffer("pipe-registry", data.pipeRegistry.buffer)
    )
      throw new TypeError("Root bootstrap requires a ledger-charged registry");
    if (data.ttyTable && !this.options.reservations.ownsBuffer("control", data.ttyTable.buffer))
      throw new TypeError("Root bootstrap requires a ledger-charged TTY table");
    return { cwd, image, identity, state, data };
  }

  async adoptRuntime(
    transport: WorkerProcessTransport,
    options: RuntimeRootOptions,
    owners: {
      reserveArea(pid: number, fn: () => Promise<void> | void): Promise<void>;
      registerRoot(transport: WorkerProcessTransport): void;
    },
    activation: Promise<ProcessSupervisor> | undefined,
  ): Promise<void> {
    const validated = this.validateAdopt(transport, options.program);
    await owners.reserveArea(validated.state.pid, () => this.adopt(transport, options, validated));
    owners.registerRoot(transport);
    if (activation) {
      const supervisor = await activation;
      if (this.host.suspended()) throw new Error("Process broker is disposed");
      this.activateRuntime(supervisor, transport);
    }
  }

  private async adopt(
    transport: WorkerProcessTransport,
    options: RuntimeRootOptions,
    validated: ReturnType<RootDirectories["validateAdopt"]>,
  ): Promise<void> {
    const { cwd, image, identity, state, data } = validated;
    const guestControls = this.owners.commands.rootFor(state.pid) !== transport;
    const ticket = this.options.reservations.admit({
      pid: state.pid,
      executable: "adopted root",
      guest:
        options.memory === "group"
          ? { kind: "group" }
          : { kind: "declared", memories: options.memory },
      group: GroupPlan.NONE,
      connection: false,
      controls: guestControls,
    });
    const previousData = transport.data;
    let changedData = false;
    let registeredRegistry: PipePublicationRegistry | undefined;
    let cwdTx:
      | { readonly commit: () => Promise<void>; readonly rollback: () => Promise<void> }
      | undefined;
    try {
      const output = rootOutput(options);
      const registry = data.pipeRegistry
        ? attachPipePublicationRegistry(data.pipeRegistry)
        : new PipePublicationRegistry({
            wake: state.wake,
            allocate: (length, maximum) =>
              this.options.reservations.buffer("pipe-registry", {
                kind: "growable-buffer",
                initial: length,
                maximum: bytes(maximum),
              }),
          });
      const ttyTable =
        data.ttyTable?.buffer ??
        this.options.reservations.buffer("control", {
          kind: "fixed-buffer",
          length: bytes(TTY_TABLE_BYTES),
        });
      // The root's filesystem record exists before it can spawn: a spawn stages its child from it.
      cwdTx = await this.options.filesystem.initProcessCwd(identity, cwd, image);
      if (this.host.suspended()) throw new Error("Process broker is disposed");
      const bootstrap = {
        ...data,
        pipeRegistry: registry.handle(),
        ttyTable: { buffer: ttyTable },
      };
      // An embedder's root reads its registry and TTY table through bootstrap helpers.
      if (guestControls) {
        this.options.reservations.expose(bootstrap.pipeRegistry.buffer);
        this.options.reservations.expose(ttyTable);
      }
      const registered = !registry.isRevoked(state.pid);
      registry.registerProcess(state.pid);
      if (!registered) registeredRegistry = registry;
      transport.data = bootstrap;
      changedData = true;
      this.host.acquireProcess(transport);
      this.host.reserveRoot(
        { pid: state.pid, job: state.job, cwd, observation: transport, ...state.signals },
        options,
      );
      this.owners.transport.adoptRoot(transport);
      this.#roots.set(state.pid, transport);
      this.host.acquireController(state.pid);
      this.owners.terminalOutputs.register(state.pid, output);
      this.#registries.set(state.pid, registry);
      this.#ttyTables.set(state.pid, ttyTable);
      this.#rootAdmissions.set(state.pid, ticket);
      this.#rootTickets.set(state.pid, ticket.launched());
      if (guestControls) this.#rootGrants.set(state.pid, ticket.control);
      if (cwdTx) await cwdTx.commit();
    } catch (error) {
      if (changedData) transport.data = previousData;
      registeredRegistry?.collectProcess(state.pid);
      ticket.abort();
      if (cwdTx) await cwdTx.rollback();
      throw error;
    }
  }

  bindPipeRegistry(transport: WorkerProcessTransport): void {
    const state = workerProcessState(transport);
    const registry = this.#registries.get(state.rootPid);
    if (!registry)
      throw new ProcessError(ProcessErrno.SRCH, "Process has no admitted pipe registry");
    registry.registerProcess(state.pid);
    const data = transport.data;
    if (!data || typeof data !== "object") throw new TypeError("Process has no bootstrap data");
    const ttyTable = this.#ttyTables.get(state.rootPid);
    transport.data = {
      ...data,
      pipeRegistry: registry.handle(),
      ...(ttyTable ? { ttyTable: { buffer: ttyTable } } : {}),
    };
  }
  activateRuntime(supervisor: ProcessSupervisor, transport: WorkerProcessTransport): void {
    const state = workerProcessState(transport);
    if (!supervisor.get(state.pid))
      this.attachAdmittedRoot(supervisor, {
        observation: transport,
        pid: state.pid,
        job: state.job,
        cwd: transport.cwd,
        ...state.signals,
      });
    supervisor.registerRevocation(state.pid, () => this.host.revokeRuntimeProcess(state.pid));
    installWorkerBindings(
      transport,
      supervisor.get(state.pid)!.image.descriptors,
      this.host.descriptorCodec(transport),
    );
    const result = readOutcome(state.signals.outcome);
    if (result?.kind === ProcessExitKind.SIGNALED) supervisor.defaultSignal(state.pid, result.code);
    else if (result) supervisor.exit(state.pid, result.code);
  }
  /** Trusted external-root bootstrap field, never guest environment configuration. */
  rootControlGrant(pid: number): SharedControlGrant {
    const grant = this.#rootGrants.get(pid);
    if (!grant) throw new ProcessError(ProcessErrno.SRCH, "Root is not admitted");
    // The embedder posts it to a Worker the runtime cannot stop on its own.
    if (grant.kind === "bounded") this.options.reservations.expose(grant.state);
    return grant;
  }
  /** Trusted root launcher must enroll before its bootstrap post or graphics port transfer. */
  retainRootGraphics(pid: number, graphics: GraphicsGrant, worker: Worker): void {
    const ticket = this.#rootAdmissions.get(pid);
    const launched = this.#rootTickets.get(pid);
    if (!ticket || !launched) throw new ProcessError(ProcessErrno.SRCH, "Root is not admitted");
    const retention = ticket.retainControlsForGraphics();
    bindGraphicsLaunch(graphics, retention);
    retainAllocationReceipts(worker, launched, retention, (error) => this.host.report(error));
  }
  allocationStopped(pid: number): void {
    this.#rootTickets.get(pid)?.stopped();
    this.#rootTickets.delete(pid);
    this.#rootAdmissions.delete(pid);
    this.#rootGrants.delete(pid);
  }
  rootControlAllocated(pid: number, buffer: SharedArrayBuffer): void {
    const ticket = this.#rootTickets.get(pid);
    if (!ticket) throw new ProcessError(ProcessErrno.SRCH, "Root is not admitted");
    ticket.controlAllocated(buffer);
  }
}

function rootControlWord(value?: ControlCells | SharedArrayBuffer): ControlCells {
  if (value instanceof TaggedCells) return value;
  if (isInt32Array(value)) return value;
  return new Int32Array(value ?? allocateSharedControl(4));
}

/**
 * The image of the program an embedder names for its root, checked and copied before anything is
 * admitted: an executable string and an array of argument strings, none holding a NUL, which a C
 * argv or a process name cannot hold. The kernel cuts it as it cuts a spawn's.
 */
function checkedProgramImage(value: unknown): ImageRecord | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") throw invalidProgram();
  const { executable, argv } = value as Partial<Record<keyof ProgramRequest, unknown>>;
  if (!isArgument(executable) || !Array.isArray(argv)) throw invalidProgram();
  const copied: string[] = [];
  // Index by index: a cloned array can shadow `map` or `every`.
  for (let index = 0; index < argv.length; index++) {
    const argument: unknown = argv[index];
    if (!isArgument(argument)) throw invalidProgram();
    copied.push(argument);
  }
  return requestedImage(executable, copied);
}

function isArgument(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0");
}

function invalidProgram(): ProcessError {
  return new ProcessError(ProcessErrno.INVAL, "invalid root program");
}

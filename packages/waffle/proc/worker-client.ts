import { requireBootstrapClaim } from "../core/control/bootstrap-claim.ts";
import {
  commandExecTransfer,
  commandTransferFailed,
  initializeCommandExec,
  recordCommandTransferFailure,
} from "./command-transfer.js";
import {
  captureProcessObserver,
  type ProcessObservation,
  type ProcessObservationTransfer,
} from "./observation.js";
import { EXEC_COMPLETION_BYTES } from "./exec.js";
import type { PipePublicationRegistryHandle } from "./pipes.js";
import { allocateSharedControl } from "../memory/control.ts";
import {
  arrayAppend,
  objectFreeze,
  objectHasOwn,
  reflectApply,
  Int32ArrayConstructor,
  isSharedArrayBuffer,
  isInstance,
  Uint32ArrayConstructor,
  atomicsLoad,
  atomicsStore,
  atomicsWait,
  atomicsWaitAsync,
  typedArrayBuffer,
  MapConstructor,
  SetConstructor,
  mapGet,
  mapSet,
  mapDelete,
  mapClear,
  mapSize,
  mapForEach,
  setHas,
  setAdd,
  WeakMapConstructor,
  weakMapGet,
  weakMapSet,
} from "./intrinsics.ts";
import { spawnError } from "./start-failure.js";
import type { OwnerSpawnTicket } from "./abi.js";
import { OwnerRequestLane } from "./owner/lane.js";
import {
  encodeOwnerKillGroup,
  encodeOwnerKillJob,
  encodeOwnerKillPid,
  encodeOwnerRequest,
  encodeOwnerSetpgid,
  encodeOwnerSetsid,
} from "./owner/request-codec.js";
import type { OwnerSpawnRequest } from "./owner/spawn.js";
import {
  OwnerAttachmentPort,
  splitSpawnResources,
  type AttachmentPortMessage,
  type SpawnAttachment,
} from "./owner/attachment.js";
import { MAX_ACCESS_REQUESTS } from "./supervisor/access.js";
import { type ControlCells, controlCas, controlLoad } from "./control.js";
import {
  createDirectory,
  directoryLogicalMembers,
  directoryMembershipEligible,
  directoryState,
  findDirectoryProcess,
  directorySlots,
  directoryJob,
  findDirectoryJob,
  probeDirectoryJob,
  probeDirectoryLogicalPid,
  directoryControls,
  isCollectedProcess,
  readDirectoryMembership,
  reserveDirectoryProcess,
  confirmDirectoryProcess,
  collectDirectoryProcess,
  collectDirectoryJob,
  wakeDirectory,
  settleDirectoryJobLifetimes,
} from "./directory.js";
import {
  DescriptorTable,
  MAX_DESCRIPTOR,
  OpenDescription,
  descriptorKernelFd,
  descriptorSlotAccess,
  type Descriptor,
  type Stream,
} from "../core/descriptors.js";
import type { TtyDeviceIdentity } from "../core/filesystem.js";
import { installWorkerBindings } from "./filesystem-codec.js";
export { installWorkerBindings } from "./filesystem-codec.js";
import {
  createWorkerTtyClientTransport,
  openWorkerTtyDevice,
  workerProcessTtyTable,
  type OwnerTtyClientTransport,
} from "./tty/client.js";
export { workerProcessTtyTable } from "./tty/client.js";
import type { TtyEndpoint } from "./tty/endpoint.js";
import { ProcessIdentityAllocator } from "./identity.js";
import {
  claimOutcome,
  readOutcome,
  markStarted,
  startStatus,
  readStartDiagnostic,
  OutcomeCell,
} from "./outcome.js";
import { hasLiveDirectoryLeader, terminateDirectorySiblings } from "./owner/directory-siblings.js";
import {
  defaultSignalTerminates,
  registerLocalSignalScope,
  requestSignal,
  type SignalTransport,
} from "./signals.js";
import {
  ExitCompletionError,
  ProcessErrno,
  ProcessError,
  Signal,
  checkedSignal,
  checkedKillSignal,
  checkedJobLifetime,
  inheritedCgroup,
  checkedCgroup,
  ownCgroup,
  type JobLifetime,
  checkedProcessCwd,
  snapshotSpawnWorker,
  checkedProcessKind,
  checkedSpawnAttributes,
  type ProcessKind,
  type LogicalProcessIdentity,
  type ProcessExit,
  type SpawnRequest,
  type ExecRequest,
} from "./types.js";

export { MAX_ACCESS_REQUESTS } from "./supervisor/access.js";
// Two words: pending=0, complete=1, retired=2; then the signed WASI result.
// The broker stores the result before publishing complete and the common wake.
export type WorkerAccessRequest = { id: number; completion: SharedArrayBuffer };

export interface WorkerDescriptorBinding {
  fd: number;
  reference: number;
  rightsBase: bigint;
  rightsInheriting: bigint;
  preopen?: string;
}
/** A token owns one retained process endpoint, not a second reference on deserialization.
 * import() may run in both controller and worker; its release must therefore be idempotent.
 * File/terminal adapters supply their own cloneable resource token and shared lifetime.
 */
export interface WorkerDescriptorCodec {
  export(descriptor: Descriptor, pid: number): unknown;
  import(token: unknown, pid: number): OpenDescription;
  discard(token: unknown): void;
}
export interface WorkerProcessTransport {
  readonly kind: "directory";
  /** The Worker image's claim word on a bootstrap's own transport; see bootstrap-claim. */
  readonly bootstrapClaim?: SharedArrayBuffer;
  readonly generation: number;
  readonly commandTransfer?: SharedArrayBuffer;
  directory: SharedArrayBuffer;
  readonly lifetime: SharedArrayBuffer;
  identity: SharedArrayBuffer;
  slot: number;
  pid: number;
  bindings: WorkerDescriptorBinding[];
  resources: unknown[];
  /** Immutable initial request metadata, copied with the existing process transport. */
  readonly cwd: string;
  /** Resolved process-tree label, kept across exec and inherited by children. */
  readonly cgroup?: string;
  /** Host adapter context, such as an independently reserved filesystem identity. */
  data?: unknown;
}
/** Read only after awaited root adoption, or from a broker-produced child request. */
export function workerProcessPipeRegistry(
  transport: WorkerProcessTransport,
): PipePublicationRegistryHandle {
  requireBootstrapClaim(transport);
  const data = transport.data;
  if (!data || typeof data !== "object" || !("pipeRegistry" in data))
    throw new TypeError("Worker bootstrap requires the admitted root pipe registry");
  const registry = data.pipeRegistry;
  if (
    !registry ||
    typeof registry !== "object" ||
    !("buffer" in registry) ||
    !isSharedArrayBuffer(registry.buffer) ||
    !("wake" in registry) ||
    !isInstance(registry.wake, Int32ArrayConstructor) ||
    !("processCapacity" in registry) ||
    typeof registry.processCapacity !== "number" ||
    !("cellsPerProcess" in registry) ||
    typeof registry.cellsPerProcess !== "number"
  )
    throw new TypeError("Invalid admitted pipe registry");
  return {
    buffer: registry.buffer,
    wake: registry.wake,
    processCapacity: registry.processCapacity,
    cellsPerProcess: registry.cellsPerProcess,
  };
}

export type WorkerProcessMessage =
  | {
      type: "runtime-proc";
      operation: "exec";
      transport: WorkerProcessTransport;
      request: ExecRequest;
      completion: SharedArrayBuffer;
    }
  | {
      type: "runtime-proc";
      operation: "signal" | "exit";
      transport: WorkerProcessTransport;
      targets: number[];
    }
  | { type: "runtime-proc"; operation: "reap-job"; transport: WorkerProcessTransport; job: number }
  | { type: "runtime-proc"; operation: "reap-process"; transport: WorkerProcessTransport }
  | {
      type: "runtime-proc";
      operation: "access";
      transport: WorkerProcessTransport;
      request: WorkerAccessRequest;
      path: string;
      cwd: string;
    }
  | {
      type: "runtime-proc";
      operation: "access-cancel";
      transport: WorkerProcessTransport;
      request: WorkerAccessRequest;
    };

export const workerProcessState = directoryState;
function reserveRecord(
  transport: Pick<
    WorkerProcessTransport,
    "directory" | "slot" | "pid" | "identity" | "commandTransfer"
  >,
  pid: number,
  parentPid: number,
  job: number,
  jobOwner: number,
  jobSlot?: number,
  foreground = true,
  jobLifetime: JobLifetime = "independent",
  cwd = "/",
  processKind: ProcessKind = "process",
  cgroup?: string,
): WorkerProcessTransport {
  const reserved: WorkerProcessTransport = {
    ...reserveDirectoryProcess(
      transport,
      pid,
      parentPid,
      job,
      jobOwner,
      jobSlot,
      foreground,
      jobLifetime,
      processKind,
    ),
    generation: 1,
    identity: transport.identity,
    bindings: [],
    resources: [],
    cwd,
    ...(cgroup === undefined ? {} : { cgroup }),
  };
  if (!transport.commandTransfer) return reserved;
  const scoped = { ...reserved, commandTransfer: transport.commandTransfer };
  initializeCommandExec(scoped);
  return scoped;
}
export function workerProcessDirectoryId(transport: {
  readonly directory: SharedArrayBuffer;
}): string {
  const header = new Uint32ArrayConstructor(transport.directory, 0, 8);
  return `${header[2]}:${header[3]}`;
}
export function createWorkerProcessTransport(
  options: {
    pid?: number;
    job?: number;
    identity?: SharedArrayBuffer;
    capacity?: number;
    foreground?: boolean;
    cwd?: string;
  } = {},
): WorkerProcessTransport {
  const capacity = options.capacity ?? 1024;
  const initialCwd = options.cwd;
  const cwd = checkedProcessCwd(initialCwd === undefined ? "/" : initialCwd);
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 65536)
    throw new RangeError("invalid process directory capacity");
  const identities = new ProcessIdentityAllocator(options.identity);
  const pid = options.pid ?? identities.pid(),
    job = options.job ?? identities.job();
  identities.observePid(pid);
  identities.observeJob(job);
  const transport = {
    directory: createDirectory(capacity),
    identity: identities.buffer,
    slot: 0,
    pid,
    bindings: [],
    resources: [],
    cwd,
  };
  return reserveRecord(
    transport,
    pid,
    0,
    job,
    pid,
    undefined,
    options.foreground ?? true,
    "independent",
    cwd,
  );
}
export function wakeWorkerProcess(transport: WorkerProcessTransport, _slot = transport.slot): void {
  wakeDirectory(transport.directory);
}
/** Publish only after resource revocation, descriptor release and the host teardown fence. */
export const confirmWorkerProcessJob = confirmDirectoryProcess;
export function workerProcessSlots(transport: WorkerProcessTransport): number[] {
  return directorySlots(transport.directory);
}

/**
 * The guest half of a process-owner channel: the image's own request area, the owner's doorbell
 * and its fault word. No port carries a spawn.
 */
export interface WorkerProcessOwner {
  readonly lane: SharedArrayBuffer;
  readonly body: SharedArrayBuffer;
  readonly doorbell: SharedArrayBuffer;
  readonly fault: SharedArrayBuffer;
  /** The image's attachment port: launch attachments and pipe notices, in posting order. */
  readonly attachments: { postMessage(message: AttachmentPortMessage): void };
}
/** A spawn as the owner request names it, and the launch attachment its page join needs. */
export interface OwnerSpawnPlan {
  readonly request: OwnerSpawnRequest;
  readonly attachment?: SpawnAttachment;
}
/** The image's attachment port; its pipe notices count on the image's owner lane. */
export function ownerAttachmentPort(owner: WorkerProcessOwner): OwnerAttachmentPort {
  const turns = ownerLaneTurns(owner);
  return new OwnerAttachmentPort(owner.attachments, () => turns.lane.announce());
}
export interface WorkerSpawnDescription {
  readonly data?: Record<string, unknown>;
  /** Describes descriptors without new references, as exec does. */
  readonly codec?: WorkerDescriptorCodec;
  /** The owner created the child. */
  spawned?(): void;
}
/**
 * One request is outstanding per owner lane. Every client over a lane in this realm shares one
 * id sequence and one queue, so concurrent page-root spawns wait their turn instead of failing
 * as busy. A guest image has one client and one blocking caller, so it never queues.
 */
interface OwnerLaneTurns {
  readonly lane: OwnerRequestLane;
  tail: Promise<unknown>;
}
const ownerLanes = new WeakMapConstructor<SharedArrayBuffer, OwnerLaneTurns>();
function ownerLaneTurns(owner: WorkerProcessOwner): OwnerLaneTurns {
  const existing = weakMapGet(ownerLanes, owner.lane);
  if (existing) return existing;
  const area = { lane: owner.lane, body: owner.body };
  const created = { lane: new OwnerRequestLane(area, owner.doorbell), tail: Promise.resolve() };
  weakMapSet(ownerLanes, owner.lane, created);
  return created;
}
/** A spawn read and described at call time, waiting for its turn on the owner lane. */
interface DescribedSpawn {
  readonly owner: WorkerProcessOwner;
  readonly turns: OwnerLaneTurns;
  readonly description: WorkerSpawnDescription | undefined;
  readonly plan: OwnerSpawnPlan;
  /** The request's encoded body, encoded at call time: an oversized request fails there. */
  readonly body: Uint8Array;
}
function ownerFaulted(fault: SharedArrayBuffer): boolean {
  return atomicsLoad(new Int32ArrayConstructor(fault), 0) !== 0;
}
export interface WorkerExecTransfer {
  data?: unknown;
  /** Describes descriptors without new references; the page retains the successor's own. */
  codec?: WorkerDescriptorCodec;
  /** Runs after the request is published. */
  commit?(): void;
}
export interface WorkerProcessClientOptions {
  transport: WorkerProcessTransport;
  descriptors: DescriptorTable;
  postMessage(message: WorkerProcessMessage): void;
  codec: WorkerDescriptorCodec;
  /** This image's process-owner channel; without one the image cannot spawn. */
  processOwner?: WorkerProcessOwner;
  /** Spawn descriptions: the executor's adapter data and the describing codec. */
  describeSpawn?(processKind: ProcessKind): WorkerSpawnDescription;
  /** Exec holds nothing of its own: the page stages the successor's descriptors. */
  prepareExec?(keptFds: readonly number[]): WorkerExecTransfer;
  registerRevocation?(hook: () => void): () => void;
  /** Synchronously freeze shared endpoint cursors after default signal death is selected.
   * A shared pipe publication registry supplies this hook without entering the guest worker.
   */
  revokeProcess?(pid: number, transport: WorkerProcessTransport): void;
  createPipe?(): readonly [Stream, Stream];
  allocateShared?(length: number): SharedArrayBuffer;
  onError?(error: unknown): void;
}
function snapshotSpawnRequest(
  request: SpawnRequest,
  job: number,
  jobLifetime: JobLifetime | undefined,
  cwd: string,
  cgroup?: string,
  validatedAttributes?: Pick<SpawnRequest, "pgroup" | "setsid">,
): SpawnRequest {
  const processKind = checkedProcessKind(request.processKind);
  const attributes =
    validatedAttributes ??
    checkedSpawnAttributes({
      processKind,
      pgroup: objectHasOwn(request, "pgroup") ? request.pgroup : undefined,
      setsid: objectHasOwn(request, "setsid") ? request.setsid : undefined,
    });
  return {
    executable: request.executable,
    processKind,
    argv: request.argv.slice(),
    env: { ...request.env },
    cwd,
    job,
    ...(jobLifetime === undefined ? {} : { jobLifetime }),
    fds: request.fds.map((binding) => ({ ...binding })),
    ...snapshotSpawnWorker(request.worker),
    ...(cgroup === undefined ? {} : { cgroup }),
    ...attributes,
  };
}
function readEligibleMembershipWord(
  entry: ReturnType<typeof workerProcessState>,
  rootPid: number,
  index: 0 | 1,
): number | undefined {
  if (entry.rootPid !== rootPid || !directoryMembershipEligible(entry)) return undefined;
  try {
    const value = controlLoad(entry.membership, index);
    return value !== 0 ? value : undefined;
  } catch (error) {
    if (!isCollectedProcess(error)) throw error;
    return undefined;
  }
}
/**
 * Everything selection and completion read, captured once when the client is created. Later
 * writes to `options`, to its transport object or to `signals` cannot redirect completion to
 * another process: the exit notice routes by a frozen copy of the transport's identity fields,
 * and the callbacks are bound to the options object they came from.
 */
interface CompletionContext {
  readonly pid: number;
  readonly logicalPid: number;
  readonly processKind: ProcessKind;
  readonly outcome: SignalTransport["outcome"];
  readonly requestedSignal: SignalTransport["requestedSignal"];
  /** Frozen identity fields that route the exit notice. */
  readonly transport: WorkerProcessTransport;
  /** The transport object this client was created with, adapter data included, for hooks. */
  readonly source: WorkerProcessTransport;
  readonly observation: ProcessObservationTransfer;
  /** `options.postMessage`, bound to the options object it came from. */
  readonly notify: (message: WorkerProcessMessage) => void;
  readonly revokeProcess?: (pid: number, transport: WorkerProcessTransport) => void;
}
function completionContext(
  options: WorkerProcessClientOptions,
  state: ReturnType<typeof workerProcessState>,
): CompletionContext {
  const live = options.transport;
  // Optional fields are read only as own properties, so no inherited getter runs here.
  const transport: WorkerProcessTransport = objectFreeze({
    kind: "directory",
    bootstrapClaim: objectHasOwn(live, "bootstrapClaim") ? live.bootstrapClaim : undefined,
    generation: live.generation,
    directory: live.directory,
    lifetime: live.lifetime,
    identity: live.identity,
    slot: live.slot,
    pid: live.pid,
    bindings: [],
    resources: [],
    cwd: live.cwd,
  });
  const post = options.postMessage;
  const revoke = options.revokeProcess;
  return objectFreeze({
    pid: state.pid,
    logicalPid: state.processIdentity.pid,
    processKind: state.processKind,
    outcome: state.signals.outcome,
    requestedSignal: state.signals.requestedSignal,
    transport,
    source: live,
    observation: objectFreeze({
      kind: "directory",
      directory: live.directory,
      slot: live.slot,
      pid: live.pid,
      lifetime: live.lifetime,
    }),
    notify: (message: WorkerProcessMessage) => reflectApply(post, options, [message]),
    revokeProcess: revoke
      ? (pid: number, target: WorkerProcessTransport) =>
          reflectApply(revoke, options, [pid, target])
      : undefined,
  });
}
/** An ordinary terminal outcome: an exit status, or the signal that ended the process. */
export interface WorkerExitRequest {
  readonly kind: "exited" | "signaled";
  readonly code: number;
}
function checkedExitRequest(request: WorkerExitRequest): Pick<ProcessExit, "kind" | "code"> {
  const { kind, code } = request;
  if (kind === "signaled") return { kind, code: checkedSignal(code) };
  if (kind !== "exited" || !Number.isSafeInteger(code))
    throw new ProcessError(ProcessErrno.INVAL, "invalid exit request");
  return { kind, code };
}
/** Synchronous guest-side process service; only notifications cross the message boundary. */
export class WorkerProcessClient {
  readonly processIdentity: LogicalProcessIdentity;
  readonly pid: number;
  readonly job: number;
  readonly signals: SignalTransport;
  readonly wake: Int32Array;
  readonly registerRevocation?: (pid: number, hook: () => void) => () => void;
  private readonly identities: ProcessIdentityAllocator;
  private readonly completion: CompletionContext;
  private readonly initialCwd: string;
  private readonly cgroup: string | undefined;
  private accesses?: Map<number, Int32Array>;
  private nextAccess = 1;
  /** Resolved at construction; a page root may attach its owner channel later. */
  private ownerLane?: OwnerLaneTurns;
  private ttyTransportCache?: OwnerTtyClientTransport;
  constructor(readonly options: WorkerProcessClientOptions) {
    if (options.processOwner) this.ownerLane = ownerLaneTurns(options.processOwner);
    const state = workerProcessState(options.transport);
    this.pid = state.pid;
    this.processIdentity = state.processIdentity;
    this.job = state.job;
    this.signals = state.signals;
    this.wake = state.wake;
    this.completion = completionContext(options, state);
    this.identities = new ProcessIdentityAllocator(options.transport.identity);
    this.initialCwd = checkedProcessCwd(options.transport.cwd);
    this.cgroup = checkedCgroup(ownCgroup(options.transport));
    if (options.registerRevocation)
      this.registerRevocation = (pid, hook) => {
        if (pid !== this.pid) throw new ProcessError(ProcessErrno.SRCH, "invalid process");
        return options.registerRevocation!(hook);
      };
    registerLocalSignalScope(this, (pid) => {
      if (pid !== this.completion.pid || this.completion.processKind !== "thread") return false;
      return hasLiveDirectoryLeader(
        this.completion.transport.directory,
        this.completion.logicalPid,
        this.completion.pid,
      );
    });
  }
  cwd(pid: number): string {
    this.admit();
    if (pid !== this.pid) throw new ProcessError(ProcessErrno.SRCH, "invalid querying process");
    // Recheck the captured incarnation as well as its terminal outcome.
    workerProcessState(this.options.transport);
    return this.initialCwd;
  }
  installBindings(): void {
    installWorkerBindings(this.options.transport, this.options.descriptors, this.options.codec);
    if (this.options.transport.generation > 1) {
      const fds: number[] = [];
      for (let index = 0; index < this.options.transport.bindings.length; index++)
        arrayAppend(fds, this.options.transport.bindings[index]!.fd);
      this.options.descriptors.closeUnlisted(fds);
    }
  }
  exec(pid: number, request: ExecRequest): SharedArrayBuffer {
    this.admitTransfer();
    if (workerProcessState(this.options.transport).processKind === "thread")
      throw new ProcessError(ProcessErrno.NOTSUP, "thread members cannot exec");
    if ("processKind" in request)
      throw new ProcessError(ProcessErrno.INVAL, "exec cannot select a process kind");
    if (pid !== this.pid) throw new ProcessError(ProcessErrno.SRCH, "invalid process");
    if (!this.options.prepareExec || !this.options.registerRevocation)
      throw new ProcessError(ProcessErrno.NOTSUP, "process does not support exec staging");
    const snapshot = snapshotSpawnRequest(
      { ...request, job: this.job },
      this.job,
      undefined,
      checkedProcessCwd(request.cwd),
    );
    const sources = this.spawnSources(snapshot);
    const completion = allocateSharedControl(EXEC_COMPLETION_BYTES);
    const references = new MapConstructor<OpenDescription, Map<number | undefined, number>>();
    let transfer: WorkerExecTransfer | undefined;
    let codec = this.options.codec;
    const staged: WorkerProcessTransport = {
      ...this.options.transport,
      generation: this.options.transport.generation + 1,
      cwd: snapshot.cwd,
      bindings: [],
      resources: [],
    };
    const handoff = commandExecTransfer(staged);
    let published = false;
    const keptFds: number[] = [];
    for (let index = 0; index < snapshot.fds.length; index++) {
      arrayAppend(keptFds, snapshot.fds[index]!.parent);
    }
    try {
      transfer = this.options.prepareExec(keptFds);
      codec = transfer.codec ?? codec;
      staged.data = transfer.data;
      this.exportBindings(staged, snapshot, sources, references, codec);
      this.admitTransfer();
      if (handoff && controlCas(handoff, 0, 0, staged.generation) !== 0)
        throw new ProcessError(ProcessErrno.NOTSUP, "an exec transfer is already pending");
      published = true;
      this.options.postMessage({
        type: "runtime-proc",
        operation: "exec",
        transport: staged,
        request: {
          executable: snapshot.executable,
          argv: snapshot.argv,
          env: snapshot.env,
          cwd: snapshot.cwd,
          fds: snapshot.fds,
        },
        completion,
      });
    } catch (error) {
      // Descriptions hold no references, so an unpublished request leaves nothing to undo.
      if (published && handoff)
        recordCommandTransferFailure(this.options.transport, staged.generation, error);
      throw error;
    }
    try {
      transfer?.commit?.();
    } catch (error) {
      recordCommandTransferFailure(this.options.transport, staged.generation, error);
      this.report(error);
    }
    return completion;
  }
  private exportBindings(
    transport: WorkerProcessTransport,
    request: SpawnRequest,
    sources: readonly Descriptor[],
    references: Map<OpenDescription, Map<number | undefined, number>>,
    codec: WorkerDescriptorCodec,
  ): void {
    for (let index = 0; index < sources.length; index++) {
      const source = sources[index]!;
      // Deduplicate by (OpenDescription, kernel slot access) so siblings with distinct kernel
      // rights export their own kernel slot while siblings with identical rights share one clone.
      const kfd = descriptorKernelFd(source);
      const variant = kfd !== undefined ? (descriptorSlotAccess(source) ?? kfd) : undefined;
      let byVariant = mapGet(references, source.description);
      if (!byVariant) {
        byVariant = new MapConstructor();
        mapSet(references, source.description, byVariant);
      }
      let reference = mapGet(byVariant, variant);
      if (reference === undefined) {
        reference = transport.resources.length;
        arrayAppend(transport.resources, codec.export(source, transport.pid));
        mapSet(byVariant, variant, reference);
      }
      arrayAppend(transport.bindings, {
        fd: request.fds[index]!.child,
        reference,
        rightsBase: source.rightsBase,
        rightsInheriting: source.rightsInheriting,
        ...(transport.generation > 1 && source.preopen !== undefined
          ? { preopen: source.preopen }
          : {}),
      });
    }
  }
  private admitTransfer(): void {
    this.admit();
    if (commandTransferFailed(this.options.transport.commandTransfer))
      throw new ProcessError(ProcessErrno.SRCH, "command transfer cleanup failed");
  }
  /**
   * The owner's own source check. Once an exec commit or a physical stop closes this image's
   * admission, the owner retires its port and drops any request on it without a reply.
   */
  private checkImage(admission: ControlCells): void {
    if (controlLoad(admission) !== this.options.transport.generation)
      throw new ProcessError(ProcessErrno.SRCH, "spawning image is no longer current");
  }
  private checkAlive(): void {
    if (readOutcome(this.signals.outcome))
      throw new ProcessError(ProcessErrno.SRCH, "process has exited");
  }
  private admit(): void {
    if (readOutcome(this.signals.outcome)) {
      this.retireAccesses();
      throw new ProcessError(ProcessErrno.SRCH, "process has exited");
    }
  }
  accessStart(pid: number, path: string, cwd: string): number {
    this.admit();
    if (pid !== this.pid) throw new ProcessError(ProcessErrno.SRCH, "invalid querying process");
    if (!path || path.includes("\0") || !cwd.startsWith("/") || cwd.includes("\0"))
      throw new ProcessError(ProcessErrno.INVAL, "invalid executable query");
    if (
      (this.accesses ? mapSize(this.accesses) : 0) >= MAX_ACCESS_REQUESTS ||
      this.nextAccess > 0x7fffffff
    )
      return -ProcessErrno.AGAIN;
    const id = this.nextAccess++,
      cells = new Int32ArrayConstructor(allocateSharedControl(8));
    mapSet((this.accesses ??= new MapConstructor()), id, cells);
    try {
      this.options.postMessage({
        type: "runtime-proc",
        operation: "access",
        transport: this.options.transport,
        request: { id, completion: typedArrayBuffer(cells) as SharedArrayBuffer },
        path,
        cwd,
      });
    } catch (error) {
      atomicsStore(cells, 0, 2);
      mapDelete(this.accesses, id);
      throw error;
    }
    return id;
  }
  private access(pid: number, id: number): Int32Array {
    this.admit();
    if (pid !== this.pid) throw new ProcessError(ProcessErrno.SRCH, "invalid querying process");
    const cells = this.accesses ? mapGet(this.accesses, id) : undefined;
    if (!cells || atomicsLoad(cells, 0) === 2) {
      if (this.accesses) mapDelete(this.accesses, id);
      throw new ProcessError(ProcessErrno.BADF, "unknown executable query");
    }
    return cells;
  }
  accessReady(pid: number, id: number): boolean {
    return atomicsLoad(this.access(pid, id), 0) === 1;
  }
  accessTake(pid: number, id: number): number {
    const cells = this.access(pid, id);
    if (atomicsLoad(cells, 0) === 0) return -ProcessErrno.AGAIN;
    atomicsStore(cells, 0, 2);
    mapDelete(this.accesses!, id);
    return atomicsLoad(cells, 1);
  }
  accessCancel(pid: number, id: number): number {
    const cells = this.access(pid, id);
    atomicsStore(cells, 0, 2);
    mapDelete(this.accesses!, id);
    this.options.postMessage({
      type: "runtime-proc",
      operation: "access-cancel",
      transport: this.options.transport,
      request: { id, completion: typedArrayBuffer(cells) as SharedArrayBuffer },
    });
    return 0;
  }
  private retireAccesses(): void {
    if (!this.accesses) return;
    mapForEach(this.accesses, (cells) => {
      atomicsStore(cells, 0, 2);
    });
    mapClear(this.accesses);
  }
  /** Blocking spawn for a caller that may wait on its process wake. */
  spawn(parentPid: number, request: SpawnRequest): number {
    try {
      const ticket = this.requestSpawn(parentPid, request);
      try {
        return this.awaitSpawn(ticket);
      } catch (error) {
        ticket.cancel();
        throw error;
      }
    } catch (error) {
      throw spawnError(error);
    }
  }
  /**
   * Spawn for a caller that must not block, such as a root client on the page. Spawns over one
   * owner lane run one at a time, in call order.
   */
  spawnAsync(parentPid: number, request: SpawnRequest): Promise<number> {
    let spawn: DescribedSpawn;
    try {
      // The request and its descriptors are read now; a queued turn only publishes.
      spawn = this.describeOwnerSpawn(parentPid, request);
    } catch (error) {
      return Promise.reject(spawnError(error));
    }
    const turn = spawn.turns.tail.then(() => this.spawnOnLane(spawn));
    spawn.turns.tail = turn.catch(() => {});
    return turn;
  }
  private async spawnOnLane(spawn: DescribedSpawn): Promise<number> {
    let ticket: OwnerSpawnTicket;
    try {
      ticket = this.publishSpawn(spawn);
    } catch (error) {
      throw spawnError(error);
    }
    try {
      for (;;) {
        const sequence = atomicsLoad(this.wake, 0);
        const result = ticket.poll();
        if (result !== undefined) return result;
        this.checkAlive();
        await atomicsWaitAsync(this.wake, 0, sequence).value;
      }
    } catch (error) {
      ticket.cancel();
      throw spawnError(error);
    }
  }
  private awaitSpawn(ticket: OwnerSpawnTicket): number {
    for (;;) {
      const sequence = atomicsLoad(this.wake, 0);
      const result = ticket.poll();
      if (result !== undefined) return result;
      this.checkAlive();
      atomicsWait(this.wake, 0, sequence);
    }
  }
  /**
   * Publish one spawn on this image's owner lane. The request describes descriptors and holds
   * nothing new: the owner retains the child's pipe ends and clones its kernel fds.
   */
  requestSpawn(parentPid: number, request: SpawnRequest): OwnerSpawnTicket {
    return this.publishSpawn(this.describeOwnerSpawn(parentPid, request));
  }
  private describeOwnerSpawn(parentPid: number, request: SpawnRequest): DescribedSpawn {
    const owner = this.options.processOwner;
    const turns = this.ownerTurns();
    if (!owner || !turns)
      throw new ProcessError(ProcessErrno.NOTSUP, "process has no process owner");
    const description = this.options.describeSpawn?.(checkedProcessKind(request.processKind));
    const plan = this.ownerRequest(parentPid, request, description);
    return { owner, turns, description, plan, body: encodeOwnerRequest(plan.request) };
  }
  private publishSpawn({
    owner,
    turns,
    description,
    plan,
    body,
  }: DescribedSpawn): OwnerSpawnTicket {
    if (ownerFaulted(owner.fault)) throw new ProcessError(29, "process owner has faulted");
    const admission = workerProcessState(this.options.transport).imageAdmission;
    this.checkImage(admission);
    const lane = turns.lane;
    // Every fallible step precedes the attachment: a failure never leaves one posted with no
    // publication or withdrawal behind it.
    lane.checkIdle();
    const attachment = plan.attachment;
    const attachments = attachment ? ownerAttachmentPort(owner) : undefined;
    const id = lane.publish(
      body,
      attachment ? (next) => attachments!.postAttach(next, attachment) : undefined,
    );
    const withdraw = () => {
      if (lane.cancel(id)) attachments?.postWithdrawn(id);
    };
    return {
      poll: () => {
        const result = lane.result(id);
        if (result === undefined) {
          if (ownerFaulted(owner.fault)) throw new ProcessError(29, "process owner has faulted");
          this.checkImage(admission);
          return undefined;
        }
        if (result < 0) throw new ProcessError(-result, "spawn refused");
        description?.spawned?.();
        return result;
      },
      cancel: withdraw,
    };
  }
  private ownerTurns(): OwnerLaneTurns | undefined {
    const owner = this.options.processOwner;
    if (!owner) return undefined;
    if (this.ownerLane?.lane.buffer !== owner.lane) this.ownerLane = ownerLaneTurns(owner);
    return this.ownerLane;
  }
  /** Validate locally and describe the request's descriptors for the owner. */
  ownerRequest(
    parentPid: number,
    request: SpawnRequest,
    description?: WorkerSpawnDescription,
  ): OwnerSpawnPlan {
    this.admitTransfer();
    if (parentPid !== this.pid)
      throw new ProcessError(ProcessErrno.SRCH, "invalid spawning process");
    const processKind = checkedProcessKind(request.processKind);
    if (!Number.isInteger(request.job) || request.job < -1)
      throw new ProcessError(ProcessErrno.INVAL, "invalid job selection");
    checkedJobLifetime(request.job, request.jobLifetime);
    const cwd = checkedProcessCwd(request.cwd);
    inheritedCgroup(this.cgroup, request, processKind);
    const attributes = checkedSpawnAttributes({
      processKind,
      pgroup: objectHasOwn(request, "pgroup") ? request.pgroup : undefined,
      setsid: objectHasOwn(request, "setsid") ? request.setsid : undefined,
    });
    const sources = this.spawnSources(request);
    const snapshot = snapshotSpawnRequest(
      { ...request, processKind },
      request.job,
      request.jobLifetime,
      cwd,
      checkedCgroup(ownCgroup(request)),
      attributes,
    );
    const described: WorkerProcessTransport = {
      ...this.options.transport,
      generation: 1,
      bindings: [],
      resources: [],
    };
    this.exportBindings(
      described,
      snapshot,
      sources,
      new MapConstructor<OpenDescription, Map<number | undefined, number>>(),
      description?.codec ?? this.options.codec,
    );
    const split = splitSpawnResources(described.resources, description?.data);
    return {
      request: {
        ...snapshot,
        processKind,
        bindings: described.bindings,
        resources: split.resources,
        launchData: split.launchData,
      },
      ...(split.attachment ? { attachment: split.attachment } : {}),
    };
  }
  private spawnSources(request: SpawnRequest): Descriptor[] {
    const fds = new SetConstructor<number>();
    const sources: Descriptor[] = [];
    for (let index = 0; index < request.fds.length; index++) {
      const binding = request.fds[index]!;
      if (
        !Number.isInteger(binding.child) ||
        binding.child < 0 ||
        binding.child > MAX_DESCRIPTOR ||
        !Number.isInteger(binding.parent) ||
        binding.parent < 0 ||
        binding.parent > MAX_DESCRIPTOR ||
        setHas(fds, binding.child)
      )
        throw new ProcessError(ProcessErrno.INVAL, "invalid descriptor binding");
      setAdd(fds, binding.child);
      const source = this.options.descriptors.get(binding.parent);
      if (!source) throw new ProcessError(ProcessErrno.BADF, "missing inherited descriptor");
      if (source.resource.kind === "socket" && descriptorKernelFd(source) === undefined)
        throw new ProcessError(ProcessErrno.NOTSUP, "socket inheritance is unsupported");
      arrayAppend(sources, source);
    }
    return sources;
  }
  private find(pid: number, retained = false) {
    try {
      const state = findDirectoryProcess(this.options.transport, pid);
      if (state && (retained || controlLoad(state.jobPending, 0) >= 0)) return state;
    } catch (error) {
      if (!isCollectedProcess(error)) throw error;
    }
    throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
  }
  private child(parentPid: number, pid: number) {
    let target: ReturnType<WorkerProcessClient["find"]>;
    try {
      target = this.find(pid, true);
    } catch {
      throw new ProcessError(ProcessErrno.CHILD, "not a retained child process");
    }
    if (
      parentPid !== this.pid ||
      target.parentPid !== this.pid ||
      controlLoad(target.jobPending, 0) < 0
    )
      throw new ProcessError(ProcessErrno.CHILD, "not a child process");
    return target;
  }
  /** Publish entry before guest execution, without a message round trip. */
  started(): boolean {
    const committed = markStarted(this.signals.outcome);
    if (committed) wakeWorkerProcess(this.options.transport);
    return committed;
  }
  startStatus(parentPid: number, pid: number): number {
    try {
      return startStatus(this.child(parentPid, pid).signals.outcome);
    } catch (error) {
      if (isCollectedProcess(error))
        throw new ProcessError(ProcessErrno.CHILD, "not a retained child process");
      throw error;
    }
  }
  spawnDiagnostic(parentPid: number, pid: number): string | null {
    this.cwd(parentPid);
    try {
      return readStartDiagnostic(this.child(parentPid, pid).signals.outcome);
    } catch (error) {
      if (isCollectedProcess(error))
        throw new ProcessError(ProcessErrno.CHILD, "not a retained child process");
      throw error;
    }
  }
  /** Readiness never consumes the exit or releases a zombie's storage. */
  childExited(parentPid: number, pid: number): boolean {
    const target = this.child(parentPid, pid);
    return controlLoad(target.confirmed) !== 0 && controlLoad(target.jobConfirmed) !== 0;
  }
  wait(parentPid: number, pid: number): ProcessExit | null {
    const target = this.child(parentPid, pid);
    if (!controlLoad(target.confirmed) || !controlLoad(target.jobConfirmed)) return null;
    const result = collectDirectoryProcess({
      directory: this.options.transport.directory,
      slot: target.slot,
      pid,
    });
    this.options.postMessage({
      type: "runtime-proc",
      operation: "reap-process",
      transport: this.options.transport,
    });
    return result;
  }
  private requireJob(callerPid: number, job: number) {
    this.admit();
    const group = findDirectoryJob(this.options.transport.directory, job);
    if (!group)
      throw new ProcessError(
        this.identities.hasJob(job) ? ProcessErrno.CHILD : ProcessErrno.SRCH,
        `unknown or collected job ${job}`,
      );
    try {
      if (
        callerPid === this.pid &&
        directoryControls(
          this.options.transport.directory,
          () => controlLoad(group.controlParent),
          callerPid,
        )
      )
        return group;
    } catch (error) {
      if (isCollectedProcess(error))
        throw new ProcessError(ProcessErrno.CHILD, `job ${job} has been collected`);
      throw error;
    }
    throw new ProcessError(63, `job ${job} is outside the caller's owner chain`);
  }
  private jobIsEmpty(group: ReturnType<typeof directoryJob>): boolean {
    try {
      const pending = controlLoad(group.pending);
      if (pending < 0)
        throw new ProcessError(ProcessErrno.CHILD, `job ${group.id} has been collected`);
      return pending === 0;
    } catch (error) {
      if (isCollectedProcess(error))
        throw new ProcessError(ProcessErrno.CHILD, `job ${group.id} has been collected`);
      throw error;
    }
  }
  jobEmpty(callerPid: number, job: number): boolean {
    return this.jobIsEmpty(this.requireJob(callerPid, job));
  }
  jobCleanupReady(callerPid: number, job: number): boolean {
    const group = this.requireJob(callerPid, job);
    const retired = controlLoad(group.retirement);
    if (retired < 0) throw new ProcessError(-retired, "job retirement failed");
    return this.jobIsEmpty(group) && retired === 1;
  }
  waitJob(callerPid: number, job: number): ProcessExit | null {
    const group = this.requireJob(callerPid, job);
    if (!this.jobIsEmpty(group)) return null;
    const result = collectDirectoryJob(this.options.transport.directory, group.slot, job);
    this.options.postMessage({
      type: "runtime-proc",
      operation: "reap-job",
      transport: this.options.transport,
      job,
    });
    return result;
  }
  jobOf(pid: number): number {
    return this.find(pid).job;
  }
  canSignal(callerPid: number, pid: number): boolean {
    if (callerPid !== this.pid) return false;
    this.checkAlive();
    const target = this.find(pid);
    return directoryControls(
      this.options.transport.directory,
      () => {
        // Keep the target incarnation captured even if another collector reuses its slot.
        controlLoad(target.controlParent);
        return target.pid;
      },
      callerPid,
    );
  }
  canSignalJob(callerPid: number, job: number): boolean {
    if (callerPid !== this.pid) return false;
    try {
      const group = this.requireJob(callerPid, job);
      return directoryControls(
        this.options.transport.directory,
        () => controlLoad(group.controlParent),
        this.pid,
        true,
      );
    } catch (error) {
      if (error instanceof ProcessError && error.errno === ProcessErrno.PERM) return false;
      throw error;
    }
  }
  canProbeJob(callerPid: number, job: number): boolean {
    if (callerPid !== this.pid) return false;
    this.checkAlive();
    return probeDirectoryJob(this.options.transport.directory, this.pid, job);
  }
  canSignalProcess(callerPid: number, processId: number): boolean {
    if (callerPid !== this.pid) return false;
    this.checkAlive();
    return probeDirectoryLogicalPid(
      this.options.transport.directory,
      callerPid,
      processId,
      this.options.transport.slot,
    );
  }
  kill(pid: number, signal: number): void {
    const sig = checkedKillSignal(signal);
    if (!this.canSignal(this.pid, pid))
      throw new ProcessError(ProcessErrno.PERM, "process is outside the caller's ancestry");
    if (sig === 0) return;
    const target = this.find(pid);
    if (this.isSameImage(target) || sig === Signal.SIGKILL) {
      this.deliverDirect(target, sig);
      return;
    }
    this.runOwnerBlocking(encodeOwnerKillPid(pid, sig), "signal refused");
  }
  async killAsync(pid: number, signal: number): Promise<void> {
    const sig = checkedKillSignal(signal);
    if (!this.canSignal(this.pid, pid))
      throw new ProcessError(ProcessErrno.PERM, "process is outside the caller's ancestry");
    if (sig === 0) return;
    const target = this.find(pid);
    if (this.isSameImage(target) || sig === Signal.SIGKILL) {
      this.deliverDirect(target, sig);
      return;
    }
    await this.runOwnerAsync(encodeOwnerKillPid(pid, sig), "signal refused");
  }
  killJob(job: number, signal: number): void {
    const sig = checkedKillSignal(signal);
    if (sig === 0) {
      if (!this.canProbeJob(this.pid, job))
        throw new ProcessError(ProcessErrno.PERM, "job is not owned by the caller");
      return;
    }
    if (!this.canSignalJob(this.pid, job))
      throw new ProcessError(ProcessErrno.PERM, "job is not owned by the caller");
    this.runOwnerBlocking(encodeOwnerKillJob(job, sig), "job signal refused");
  }
  async killJobAsync(job: number, signal: number): Promise<void> {
    const sig = checkedKillSignal(signal);
    if (sig === 0) {
      if (!this.canProbeJob(this.pid, job))
        throw new ProcessError(ProcessErrno.PERM, "job is not owned by the caller");
      return;
    }
    if (!this.canSignalJob(this.pid, job))
      throw new ProcessError(ProcessErrno.PERM, "job is not owned by the caller");
    await this.runOwnerAsync(encodeOwnerKillJob(job, sig), "job signal refused");
  }
  setpgid(callerPid: number, pid: number, pgid: number): number {
    this.admit();
    if (callerPid !== this.pid) throw new ProcessError(ProcessErrno.SRCH, "invalid process");
    if (!Number.isInteger(pid) || !Number.isInteger(pgid) || pid < 0 || pgid < 0)
      return -ProcessErrno.INVAL;
    return this.runOwnerResultBlocking(encodeOwnerSetpgid(pid, pgid));
  }
  setpgidAsync(callerPid: number, pid: number, pgid: number): Promise<number> {
    if (callerPid !== this.pid)
      return Promise.reject(new ProcessError(ProcessErrno.SRCH, "invalid process"));
    if (!Number.isInteger(pid) || !Number.isInteger(pgid) || pid < 0 || pgid < 0)
      return Promise.resolve(-ProcessErrno.INVAL);
    return this.runOwnerResultAsync(encodeOwnerSetpgid(pid, pgid));
  }
  setsid(callerPid: number): number {
    this.admit();
    if (callerPid !== this.pid) throw new ProcessError(ProcessErrno.SRCH, "invalid process");
    return this.runOwnerResultBlocking(encodeOwnerSetsid());
  }
  setsidAsync(callerPid: number): Promise<number> {
    if (callerPid !== this.pid)
      return Promise.reject(new ProcessError(ProcessErrno.SRCH, "invalid process"));
    return this.runOwnerResultAsync(encodeOwnerSetsid());
  }
  killGroup(callerPid: number, pgid: number, signal: number): number {
    this.admit();
    if (callerPid !== this.pid) throw new ProcessError(ProcessErrno.SRCH, "invalid process");
    const sig = checkedKillSignal(signal);
    if (!Number.isInteger(pgid) || pgid < 0) return -ProcessErrno.INVAL;
    return this.runOwnerResultBlocking(encodeOwnerKillGroup(pgid, sig));
  }
  killGroupAsync(callerPid: number, pgid: number, signal: number): Promise<number> {
    if (callerPid !== this.pid)
      return Promise.reject(new ProcessError(ProcessErrno.SRCH, "invalid process"));
    let sig: number;
    try {
      sig = checkedKillSignal(signal);
    } catch (error) {
      return Promise.reject(error);
    }
    if (!Number.isInteger(pgid) || pgid < 0) return Promise.resolve(-ProcessErrno.INVAL);
    return this.runOwnerResultAsync(encodeOwnerKillGroup(pgid, sig));
  }
  /** Reads the owner-written membership word coherently via the directory seqlock; 0 selects caller. */
  private membership(callerPid: number, pid: number, index: 0 | 1): number {
    this.admit();
    if (callerPid !== this.pid) throw new ProcessError(ProcessErrno.SRCH, "invalid process");
    if (!Number.isInteger(pid)) throw new ProcessError(ProcessErrno.INVAL, "invalid process id");
    if (pid < 0) {
      if (index === 1) throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
      throw new ProcessError(ProcessErrno.INVAL, "invalid process id");
    }
    const self = workerProcessState(this.options.transport);
    const directory = this.options.transport.directory;
    const owner = this.options.processOwner;
    const onRetry = () => {
      this.admit();
      if (owner && ownerFaulted(owner.fault))
        throw new ProcessError(29, "process owner has faulted");
    };
    const value = readDirectoryMembership(
      directory,
      () => this.sampleMembershipWord(directory, self, pid, index),
      onRetry,
    );
    if (value === undefined) throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
    return value;
  }
  private sampleMembershipWord(
    directory: SharedArrayBuffer,
    self: ReturnType<typeof workerProcessState>,
    pid: number,
    index: 0 | 1,
  ): number | undefined {
    if (pid === 0 || pid === this.processIdentity.pid) {
      if (!directoryMembershipEligible(self)) return undefined;
      const own = controlLoad(self.membership, index);
      return own !== 0 ? own : undefined;
    }
    const rows = directoryLogicalMembers(directory, pid);
    for (let row = 0; row < rows.length; row++) {
      const found = readEligibleMembershipWord(rows[row]!, self.rootPid, index);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  getpgid(callerPid: number, pid: number): number {
    return this.membership(callerPid, pid, 0);
  }
  getsid(callerPid: number, pid: number): number {
    return this.membership(callerPid, pid, 1);
  }
  /** True only when `target` names this exact image (never another thread sharing logical PID). */
  private isSameImage(target: { readonly slot: number; readonly pid: number }): boolean {
    return target.slot === this.options.transport.slot && target.pid === this.pid;
  }
  /** Direct self-delivery or direct single-PID SIGKILL to an already-identified target. */
  private deliverDirect(target: ReturnType<WorkerProcessClient["find"]>, signal: number): void {
    this.admit();
    const localSignal =
      target.processKind === "thread" &&
      hasLiveDirectoryLeader(
        this.options.transport.directory,
        target.processIdentity.pid,
        target.pid,
      );
    requestSignal(target.signals, signal, localSignal);
    settleDirectoryJobLifetimes(this.options.transport.directory);
    if (readOutcome(target.signals.outcome)?.kind === "signaled")
      this.options.revokeProcess?.(target.pid, this.options.transport);
    wakeWorkerProcess(this.options.transport);
    this.options.postMessage({
      type: "runtime-proc",
      operation: "signal",
      transport: this.options.transport,
      targets: [target.pid],
    });
  }
  private publishOwnerFrame(body: Uint8Array, failureMessage?: string): OwnerSpawnTicket {
    const owner = this.options.processOwner;
    const turns = this.ownerTurns();
    if (!owner || !turns)
      throw new ProcessError(ProcessErrno.NOTSUP, "process has no process owner");
    if (ownerFaulted(owner.fault)) throw new ProcessError(29, "process owner has faulted");
    const admission = workerProcessState(this.options.transport).imageAdmission;
    this.checkImage(admission);
    const lane = turns.lane;
    lane.checkIdle();
    const id = lane.publish(body);
    return {
      poll: () => {
        const result = lane.result(id);
        if (result === undefined) {
          if (ownerFaulted(owner.fault)) throw new ProcessError(29, "process owner has faulted");
          this.checkImage(admission);
          return undefined;
        }
        if (result < 0 && failureMessage !== undefined)
          throw new ProcessError(-result, failureMessage);
        return result;
      },
      cancel: () => {
        lane.cancel(id);
      },
    };
  }
  private runOwnerBlocking(body: Uint8Array, failureMessage?: string): number {
    this.admit();
    const ticket = this.publishOwnerFrame(body, failureMessage);
    try {
      return this.awaitSpawn(ticket);
    } catch (error) {
      ticket.cancel();
      throw error;
    }
  }
  private runOwnerResultBlocking(body: Uint8Array): number {
    return this.runOwnerBlocking(body);
  }
  private runOwnerAsync(body: Uint8Array, failureMessage?: string): Promise<number> {
    const turns = this.ownerTurns();
    if (!turns)
      return Promise.reject(new ProcessError(ProcessErrno.NOTSUP, "process has no process owner"));
    const turn = turns.tail.then(() => this.runOwnerOnLane(body, failureMessage));
    turns.tail = turn.catch(() => {});
    return turn;
  }
  private runOwnerResultAsync(body: Uint8Array): Promise<number> {
    return this.runOwnerAsync(body);
  }
  private async runOwnerOnLane(body: Uint8Array, failureMessage?: string): Promise<number> {
    this.admit();
    const ticket = this.publishOwnerFrame(body, failureMessage);
    try {
      for (;;) {
        const sequence = atomicsLoad(this.wake, 0);
        const result = ticket.poll();
        if (result !== undefined) return result;
        this.checkAlive();
        await atomicsWaitAsync(this.wake, 0, sequence).value;
      }
    } catch (error) {
      ticket.cancel();
      throw error;
    }
  }
  defaultSignal(pid: number, signal: number): void {
    if (pid !== this.completion.pid)
      throw new ProcessError(ProcessErrno.SRCH, "invalid default signal process");
    checkedSignal(signal);
    this.complete(() => this.defaultSignalWinner(signal));
  }
  /** Null when the signal's default action leaves an unsettled, unkilled process running. */
  private defaultSignalWinner(signal: number): ProcessExit | null {
    const { outcome, requestedSignal, transport, logicalPid, pid, processKind } = this.completion;
    const settled = readOutcome(outcome);
    const killed = controlLoad(requestedSignal, 0) === 9;
    if (!settled && !killed && !defaultSignalTerminates(signal)) return null;
    const localSignal =
      processKind === "thread" && hasLiveDirectoryLeader(transport.directory, logicalPid, pid);
    return claimOutcome(
      outcome,
      {
        kind: "signaled",
        code: controlLoad(requestedSignal, 0) === 9 ? 9 : signal,
      },
      undefined,
      undefined,
      localSignal,
    );
  }
  /** @internal Bootstrap already authenticated this immutable outcome before bookkeeping. */
  completeSelectedOutcome(winner: ProcessExit): boolean {
    const {
      pid,
      logicalPid,
      processKind,
      outcome,
      requestedSignal,
      transport,
      source,
      revokeProcess,
    } = this.completion;
    try {
      // These captured controls can be collected after the caller selected its winner.
      // Keep callback errors outside this catch, even when they use the same errno.
      readOutcome(outcome);
      controlLoad(requestedSignal, 0);
    } catch (error) {
      if (!isCollectedProcess(error) || !isInstance(outcome, OutcomeCell) || outcome.valid())
        throw error;
      this.retireAccesses();
      return false;
    }
    const siblings =
      winner.kind === "signaled"
        ? terminateDirectorySiblings(transport, logicalPid, processKind, winner.code)
        : [];
    settleDirectoryJobLifetimes(transport.directory);
    this.retireAccesses();
    if (winner.kind !== "signaled" || !revokeProcess) {
      this.announceExit();
      return true;
    }
    // A failing revocation hook still propagates, but only after the exit is announced. When the
    // notice fails too, both failures propagate together.
    const revocation = this.revokeTargets(revokeProcess, pid, siblings, source);
    if (!revocation) {
      this.announceExit();
      return true;
    }
    try {
      this.announceExit();
    } catch (error) {
      throw new ExitCompletionError(revocation.error, error);
    }
    throw revocation.error;
  }
  private revokeTargets(
    revokeProcess: (pid: number, transport: WorkerProcessTransport) => void,
    pid: number,
    siblings: readonly number[],
    source: WorkerProcessTransport,
  ): { readonly error: unknown } | undefined {
    let first: { readonly error: unknown } | undefined;
    try {
      revokeProcess(pid, source);
    } catch (error) {
      first = { error };
    }
    for (let index = 0; index < siblings.length; index++) {
      try {
        revokeProcess(siblings[index]!, source);
      } catch (error) {
        if (!first) first = { error };
      }
    }
    return first;
  }
  private announceExit(): void {
    const { pid, transport, notify } = this.completion;
    wakeWorkerProcess(transport);
    settleDirectoryJobLifetimes(transport.directory);
    notify({ type: "runtime-proc", operation: "exit", transport, targets: [pid] });
  }
  /**
   * Select this process's ordinary terminal outcome, an exit status or a terminating signal, and
   * complete its bookkeeping. Returns the outcome that won, which is an earlier winner such as
   * SIGKILL when one was already selected. Once an outcome is published the parent may reap and
   * collect this incarnation at any point, even inside the selecting claim. While the
   * incarnation's observation is still live, this returns its selected outcome and sends nothing
   * for the slot's next occupant. After native return it keeps the collection error. Callback
   * failures propagate, whatever their errno.
   */
  exit(request: WorkerExitRequest): ProcessExit {
    const result = checkedExitRequest(request);
    return this.complete(() => {
      const { outcome, transport, logicalPid, pid, processKind } = this.completion;
      const localSignal =
        result.kind === "signaled" &&
        processKind === "thread" &&
        hasLiveDirectoryLeader(transport.directory, logicalPid, pid);
      return claimOutcome(outcome, result, undefined, undefined, localSignal);
    })!;
  }
  /**
   * The one completion path behind `exit` and `defaultSignal`. Only selection runs inside the
   * collection recovery; completion callbacks stay outside it.
   */
  private complete(select: () => ProcessExit | null): ProcessExit | null {
    let winner: ProcessExit | null;
    try {
      winner = select();
    } catch (error) {
      const selected = this.collectedOutcome(error);
      this.retireAccesses();
      return selected;
    }
    if (winner) this.completeSelectedOutcome(winner);
    return winner;
  }
  /**
   * The selected outcome of this collected incarnation, or the original error when it is not
   * that. The observation lifetime is the boundary: it outlives logical collection, so a parent
   * that selected and reaped first still leaves the result readable, and it ends at native
   * return, after which the slot may hold another process.
   */
  private collectedOutcome(error: unknown): ProcessExit {
    const { outcome, observation } = this.completion;
    if (!isCollectedProcess(error) || !isInstance(outcome, OutcomeCell) || outcome.valid())
      throw error;
    // Capturing the observer only on this path costs ordinary clients nothing.
    let observed: ProcessObservation;
    try {
      observed = captureProcessObserver(observation).read();
    } catch {
      throw error;
    }
    if (observed.kind !== "selected") throw error;
    return observed.result;
  }
  createPipe(): readonly [Stream, Stream] {
    if (!this.options.createPipe) throw new ProcessError(58, "worker pipe factory is unavailable");
    return this.options.createPipe();
  }
  ttyTransport(): OwnerTtyClientTransport {
    if (this.ttyTransportCache) return this.ttyTransportCache;
    const tableBuffer = workerProcessTtyTable(this.options.transport);
    this.ttyTransportCache = createWorkerTtyClientTransport(
      tableBuffer,
      () => {
        const owner = this.options.processOwner;
        const turns = this.ownerTurns();
        if (!owner || !turns)
          throw new ProcessError(ProcessErrno.NOTSUP, "process has no process owner");
        return {
          owner,
          lane: turns.lane,
          admission: workerProcessState(this.options.transport).imageAdmission,
          generation: this.options.transport.generation,
          wake: this.wake,
          signals: this.signals,
          checkAlive: () => this.checkAlive(),
        };
      },
      this.options.allocateShared,
    );
    return this.ttyTransportCache;
  }
  private admitTty(callerPid: number): OwnerTtyClientTransport {
    this.admit();
    if (callerPid !== this.pid) throw new ProcessError(ProcessErrno.SRCH, "invalid process");
    return this.ttyTransport();
  }
  ttyOpenpt(callerPid: number, flags: number): TtyEndpoint {
    return this.admitTty(callerPid).openpt(flags);
  }
  ttyOpenPeer(callerPid: number, masterEndpointId: number, flags: number): TtyEndpoint {
    return this.admitTty(callerPid).openPeer(masterEndpointId, flags);
  }
  ttyOpenDevice(callerPid: number, device: TtyDeviceIdentity, flags: number): TtyEndpoint {
    return openWorkerTtyDevice(this.admitTty(callerPid), device, flags);
  }
  private report(error: unknown): void {
    try {
      this.options.onError?.(error);
    } catch {
      /* Diagnostics never own cleanup. */
    }
  }
}

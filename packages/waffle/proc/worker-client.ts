import {
  commandExecTransfer,
  commandTransferFailed,
  initializeCommandExec,
  recordCommandTransferFailure,
} from "./command-transfer.js";
import { captureNativeReturn } from "./observation.js";
import { EXEC_COMPLETION_BYTES } from "./exec.js";
import type { PipePublicationRegistryHandle } from "./pipes.js";
import { allocateSharedControl } from "../memory/control.ts";
import {
  arrayAppend,
  Int32ArrayConstructor,
  isSharedArrayBuffer,
  isInstance,
  Uint32ArrayConstructor,
  atomicsLoad,
  atomicsStore,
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
} from "./intrinsics.ts";
import { spawnError, startFailure } from "./start-failure.js";
import { describeStartError } from "./start-diagnostic.ts";
import { MAX_ACCESS_REQUESTS } from "./access.js";
import { controlCas, controlLoad, controlStore, controlWait } from "./control.js";
import { OwnerRequest, OwnerRequestLane, OwnerSpawnFlags } from "./owner/request.js";
import { serveGroupRequest } from "./owner/groups.js";
import {
  createDirectory,
  beginDirectoryAdmission,
  directoryState,
  findDirectoryProcess,
  directoryLogicalMembers,
  directorySlots,
  directoryJob,
  findDirectoryJob,
  probeDirectoryJob,
  probeDirectoryLogicalPid,
  directoryControls,
  isCollectedProcess,
  reserveDirectoryProcess,
  confirmDirectoryProcess,
  collectDirectoryProcess,
  collectDirectoryJob,
  wakeDirectory,
  checkDirectoryJobAdmission,
  settleDirectoryJobLifetimes,
} from "./directory.js";
import {
  DescriptorTable,
  MAX_DESCRIPTOR,
  OpenDescription,
  type Descriptor,
  type Resource,
  type Stream,
} from "../core/descriptors.js";
import { ProcessIdentityAllocator } from "./identity.js";
import {
  claimOutcome,
  readOutcome,
  markStarted,
  startStatus,
  readStartDiagnostic,
  OutcomeCell,
} from "./outcome.js";
import { defaultSignalTerminates, requestSignal, type SignalTransport } from "./signals.js";
import {
  ProcessErrno,
  ProcessError,
  checkedSignal,
  checkedKillSignal,
  checkedJobLifetime,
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

export { MAX_ACCESS_REQUESTS } from "./access.js";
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
  /** Host adapter context, such as an independently reserved filesystem identity. */
  data?: unknown;
}
/** Read only after awaited root adoption, or from a broker-produced child request. */
export function workerProcessPipeRegistry(
  transport: WorkerProcessTransport,
): PipePublicationRegistryHandle {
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
      operation: "spawn";
      transport: WorkerProcessTransport;
      request: SpawnRequest;
    }
  | {
      type: "runtime-proc";
      operation: "signal" | "exit";
      transport: WorkerProcessTransport;
      targets: number[];
    }
  | { type: "runtime-proc"; operation: "pipe"; transport: WorkerProcessTransport; handle: unknown }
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
    }
  | {
      /** One synchronous owner turn; see proc/owner/request.ts. */
      type: "runtime-proc";
      operation: "request";
      transport: WorkerProcessTransport;
      lane: SharedArrayBuffer;
      id: number;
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
  };
  if (!transport.commandTransfer) return reserved;
  const scoped = { ...reserved, commandTransfer: transport.commandTransfer };
  initializeCommandExec(scoped);
  return scoped;
}
export function workerProcessDirectoryId(transport: WorkerProcessTransport): string {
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

export interface WorkerSpawnTransfer {
  data?: unknown;
  codec?: WorkerDescriptorCodec;
  /** Commit runs after the request is published, while a filesystem admission fence is held. */
  commit?(): void;
  /** Cancel synchronous reservations without releasing the admission fence. */
  cancel?(): void;
  /** Release the fence only after publication or failed-reservation confirmation. */
  release?(): void;
}
export interface WorkerProcessClientOptions {
  transport: WorkerProcessTransport;
  descriptors: DescriptorTable;
  postMessage(message: WorkerProcessMessage): void;
  codec: WorkerDescriptorCodec;
  beginSpawnTransfer?(): () => void;
  prepareSpawn?(
    pid: number,
    cleanupFailed?: (error: unknown) => void,
    processKind?: ProcessKind,
  ): WorkerSpawnTransfer;
  prepareExec?(
    pid: number,
    cleanupFailed?: (error: unknown) => void,
    keptFds?: readonly number[],
  ): WorkerSpawnTransfer;
  registerRevocation?(hook: () => void): () => void;
  /** Synchronously freeze shared endpoint cursors after default signal death is selected.
   * A shared pipe publication registry supplies this hook without entering the guest worker.
   */
  revokeProcess?(pid: number, transport: WorkerProcessTransport): void;
  createPipe?(): readonly [Stream, Stream];
  createPty?(cols: number, rows: number): readonly [Stream, Stream];
  onError?(error: unknown): void;
  /**
   * A guest Worker blocks on the process wake while the page owner serves its request lane.
   * A client in the owner's own realm never blocks: it runs the owner's turn directly.
   */
  blocking?: boolean;
}
function snapshotSpawnRequest(
  request: SpawnRequest,
  job: number,
  jobLifetime: JobLifetime | undefined,
  cwd: string,
): SpawnRequest {
  return {
    executable: request.executable,
    processKind: checkedProcessKind(request.processKind),
    argv: request.argv.slice(),
    env: { ...request.env },
    cwd,
    job,
    ...(jobLifetime === undefined ? {} : { jobLifetime }),
    fds: request.fds.map((binding) => ({ ...binding })),
    ...snapshotSpawnWorker(request.worker),
    ...checkedSpawnAttributes(request),
  };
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
  private readonly initialCwd: string;
  private accesses?: Map<number, Int32Array>;
  private nextAccess = 1;
  private lane?: OwnerRequestLane;
  constructor(readonly options: WorkerProcessClientOptions) {
    const state = workerProcessState(options.transport);
    this.pid = state.pid;
    this.processIdentity = state.processIdentity;
    this.job = state.job;
    this.signals = state.signals;
    this.wake = state.wake;
    this.identities = new ProcessIdentityAllocator(options.transport.identity);
    this.initialCwd = checkedProcessCwd(options.transport.cwd);
    if (options.registerRevocation)
      this.registerRevocation = (pid, hook) => {
        if (pid !== this.pid) throw new ProcessError(ProcessErrno.SRCH, "invalid process");
        return options.registerRevocation!(hook);
      };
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
    const references = new MapConstructor<OpenDescription, number>();
    let transfer: WorkerSpawnTransfer | undefined;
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
      transfer = this.options.prepareExec(
        pid,
        (error) =>
          recordCommandTransferFailure(this.options.transport, "exec", staged.generation, error),
        keptFds,
      );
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
      try {
        if (!published || !handoff)
          this.rollbackTransfer(codec, staged.resources, transfer, "exec", staged.generation);
        else recordCommandTransferFailure(this.options.transport, "exec", staged.generation, error);
      } finally {
        transfer?.release?.();
      }
      throw error;
    }
    try {
      transfer?.commit?.();
    } catch (error) {
      recordCommandTransferFailure(this.options.transport, "exec", staged.generation, error);
      this.report(error);
    }
    try {
      transfer?.release?.();
    } catch (error) {
      recordCommandTransferFailure(this.options.transport, "exec", staged.generation, error);
      this.report(error);
    }
    return completion;
  }
  private exportBindings(
    transport: WorkerProcessTransport,
    request: SpawnRequest,
    sources: readonly Descriptor[],
    references: Map<OpenDescription, number>,
    codec: WorkerDescriptorCodec,
  ): void {
    for (let index = 0; index < sources.length; index++) {
      const source = sources[index]!;
      let reference = mapGet(references, source.description);
      if (reference === undefined) {
        reference = transport.resources.length;
        arrayAppend(transport.resources, codec.export(source, transport.pid));
        mapSet(references, source.description, reference);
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
  spawn(parentPid: number, request: SpawnRequest): number {
    try {
      return this.reserveSpawn(parentPid, request);
    } catch (error) {
      throw spawnError(error);
    }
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
      if (source.resource.kind === "socket")
        throw new ProcessError(ProcessErrno.NOTSUP, "socket inheritance is unsupported");
      arrayAppend(sources, source);
    }
    return sources;
  }
  private reserveSpawn(parentPid: number, request: SpawnRequest): number {
    // A collected caller has no authority even to stamp this shared directory.
    this.admitTransfer();
    if (parentPid !== this.pid)
      throw new ProcessError(ProcessErrno.SRCH, "invalid spawning process");
    const endTransfer = this.options.beginSpawnTransfer?.();
    let release: (() => void) | undefined;
    try {
      release = beginDirectoryAdmission(this.options.transport.directory);
      return this.reserveSpawnIntent(parentPid, request);
    } finally {
      try {
        release?.();
      } finally {
        endTransfer?.();
      }
    }
  }
  private reserveSpawnIntent(parentPid: number, request: SpawnRequest): number {
    this.admit();
    const processKind = checkedProcessKind(request.processKind);
    checkedSpawnAttributes({ ...request, processKind });
    const checkImage = () => {
      const state = workerProcessState(this.options.transport);
      if (
        processKind === "thread" &&
        controlLoad(state.imageAdmission) !== this.options.transport.generation
      )
        throw new ProcessError(ProcessErrno.SRCH, "spawning image is no longer current");
    };
    checkImage();
    const selector = request.job;
    const requestedLifetime = request.jobLifetime;
    const jobLifetime = checkedJobLifetime(selector, requestedLifetime);
    const cwd = checkedProcessCwd(request.cwd);
    if (parentPid !== this.pid)
      throw new ProcessError(ProcessErrno.SRCH, "invalid spawning process");
    const sources: Descriptor[] = this.spawnSources(request);
    if (!Number.isInteger(selector) || selector < -1)
      throw new ProcessError(ProcessErrno.INVAL, "invalid job selection");
    const job = selector > 0 ? selector : this.identities.job();
    const existingJob = findDirectoryJob(this.options.transport.directory, job);
    if (selector > 0 && !existingJob)
      throw new ProcessError(
        this.identities.hasJob(job) ? ProcessErrno.CHILD : ProcessErrno.SRCH,
        "unknown or collected job",
      );
    const pid = this.identities.pid();
    const references = new MapConstructor<OpenDescription, number>();
    let child: WorkerProcessTransport | undefined;
    let transfer: WorkerSpawnTransfer | undefined;
    let codec = this.options.codec;
    let publishing = false;
    try {
      // Acquire the host admission fence before touching shared membership. Fatal
      // teardown must not stop this worker with an anonymous outstanding reservation.
      transfer = this.options.prepareSpawn?.(
        pid,
        (error) => recordCommandTransferFailure(this.options.transport, "spawn", pid, error),
        processKind,
      );
      codec = transfer?.codec ?? codec;
      child = reserveRecord(
        this.options.transport,
        pid,
        this.pid,
        job,
        existingJob?.ownerPid ?? this.pid,
        existingJob?.slot,
        selector === 0,
        jobLifetime,
        cwd,
        processKind,
      );
      child.data = transfer?.data;
      this.exportBindings(child, request, sources, references, codec);
      // The worker may immediately mutate the original request or close its source fds.
      const snapshot = snapshotSpawnRequest(
        { ...request, processKind },
        selector,
        requestedLifetime,
        cwd,
      );
      this.admit();
      checkImage();
      const group = directoryJob(child.directory, workerProcessState(child).jobSlot);
      checkDirectoryJobAdmission(child.directory, group);
      // The page owner fixes membership and makes the child a group-signal target before
      // this spawn can return its pid. Worker launch stays asynchronous.
      this.reserveMembership(child, snapshot);
      publishing = true;
      this.options.postMessage({
        type: "runtime-proc",
        operation: "spawn",
        transport: child,
        request: snapshot,
      });
    } catch (error) {
      if (publishing) {
        recordCommandTransferFailure(this.options.transport, "spawn", pid, error);
        this.releaseUncertainSpawn(transfer);
      } else this.rollbackSpawn(pid, child, transfer, codec, error);
      throw error;
    }
    // Publication transferred ownership. Never discard published resources if a host
    // commit fails; release the admission fence after the complete handoff either way.
    try {
      transfer?.commit?.();
    } catch (error) {
      recordCommandTransferFailure(this.options.transport, "spawn", pid, error);
      this.report(error);
    } finally {
      try {
        transfer?.release?.();
      } catch (error) {
        recordCommandTransferFailure(this.options.transport, "spawn", pid, error);
        this.report(error);
      }
    }
    return pid;
  }
  private reserveMembership(child: WorkerProcessTransport, request: SpawnRequest): void {
    let flags = 0;
    if (request.pgroup !== undefined) flags |= OwnerSpawnFlags.SETPGROUP;
    if (request.setsid) flags |= OwnerSpawnFlags.SETSID;
    const result = this.ownerRequest(OwnerRequest.SPAWN, [
      child.slot,
      child.pid,
      flags,
      request.pgroup ?? 0,
    ]);
    if (result < 0) throw new ProcessError(-result, "spawn membership was refused");
  }
  /**
   * One request to the page owner, answered within one owner turn. A Worker waits on the
   * process wake, which signal publication also notifies, so a fatal signal ends the wait.
   */
  private ownerRequest(opcode: number, args: readonly number[]): number {
    if (!this.options.blocking)
      return serveGroupRequest(this.options.transport, { id: 0, opcode, args }, (targets, signal) =>
        this.deliver(targets, signal, true),
      );
    const lane = (this.lane ??= new OwnerRequestLane());
    const id = lane.publish(opcode, args);
    try {
      if (lane.armed()) lane.ring();
      else
        this.options.postMessage({
          type: "runtime-proc",
          operation: "request",
          transport: this.options.transport,
          lane: lane.buffer,
          id,
        });
    } catch (error) {
      lane.cancel(id);
      throw error;
    }
    for (;;) {
      const sequence = atomicsLoad(this.wake, 0);
      const result = lane.result(id);
      if (result !== undefined) return result;
      // A lost cancellation means the owner claimed it and finishes without yielding.
      if (readOutcome(this.signals.outcome) && lane.cancel(id))
        throw new ProcessError(ProcessErrno.SRCH, "process has exited");
      controlWait(this.wake, 0, sequence);
    }
  }
  /** POSIX setpgid(pid, pgid); zero selects the caller. */
  setpgid(callerPid: number, pid: number, pgid: number): number {
    this.admit();
    if (callerPid !== this.pid) throw new ProcessError(ProcessErrno.SRCH, "invalid process");
    return this.ownerRequest(OwnerRequest.SETPGID, [pid, pgid]);
  }
  setsid(callerPid: number): number {
    this.admit();
    if (callerPid !== this.pid) throw new ProcessError(ProcessErrno.SRCH, "invalid process");
    return this.ownerRequest(OwnerRequest.SETSID, []);
  }
  /** kill(-pgid, signal); pgid zero is the caller's own group. */
  killGroup(callerPid: number, pgid: number, signal: number): number {
    this.admit();
    if (callerPid !== this.pid) throw new ProcessError(ProcessErrno.SRCH, "invalid process");
    return this.ownerRequest(OwnerRequest.KILL_GROUP, [pgid, checkedKillSignal(signal)]);
  }
  /** Reads the owner-written membership word; zero selects the caller. */
  private membership(callerPid: number, pid: number, index: 0 | 1): number {
    this.admit();
    if (callerPid !== this.pid) throw new ProcessError(ProcessErrno.SRCH, "invalid process");
    if (pid < 0) throw new ProcessError(ProcessErrno.INVAL, "invalid process id");
    if (pid === 0 || pid === this.processIdentity.pid)
      return controlLoad(workerProcessState(this.options.transport).membership, index);
    const rows = directoryLogicalMembers(this.options.transport.directory, pid);
    for (let row = 0; row < rows.length; row++) {
      try {
        const value = controlLoad(rows[row]!.membership, index);
        if (value !== 0) return value;
      } catch (error) {
        if (!isCollectedProcess(error)) throw error;
      }
    }
    throw new ProcessError(ProcessErrno.SRCH, `unknown process ${pid}`);
  }
  getpgid(callerPid: number, pid: number): number {
    return this.membership(callerPid, pid, 0);
  }
  getsid(callerPid: number, pid: number): number {
    return this.membership(callerPid, pid, 1);
  }
  private releaseUncertainSpawn(transfer: WorkerSpawnTransfer | undefined): void {
    try {
      transfer?.release?.();
    } catch (error) {
      this.report(error);
    }
  }
  private rollbackTransfer(
    codec: WorkerDescriptorCodec,
    resources: readonly unknown[],
    transfer: WorkerSpawnTransfer | undefined,
    kind: "spawn" | "exec",
    target: number,
  ): boolean {
    let cleaned = true;
    const fail = (error: unknown) => {
      cleaned = false;
      recordCommandTransferFailure(this.options.transport, kind, target, error);
      this.report(error);
    };
    for (let index = 0; index < resources.length; index++) {
      try {
        codec.discard(resources[index]);
      } catch (error) {
        fail(error);
      }
    }
    try {
      transfer?.cancel?.();
    } catch (error) {
      fail(error);
    }
    return cleaned;
  }

  private rollbackSpawn(
    pid: number,
    child: WorkerProcessTransport | undefined,
    transfer: WorkerSpawnTransfer | undefined,
    codec: WorkerDescriptorCodec,
    error: unknown,
  ): void {
    let cleaned = true;
    let state: ReturnType<typeof workerProcessState> | undefined;
    try {
      if (child) {
        state = workerProcessState(child);
        claimOutcome(
          state.signals.outcome,
          startFailure(error),
          undefined,
          describeStartError(error),
        );
      }
      cleaned = this.rollbackTransfer(codec, child?.resources ?? [], transfer, "spawn", pid);
      if (child && state && cleaned) {
        captureNativeReturn(child)();
        controlStore(state.confirmed, 0, 1);
        confirmWorkerProcessJob(child);
      }
    } finally {
      transfer?.release?.();
    }
    if (child && state && cleaned) {
      // Confirmation may orphan-collect this child when its parent died during export.
      // Keep its independently captured job authority, not a fresh process-row lookup.
      try {
        collectDirectoryProcess(child);
      } catch (cleanupError) {
        if (!isCollectedProcess(cleanupError)) throw cleanupError;
      }
      // A reentrant exporter may have admitted another member; a release callback may
      // instead have collected/reused the job. Never adopt that replacement's identity.
      try {
        if (controlLoad(state.jobPending) === 0)
          collectDirectoryJob(child.directory, state.jobSlot, state.job);
      } catch (cleanupError) {
        if (!isCollectedProcess(cleanupError)) throw cleanupError;
      }
    }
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
    this.deliver([this.find(pid)], sig);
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
    const directory = this.options.transport.directory;
    const slots = directorySlots(directory);
    const targets: ReturnType<typeof directoryState>[] = [];
    // Do not hand private process records to Array.from, filter, or an iterator that a
    // guest can replace after this module captured its own host intrinsics.
    for (let index = 0; index < slots.length; index++) {
      const slot = slots[index]!;
      try {
        const state = directoryState(this.options.transport, slot);
        if (state.job === job) arrayAppend(targets, state);
      } catch (error) {
        if (!isCollectedProcess(error)) throw error;
      }
    }
    this.deliver(targets, sig, true);
  }
  private deliver(
    targets: readonly { slot: number; pid: number; parentPid: number; signals: SignalTransport }[],
    signal: number,
    collective = false,
  ): void {
    this.admit();
    for (let index = 0; index < targets.length; index++) {
      const target = targets[index]!;
      try {
        requestSignal(target.signals, signal);
      } catch (error) {
        if (!collective || !isCollectedProcess(error)) throw error;
      }
    }
    settleDirectoryJobLifetimes(this.options.transport.directory);
    // Select every target before resource callbacks, then freeze all canonical cursors before
    // returning to the guest. A concurrently collected member cannot stop the remaining job.
    for (let index = 0; index < targets.length; index++) {
      const target = targets[index]!;
      try {
        if (readOutcome(target.signals.outcome)?.kind === "signaled")
          this.options.revokeProcess?.(target.pid, this.options.transport);
      } catch (error) {
        if (!collective || !isCollectedProcess(error)) throw error;
      }
    }
    // Every member and parent observes this one directory-wide sequence, not slot-local wakes.
    wakeWorkerProcess(this.options.transport);
    const pids: number[] = [];
    for (let index = 0; index < targets.length; index++) pids[index] = targets[index]!.pid;
    this.options.postMessage({
      type: "runtime-proc",
      operation: "signal",
      transport: this.options.transport,
      targets: pids,
    });
  }
  defaultSignal(pid: number, signal: number): void {
    if (pid !== this.pid)
      throw new ProcessError(ProcessErrno.SRCH, "invalid default signal process");
    checkedSignal(signal);
    const settled = readOutcome(this.signals.outcome);
    const killed = controlLoad(this.signals.requestedSignal, 0) === 9;
    if (!settled && !killed && !defaultSignalTerminates(signal)) return;
    const winner = claimOutcome(this.signals.outcome, {
      kind: "signaled",
      code: controlLoad(this.signals.requestedSignal, 0) === 9 ? 9 : signal,
    });
    this.completeSelectedOutcome(winner);
  }
  /** @internal Bootstrap already authenticated this immutable outcome before bookkeeping. */
  completeSelectedOutcome(winner: ProcessExit): boolean {
    try {
      // These captured controls can be collected after the caller selected its winner.
      // Keep callback errors outside this catch, even when they use the same errno.
      readOutcome(this.signals.outcome);
      controlLoad(this.signals.requestedSignal, 0);
    } catch (error) {
      if (
        !isCollectedProcess(error) ||
        !isInstance(this.signals.outcome, OutcomeCell) ||
        this.signals.outcome.valid()
      )
        throw error;
      this.retireAccesses();
      return false;
    }
    settleDirectoryJobLifetimes(this.options.transport.directory);
    this.retireAccesses();
    if (winner.kind === "signaled") this.options.revokeProcess?.(this.pid, this.options.transport);
    wakeWorkerProcess(this.options.transport);
    settleDirectoryJobLifetimes(this.options.transport.directory);
    this.options.postMessage({
      type: "runtime-proc",
      operation: "exit",
      transport: this.options.transport,
      targets: [this.pid],
    });
    return true;
  }
  exit(code: number): void {
    claimOutcome(this.signals.outcome, { kind: "exited", code });
    settleDirectoryJobLifetimes(this.options.transport.directory);
    this.retireAccesses();
    wakeWorkerProcess(this.options.transport);
    this.options.postMessage({
      type: "runtime-proc",
      operation: "exit",
      transport: this.options.transport,
      targets: [this.pid],
    });
  }
  createPipe(): readonly [Stream, Stream] {
    if (!this.options.createPipe) throw new ProcessError(58, "worker pipe factory is unavailable");
    return this.options.createPipe();
  }
  createPty(cols: number, rows: number): readonly [Stream, Stream] {
    if (!this.options.createPty) throw new ProcessError(58, "worker pty factory is unavailable");
    return this.options.createPty(cols, rows);
  }
  private report(error: unknown): void {
    try {
      this.options.onError?.(error);
    } catch {
      /* Diagnostics never own cleanup. */
    }
  }
}

/** Validate every child binding before importing or replacing a descriptor. */
function validateWorkerBindings(transport: WorkerProcessTransport): void {
  const targets = new SetConstructor<number>();
  for (let index = 0; index < transport.bindings.length; index++) {
    const binding = transport.bindings[index]!;
    if (
      !Number.isInteger(binding.fd) ||
      binding.fd < 0 ||
      binding.fd > MAX_DESCRIPTOR ||
      setHas(targets, binding.fd)
    ) {
      throw new ProcessError(ProcessErrno.INVAL, "invalid descriptor binding");
    }
    setAdd(targets, binding.fd);
    if (binding.preopen !== undefined && typeof binding.preopen !== "string")
      throw new ProcessError(ProcessErrno.INVAL, "invalid transferred preopen name");
    if (
      !Number.isInteger(binding.reference) ||
      binding.reference < 0 ||
      binding.reference >= transport.resources.length
    ) {
      throw new TypeError("invalid transferred descriptor reference");
    }
  }
}

/** Group duplicate bindings by open description, retaining exactly one transferred lifetime. */
export function installWorkerBindings(
  transport: WorkerProcessTransport,
  descriptors: DescriptorTable,
  codec: WorkerDescriptorCodec,
): void {
  validateWorkerBindings(transport);
  const imported = new MapConstructor<
    number,
    { description: OpenDescription; resource: Resource }
  >();
  const staged = new DescriptorTable();
  const previous = new MapConstructor<number, Descriptor | undefined>();
  const held: OpenDescription[] = [];
  const installed: number[] = [];
  let failed = false;
  let failure: unknown;
  const cleanupErrors: unknown[] = [];
  const cleanup = (action: () => void) => {
    try {
      action();
    } catch (error) {
      cleanupErrors.push(error);
    }
  };

  // Import every token before changing the descriptor table. A malformed later token must not
  // leave an earlier inherited descriptor live while the worker reports its typed startup error.
  try {
    for (let index = 0; index < transport.bindings.length; index++) {
      const binding = transport.bindings[index]!;
      let source = mapGet(imported, binding.reference);
      if (!source) {
        const description = codec.import(
          transport.resources[binding.reference],
          workerProcessState(transport).pid,
        );
        staged.add(description, {
          rightsBase: binding.rightsBase,
          rightsInheriting: binding.rightsInheriting,
        });
        source = { description, resource: description.resource };
        mapSet(imported, binding.reference, source);
      }
    }

    // Hold replaced descriptions until the transaction commits. This makes rollback safe even
    // when an inherited fd aliases an existing stdio or preopen descriptor.
    for (let index = 0; index < transport.bindings.length; index++) {
      const binding = transport.bindings[index]!;
      const entry = descriptors.get(binding.fd);
      mapSet(previous, binding.fd, entry);
      if (entry) {
        entry.description.retain();
        arrayAppend(held, entry.description);
      }
    }
    for (let index = 0; index < transport.bindings.length; index++) {
      const binding = transport.bindings[index]!;
      const source = mapGet(imported, binding.reference)!;
      if (binding.preopen !== undefined && source.resource.kind !== "directory")
        throw new ProcessError(ProcessErrno.INVAL, "preopen binding requires a directory");
      const target: Descriptor = {
        ...source,
        rightsBase: binding.rightsBase,
        rightsInheriting: binding.rightsInheriting,
      };
      if (binding.preopen === undefined) descriptors.inherit(binding.fd, target);
      else descriptors.restore(binding.fd, { ...target, preopen: binding.preopen });
      installed.push(binding.fd);
    }
  } catch (error) {
    failed = true;
    failure = error;
    for (let index = installed.length - 1; index >= 0; index--) {
      const fd = installed[index]!;
      const entry = mapGet(previous, fd);
      if (entry) cleanup(() => descriptors.restore(fd, entry));
      else
        cleanup(() => {
          descriptors.close(fd);
        });
    }
  }

  cleanup(() => staged.dispose());
  for (let index = 0; index < held.length; index++) cleanup(() => held[index]!.drop());
  // Preserve the exact import error for startup classification, including non-Error throws.
  // Teardown must still refuse a safe completion when any abandoned resource failed release.
  for (const error of cleanupErrors) descriptors.recordCleanupFailure(error);
  if (failed) throw failure;
  if (cleanupErrors.length)
    throw new AggregateError(cleanupErrors, "inherited descriptor cleanup failed");
}

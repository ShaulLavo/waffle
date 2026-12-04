import type { CallerContext } from "../../vfs/types.js";
import { commandTransferFailed, initializeCommandExec } from "../command-transfer.js";
import { controlLoad } from "../control.js";
import {
  checkDirectoryJobAdmission,
  directoryState,
  findDirectoryJob,
  releaseDirectoryStampUnit,
  reserveDirectorySpawn,
  settleDirectoryJobLifetimes,
  takeDirectoryStampUnit,
  type DirectoryHandle,
  type DirectoryStampUnit,
} from "../directory.js";
import { isFilesystemKernelFdToken } from "../filesystem-codec.js";
import type { ProcessIdentityAllocator } from "../identity.js";
import { readOutcome } from "../outcome.js";
import type { PipePublicationRegistry, PipePublicationRegistryHandle } from "../pipes.js";
import { spawnError } from "../start-failure.js";
import {
  checkedCgroup,
  checkedJobLifetime,
  checkedProcessCwd,
  checkedProcessKind,
  inheritedCgroup,
  ProcessErrno,
  ProcessError,
  snapshotSpawnWorker,
  type DescriptorBinding,
  type JobLifetime,
  type ProcessKind,
  type SpawnRequest,
} from "../types.js";
import type { WorkerDescriptorBinding, WorkerProcessTransport } from "../worker-client.js";
import { retainChildToken } from "../worker-pipes.js";
import { MAX_SPAWN_FDS } from "../../vfs/transport/lane-layout.js";
import { KernelLaneLost } from "./kernel-lane.js";
import type { OwnerLaneView } from "./lane.js";
import type { ForwardedSpawnBacking } from "./backing.js";

/** One process directory the page adopted, with the shared allocators its spawns draw from. */
export interface OwnerRoot {
  readonly key: number;
  readonly directory: SharedArrayBuffer;
  readonly identity: SharedArrayBuffer;
  readonly identities: ProcessIdentityAllocator;
  readonly pipes: PipePublicationRegistry;
  readonly pipeRegistry: PipePublicationRegistryHandle;
  /** The filesystem's shared lane and pid counter; the owner issues each child's VFS pid. */
  readonly vfsAllocator: SharedArrayBuffer;
}

/** One registered process image: a guest Worker image, or a page-hosted command root. */
export interface OwnerImage {
  readonly key: number;
  readonly root: OwnerRoot;
  readonly handle: DirectoryHandle;
  readonly generation: number;
  readonly vfsPid: number;
  readonly caller: CallerContext;
  readonly cgroup?: string;
  readonly commandTransfer?: SharedArrayBuffer;
  readonly lane?: OwnerLaneView;
  retired: boolean;
}

/** The spawn as the requester describes it. Nothing in it holds a reference. */
export interface OwnerSpawnRequest {
  readonly executable: string;
  readonly processKind?: ProcessKind;
  readonly argv: string[];
  readonly env: Record<string, string>;
  readonly cwd: string;
  readonly job: number;
  readonly jobLifetime?: JobLifetime;
  readonly fds: DescriptorBinding[];
  readonly worker?: Readonly<Record<string, unknown>>;
  readonly cgroup?: string;
  /** One per child fd: which description it names and the guest-side rights to apply. */
  readonly bindings: WorkerDescriptorBinding[];
  /** One description per distinct source: a kernel fd, a pipe or PTY end, or a data token. */
  readonly resources: unknown[];
  /** Fresh lifetime cells, one per pipe end, charged to the requester's own control grant. */
  readonly cells: SharedArrayBuffer[];
  /** The executor's adapter data, carried to the child unchanged. */
  readonly data?: Record<string, unknown>;
}

/** Everything the page needs to register or reject the child. It owns the stamp unit. */
export interface OwnerLaunchPayload {
  readonly forwardedBacking?: ForwardedSpawnBacking;
  readonly sourceImage?: number;
  readonly root: number;
  readonly transport: WorkerProcessTransport;
  readonly request: SpawnRequest;
  readonly vfsPid: number;
  /** Whether SPAWN_FDS created the child's kernel record, so the page adopts it. */
  readonly cloned: boolean;
  readonly parentVfsPid: number;
  readonly parentCaller: CallerContext;
  readonly stamp: DirectoryStampUnit;
}

export interface OwnerKernel {
  spawnFds(parentPid: number, childPid: number, fds: readonly number[]): Promise<number[]>;
  exitProcess(pid: number): Promise<void>;
}

export interface OwnerSpawnHost {
  /** The owner's kernel lane; a runtime without a VFS kernel spawns without kernel fds. */
  readonly kernel?: OwnerKernel;
  /** Posts the payload to the page. A throw is a process-owner fault. */
  launch(payload: OwnerLaunchPayload): void;
  report(error: unknown): void;
  /** Test barriers between the owner's steps; production passes none. */
  readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void;
}

export type OwnerSpawnStep = "prepared" | "cloned" | "committed";

interface Prepared {
  readonly stamp: DirectoryStampUnit;
  readonly pipes: PipePublicationRegistry;
  readonly request: SpawnRequest;
  readonly processKind: ProcessKind;
  readonly pid: number;
  readonly job: number;
  readonly jobLifetime: JobLifetime;
  readonly cwd: string;
  readonly cgroup: string | undefined;
  readonly vfsPid: number;
  readonly bindings: WorkerDescriptorBinding[];
  readonly resources: unknown[];
  /** Child-side pipe and PTY references this spawn holds until the page owns the child. */
  readonly pipeRefs: { close(): void }[];
  /** Parent kernel fds to clone, with the resource index each clone replaces. */
  readonly kernelFds: number[];
  readonly kernelResources: number[];
  readonly data: Record<string, unknown> | undefined;
}

const fail = (errno: number, message: string) => new ProcessError(errno, message);

/**
 * The owner's spawn: a prepare turn that nothing outside the owner can observe, at most one
 * SPAWN_FDS wait, and a commit turn that rechecks and then publishes the child in the
 * directory. Resolves to the child pid or a negative errno. Every failure path releases what
 * it took, and the stamp unit last, once that release has settled.
 */
export async function serveSpawn(
  image: OwnerImage,
  raw: unknown,
  host: OwnerSpawnHost,
): Promise<number> {
  let stamp: DirectoryStampUnit;
  try {
    stamp = takeDirectoryStampUnit(image.root.directory);
  } catch (error) {
    return failure(error);
  }
  let prepared: Prepared;
  try {
    prepared = prepare(image, raw, stamp);
  } catch (error) {
    releaseDirectoryStampUnit(stamp);
    return failure(error);
  }
  let cloned: number[] | undefined;
  try {
    await host.barrier?.("prepared");
    if (prepared.kernelFds.length) cloned = await cloneKernelFds(image, prepared, host.kernel);
    await host.barrier?.("cloned");
  } catch (error) {
    await rollback(prepared, cloned !== undefined || kernelMayHoldClone(error), host);
    return failure(error);
  }
  let transport: WorkerProcessTransport;
  try {
    transport = commit(image, prepared, cloned);
  } catch (error) {
    await rollback(prepared, cloned !== undefined, host);
    return failure(error);
  }
  // The child is published; from here on its outcome, not a refusal, reports any failure.
  host.launch({
    root: image.root.key,
    sourceImage: image.key,
    transport,
    request: prepared.request,
    vfsPid: prepared.vfsPid,
    cloned: cloned !== undefined,
    parentVfsPid: image.vfsPid,
    parentCaller: image.caller,
    stamp,
  });
  await host.barrier?.("committed");
  return transport.pid;
}

function cloneKernelFds(
  image: OwnerImage,
  prepared: Prepared,
  kernel: OwnerKernel | undefined,
): Promise<number[]> {
  if (!kernel) throw fail(ProcessErrno.BADF, "runtime has no filesystem kernel");
  return kernel.spawnFds(image.vfsPid, prepared.vfsPid, prepared.kernelFds);
}

/**
 * A clone the kernel took before its reply was lost may own a pending record and its
 * descriptions; its rollback exit holds the stamp until the kernel stop proves them gone.
 */
function kernelMayHoldClone(error: unknown): boolean {
  return error instanceof KernelLaneLost && error.published;
}

function failure(error: unknown): number {
  return -spawnError(error).errno;
}

/** Undo the prepare turn, then the kernel record, and release the stamp unit last. */
async function rollback(prepared: Prepared, cloned: boolean, host: OwnerSpawnHost): Promise<void> {
  try {
    for (const ref of prepared.pipeRefs) closeQuietly(ref, host);
    try {
      // The prepare turn registered the pid, so collection releases exactly its enrollment.
      prepared.pipes.collectProcess(prepared.pid);
    } catch (error) {
      host.report(error);
    }
    if (cloned)
      await host.kernel!.exitProcess(prepared.vfsPid).catch((error) => host.report(error));
  } finally {
    releaseDirectoryStampUnit(prepared.stamp);
  }
}

function closeQuietly(ref: { close(): void }, host: OwnerSpawnHost): void {
  try {
    ref.close();
  } catch (error) {
    host.report(error);
  }
}

/** The requester, its image and its job destination may all have changed since the last turn. */
function checkSource(image: OwnerImage): ReturnType<typeof directoryState> {
  if (image.retired) throw fail(ProcessErrno.SRCH, "spawning image has retired");
  const state = directoryState(image.handle);
  if (controlLoad(state.imageAdmission) !== image.generation)
    throw fail(ProcessErrno.SRCH, "spawning image is no longer current");
  // Close caller-fatal jobs, including one a paused sweep closed and never signalled.
  settleDirectoryJobLifetimes(image.root.directory);
  if (readOutcome(state.signals.outcome)) throw fail(ProcessErrno.SRCH, "process has exited");
  if (commandTransferFailed(image.commandTransfer))
    throw fail(ProcessErrno.SRCH, "command transfer cleanup failed");
  return state;
}

function joinedJob(image: OwnerImage, selector: number) {
  if (selector <= 0) return undefined;
  const existing = findDirectoryJob(image.root.directory, selector);
  if (!existing)
    throw fail(
      image.root.identities.hasJob(selector) ? ProcessErrno.CHILD : ProcessErrno.SRCH,
      "unknown or collected job",
    );
  checkDirectoryJobAdmission(image.root.directory, existing);
  if (controlLoad(existing.pending) <= 0)
    throw fail(ProcessErrno.CHILD, "job has completed or been collected");
  return existing;
}

/** Turn P. Nothing it takes is visible to process, job or group lookups. */
function prepare(image: OwnerImage, raw: unknown, stamp: DirectoryStampUnit): Prepared {
  checkSource(image);
  // Copy and check the whole request before enrolling anything, so no later read can throw.
  const request = checkedRequest(raw);
  const processKind = checkedProcessKind(request.processKind);
  const selector = request.job;
  if (!Number.isInteger(selector) || selector < -1)
    throw fail(ProcessErrno.INVAL, "invalid job selection");
  const jobLifetime = checkedJobLifetime(selector, request.jobLifetime);
  const cwd = checkedProcessCwd(request.cwd);
  const cgroup = inheritedCgroup(checkedCgroup(image.cgroup), request, processKind);
  const snapshot = snapshotRequest(request, processKind, cwd, cgroup);
  joinedJob(image, selector);
  const root = image.root;
  const job = selector > 0 ? selector : root.identities.job();
  const pid = root.identities.pid();
  root.pipes.registerProcess(pid);
  const retained: Retained = { pipeRefs: [], kernelFds: [], kernelResources: [], resources: [] };
  try {
    retainResources(image, pid, request, retained);
    // One SPAWN_FDS carries at most this many: refused before anything reaches the kernel.
    if (retained.kernelFds.length > MAX_SPAWN_FDS)
      throw fail(ProcessErrno.TOOBIG, "too many filesystem descriptions to inherit");
  } catch (error) {
    for (const ref of retained.pipeRefs) ref.close();
    root.pipes.collectProcess(pid);
    throw error;
  }
  const vfsPid = Atomics.add(new Int32Array(root.vfsAllocator), 1, 1);
  return {
    stamp,
    pipes: root.pipes,
    request: snapshot,
    processKind,
    pid,
    job,
    jobLifetime,
    cwd,
    cgroup,
    vfsPid,
    bindings: request.bindings,
    ...retained,
    data: request.data,
  };
}

/** The largest fd a SPAWN_FDS frame can carry. */
const MAX_WIRE_FD = 0x7fff_ffff;

interface Retained {
  readonly pipeRefs: { close(): void }[];
  readonly kernelFds: number[];
  readonly kernelResources: number[];
  readonly resources: unknown[];
}

/** Retain each child-side description, filling `into` so the caller can release a partial run. */
function retainResources(
  image: OwnerImage,
  pid: number,
  request: OwnerSpawnRequest,
  into: Retained,
): void {
  const cells = request.cells.slice();
  const allocateShared = () => {
    const cell = cells.pop();
    if (!cell) throw fail(ProcessErrno.INVAL, "spawn request is missing pipe lifetime cells");
    return cell;
  };
  for (let index = 0; index < request.resources.length; index++) {
    const token = request.resources[index];
    if (isFilesystemKernelFdToken(token)) {
      // SPAWN_FDS carries int32 fds: a larger number would wrap into some other descriptor.
      if (token.kernelFd > MAX_WIRE_FD)
        throw fail(ProcessErrno.BADF, "filesystem descriptor is out of range");
      into.kernelFds.push(token.kernelFd);
      into.kernelResources.push(index);
      into.resources.push(token);
      continue;
    }
    const held = retainChildToken(token, image.handle.pid, pid, { allocateShared });
    if (held) into.pipeRefs.push(held.endpoint);
    into.resources.push(held ? held.token : token);
  }
}

/** Turn C: recheck, then publish. After the reservation nothing here can fail. */
function commit(
  image: OwnerImage,
  prepared: Prepared,
  cloned: number[] | undefined,
): WorkerProcessTransport {
  checkSource(image);
  const existing = joinedJob(image, prepared.request.job);
  const reserved = reserveDirectorySpawn(
    image.handle,
    prepared.pid,
    prepared.job,
    existing?.ownerPid ?? image.handle.pid,
    existing?.slot,
    prepared.request.job === 0,
    prepared.jobLifetime,
    prepared.processKind,
  );
  const resources = prepared.resources.slice();
  for (let index = 0; index < prepared.kernelResources.length; index++) {
    const at = prepared.kernelResources[index]!;
    resources[at] = { ...(resources[at] as object), kernelFd: cloned![index]! };
  }
  const transport: WorkerProcessTransport = {
    ...reserved,
    generation: 1,
    identity: image.root.identity,
    bindings: prepared.bindings,
    resources,
    cwd: prepared.cwd,
    ...(prepared.cgroup === undefined ? {} : { cgroup: prepared.cgroup }),
    ...(image.commandTransfer ? { commandTransfer: image.commandTransfer } : {}),
    data: { ...prepared.data, pipeRegistry: image.root.pipeRegistry },
  };
  initializeCommandExec(transport);
  return transport;
}

function snapshotRequest(
  request: OwnerSpawnRequest,
  processKind: ProcessKind,
  cwd: string,
  cgroup: string | undefined,
): SpawnRequest {
  return {
    executable: request.executable,
    processKind,
    argv: request.argv.slice(),
    env: { ...request.env },
    cwd,
    job: request.job,
    ...(request.jobLifetime === undefined ? {} : { jobLifetime: request.jobLifetime }),
    fds: request.fds.map((binding) => ({ ...binding })),
    ...snapshotSpawnWorker(request.worker),
    ...(cgroup === undefined ? {} : { cgroup }),
  };
}

const malformed = () => fail(ProcessErrno.INVAL, "malformed spawn request");

/**
 * Copy a cloned array index by index. A structured clone keeps own string-keyed properties,
 * so the requester can shadow `map` or `every`; nothing here calls a method on its arrays.
 */
function copiedArray<T>(value: unknown, item: (entry: unknown) => T): T[] {
  if (!Array.isArray(value)) throw malformed();
  const length = value.length;
  const copy: T[] = [];
  for (let index = 0; index < length; index++) copy.push(item(value[index]));
  return copy;
}

function checkedString(value: unknown): string {
  if (typeof value !== "string") throw malformed();
  return value;
}

function checkedCell(value: unknown): SharedArrayBuffer {
  if (!(value instanceof SharedArrayBuffer) || value.byteLength !== 4) throw malformed();
  return value;
}

function checkedFd(value: unknown): DescriptorBinding {
  const binding = value as DescriptorBinding;
  if (!binding || typeof binding !== "object") throw malformed();
  return { child: binding.child, parent: binding.parent };
}

function checkedBinding(value: unknown, resources: number): WorkerDescriptorBinding {
  const binding = value as WorkerDescriptorBinding;
  if (
    !binding ||
    !Number.isInteger(binding.fd) ||
    binding.fd < 0 ||
    !Number.isInteger(binding.reference) ||
    binding.reference < 0 ||
    binding.reference >= resources ||
    typeof binding.rightsBase !== "bigint" ||
    typeof binding.rightsInheriting !== "bigint" ||
    (binding.preopen !== undefined && typeof binding.preopen !== "string")
  )
    throw fail(ProcessErrno.INVAL, "malformed spawn descriptor binding");
  return {
    fd: binding.fd,
    reference: binding.reference,
    rightsBase: binding.rightsBase,
    rightsInheriting: binding.rightsInheriting,
    ...(binding.preopen === undefined ? {} : { preopen: binding.preopen }),
  };
}

function checkedEnv(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw malformed();
  // Defined, not assigned: an own `__proto__` key is a valid variable name.
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, checkedString(entry)]),
  );
}

/** The requester is untrusted: accept only the documented shape, as a copy the owner owns. */
function checkedRequest(raw: unknown): OwnerSpawnRequest {
  const request = raw as OwnerSpawnRequest;
  if (!request || typeof request !== "object" || typeof request.executable !== "string")
    throw malformed();
  if (request.data !== undefined && (typeof request.data !== "object" || request.data === null))
    throw malformed();
  const resources = copiedArray(request.resources, (resource) => resource);
  return {
    executable: request.executable,
    ...(request.processKind === undefined ? {} : { processKind: request.processKind }),
    argv: copiedArray(request.argv, checkedString),
    env: checkedEnv(request.env),
    cwd: request.cwd,
    job: request.job,
    ...(request.jobLifetime === undefined ? {} : { jobLifetime: request.jobLifetime }),
    fds: copiedArray(request.fds, checkedFd),
    ...snapshotSpawnWorker(request.worker),
    ...(request.cgroup === undefined ? {} : { cgroup: request.cgroup }),
    bindings: copiedArray(request.bindings, (binding) => checkedBinding(binding, resources.length)),
    resources,
    cells: copiedArray(request.cells, checkedCell),
    ...(request.data === undefined ? {} : { data: request.data }),
  };
}

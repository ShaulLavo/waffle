import {
  DescriptorTable,
  OpenDescription,
  descriptorKernelFd,
  isKernelSocket,
  descriptorSlotAccess,
  type Descriptor,
} from "../../core/descriptors.js";
import type { StageFileAction } from "../../vfs/kernel/process-table.js";
import {
  MapConstructor,
  SetConstructor,
  arrayAppend,
  arraySort,
  mapDelete,
  mapForEach,
  mapGet,
  mapHas,
  mapSet,
  objectHasOwn,
  setAdd,
  setHas,
} from "../intrinsics.ts";
import {
  ProcessErrno,
  ProcessError,
  checkedProcessKind,
  checkedSpawnAttributes,
  snapshotSpawnWorker,
  type JobLifetime,
  type SpawnRequest,
} from "../types.js";
import type {
  WorkerDescriptorBinding,
  WorkerDescriptorCodec,
  WorkerProcessTransport,
} from "../worker-client.js";
import { UntransferableReason, createUntransferableToken } from "./attachment.js";
import type { OwnerWireBinding } from "./request-codec.js";
import { NodeKinds } from "../../core/node-kinds.js";
import { isUnmappableEndpoint } from "../../core/descriptor-adopt.js";
import { StageActionKind } from "../../vfs/kernel/stage-action-kind.js";

export function snapshotSpawnRequest(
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
    ...(request.exactDescriptors ? { exactDescriptors: true } : {}),
    ...(request.fileActions ? { fileActions: request.fileActions.slice() } : {}),
    ...(request.signalMask === undefined ? {} : { signalMask: request.signalMask }),
    ...(request.signalDefault === undefined ? {} : { signalDefault: request.signalDefault }),
    ...(request.searchPath === undefined ? {} : { searchPath: request.searchPath }),
    ...(request.observeStart ? { observeStart: true } : {}),
    ...snapshotSpawnWorker(request.worker),
    ...(cgroup === undefined ? {} : { cgroup }),
    ...attributes,
  };
}

export interface ExactExecEntry {
  readonly fd: number;
  readonly descriptor: Descriptor;
}

export interface ExactExecPlan {
  readonly entries: readonly ExactExecEntry[];
  readonly keptFds: number[];
}

interface SimulatedSlot {
  readonly sourceIndex: number | undefined;
  readonly isVfs: boolean;
  readonly isKernelBacked: boolean;
  cloexec: boolean;
}

function applySimulatedAction(table: Map<number, SimulatedSlot>, action: StageFileAction): boolean {
  if (action.kind === StageActionKind.OPEN) {
    mapSet(table, action.targetFd, {
      sourceIndex: undefined,
      isVfs: true,
      isKernelBacked: true,
      cloexec: action.cloexec,
    });
    return true;
  }
  if (action.kind === StageActionKind.CLOSE) {
    if (!mapHas(table, action.fd)) return false;
    mapDelete(table, action.fd);
    return true;
  }
  if (action.kind === StageActionKind.CLOSEFROM) {
    const victims: number[] = [];
    mapForEach(table, (_slot, fd) => {
      if (fd >= action.lowFd) arrayAppend(victims, fd);
    });
    for (let index = 0; index < victims.length; index++) mapDelete(table, victims[index]!);
    return true;
  }
  if (action.kind === StageActionKind.DUP2) {
    const src = mapGet(table, action.oldFd);
    if (!src) return false;
    if (action.oldFd === action.newFd) {
      src.cloexec = false;
      return true;
    }
    mapSet(table, action.newFd, {
      sourceIndex: src.sourceIndex,
      isVfs: src.isVfs,
      isKernelBacked: src.isKernelBacked,
      cloexec: false,
    });
    return true;
  }
  if (action.kind === StageActionKind.FCHDIR) {
    const src = mapGet(table, action.fd);
    return src !== undefined && src.isVfs;
  }
  return true;
}

function recordNonKernelSources(
  table: Map<number, SimulatedSlot>,
  out: Set<number>,
  includeCloexec: boolean,
): void {
  mapForEach(table, (slot) => {
    if (
      (!includeCloexec && slot.cloexec) ||
      slot.sourceIndex === undefined ||
      slot.isKernelBacked
    ) {
      return;
    }
    setAdd(out, slot.sourceIndex);
  });
}

function exportableNonVfsSources(
  snapshot: ReturnType<DescriptorTable["snapshotAll"]>,
  actions: readonly StageFileAction[] | undefined,
): Set<number> {
  const table = new MapConstructor<number, SimulatedSlot>();
  for (let index = 0; index < snapshot.length; index++) {
    const entry = snapshot[index]!;
    const isVfs = isVfsDescriptor(entry.descriptor);
    mapSet(table, entry.fd, {
      sourceIndex: index,
      isVfs,
      isKernelBacked: isKernelBacked(entry.descriptor),
      cloexec: entry.cloexec,
    });
  }
  const needed = new SetConstructor<number>();
  const list = actions ?? [];
  for (let index = 0; index < list.length; index++) {
    const action = list[index]!;
    if (action.kind === StageActionKind.OPEN) recordNonKernelSources(table, needed, true);
    if (!applySimulatedAction(table, action)) return needed;
  }
  recordNonKernelSources(table, needed, false);
  return needed;
}

function isVfsDescriptor(source: Descriptor): boolean {
  const kind = source.resource.kind;
  return kind === NodeKinds.FILE || kind === NodeKinds.DIRECTORY;
}

/**
 * Refuse an endpoint another lane holds: this realm cannot map it, so nothing can export it until
 * the kernel's endpoint relay carries it by slot.
 */
function refuseUnmappable(source: Descriptor): void {
  if (!isUnmappableEndpoint(source.resource)) return;
  throw new ProcessError(
    ProcessErrno.NOTSUP,
    "endpoint inheritance from another lane is unsupported",
  );
}

/** Files, directories and kernel sockets travel as kernel slots; streams travel as resources. */
function isKernelBacked(source: Descriptor): boolean {
  return isVfsDescriptor(source) || isKernelSocket(source);
}

/**
 * A kernel-backed descriptor exports one resource per kernel slot. A stream's endpoint slot is
 * per fd, so a dup'd stream keys by its description alone and the child gets one description.
 */
function exportDescriptorRef(
  source: Descriptor,
  pid: number,
  references: Map<OpenDescription, Map<number | undefined, number>>,
  resources: unknown[],
  codec: WorkerDescriptorCodec,
): number {
  const kfd = isKernelBacked(source) ? descriptorKernelFd(source) : undefined;
  let byKfd = mapGet(references, source.description);
  if (!byKfd) {
    byKfd = new MapConstructor();
    mapSet(references, source.description, byKfd);
  }
  let reference = mapGet(byKfd, kfd);
  if (reference === undefined) {
    reference = resources.length;
    arrayAppend(resources, codec.export(source, pid));
    mapSet(byKfd, kfd, reference);
  }
  return reference;
}

/** Export explicit `{ child, parent }` bindings for legacy spawn and exec requests. */
export function exportLegacyBindings(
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
    const kfd = isKernelBacked(source) ? descriptorKernelFd(source) : undefined;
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

/**
 * Snapshot and export all live descriptors for an exact-table `posix_spawn`.
 * Keys VFS resources by exact kernel fd, preserves `preopen` and `cloexec`, keeps socket slot
 * identity through ordered actions (deferring transfer refusal until after actions), keeps
 * non-VFS descriptors reachable during ordered `open` actions exported so alias reopens can
 * reference them even if later closed or `FD_CLOEXEC`, and skips exporting non-VFS descriptors
 * that are neither reachable during an `open` nor surviving staging.
 */
export function exportExactSpawnBindings(
  descriptors: DescriptorTable,
  actions: readonly StageFileAction[] | undefined,
  codec: WorkerDescriptorCodec,
  pid: number,
): { readonly bindings: OwnerWireBinding[]; readonly resources: unknown[] } {
  const snapshot = descriptors.snapshotAll();
  const neededNonVfs = exportableNonVfsSources(snapshot, actions);
  const references = new MapConstructor<OpenDescription, Map<number | undefined, number>>();
  const bindings: OwnerWireBinding[] = [];
  const resources: unknown[] = [];
  let socketRef: number | undefined;
  let droppedRef: number | undefined;
  for (let index = 0; index < snapshot.length; index++) {
    const entry = snapshot[index]!;
    const kind = entry.descriptor.resource.kind;
    const kernelSocket = isKernelSocket(entry.descriptor);
    let reference: number;
    if (kind === NodeKinds.SOCKET && !kernelSocket) {
      if (socketRef === undefined) {
        socketRef = resources.length;
        arrayAppend(resources, createUntransferableToken(UntransferableReason.SOCKET));
      }
      reference = socketRef;
    } else if (!isKernelBacked(entry.descriptor) && !setHas(neededNonVfs, index)) {
      if (droppedRef === undefined) {
        droppedRef = resources.length;
        arrayAppend(resources, createUntransferableToken(UntransferableReason.DROPPED));
      }
      reference = droppedRef;
    } else {
      refuseUnmappable(entry.descriptor);
      reference = exportDescriptorRef(entry.descriptor, pid, references, resources, codec);
    }
    arrayAppend(bindings, {
      fd: entry.fd,
      reference,
      rightsBase: entry.descriptor.rightsBase,
      rightsInheriting: entry.descriptor.rightsInheriting,
      ...(entry.descriptor.preopen === undefined ? {} : { preopen: entry.descriptor.preopen }),
      ...(entry.cloexec ? { cloexec: true } : {}),
    });
  }
  return { bindings, resources };
}

/**
 * Snapshot live descriptors for an exact-table `execve`: drop `FD_CLOEXEC`, reject surviving
 * sockets and unmappable endpoints, and compact surviving implicit preopens into holes >= 3 in
 * ascending fd order.
 */
export function prepareExactExec(descriptors: DescriptorTable): ExactExecPlan {
  const snapshot = descriptors.snapshotAll();
  const table = new MapConstructor<number, Descriptor>();
  const keptFds: number[] = [];
  const preopenFds: number[] = [];
  for (let index = 0; index < snapshot.length; index++) {
    const entry = snapshot[index]!;
    if (entry.cloexec) continue;
    if (entry.descriptor.resource.kind === NodeKinds.SOCKET && !isKernelSocket(entry.descriptor)) {
      throw new ProcessError(ProcessErrno.NOTSUP, "socket inheritance is unsupported");
    }
    refuseUnmappable(entry.descriptor);
    mapSet(table, entry.fd, entry.descriptor);
    arrayAppend(keptFds, entry.fd);
    if (entry.descriptor.preopen !== undefined) arrayAppend(preopenFds, entry.fd);
  }
  for (let index = 0; index < preopenFds.length; index++) {
    const current = preopenFds[index]!;
    let target = 3;
    while (target < current && mapHas(table, target)) target++;
    if (target >= current) continue;
    const descriptor = mapGet(table, current)!;
    mapDelete(table, current);
    mapSet(table, target, descriptor);
  }
  const fds: number[] = [];
  mapForEach(table, (_descriptor, fd) => {
    arrayAppend(fds, fd);
  });
  arraySort(fds, (a, b) => a - b);
  const entries: ExactExecEntry[] = [];
  for (let index = 0; index < fds.length; index++) {
    const fd = fds[index]!;
    arrayAppend(entries, { fd, descriptor: mapGet(table, fd)! });
  }
  return { entries, keptFds };
}

/** Export compacted `execve` descriptor entries into the successor transport. */
export function exportExactExecBindings(
  entries: readonly ExactExecEntry[],
  codec: WorkerDescriptorCodec,
  pid: number,
  targetBindings: WorkerDescriptorBinding[],
  targetResources: unknown[],
): void {
  const references = new MapConstructor<OpenDescription, Map<number | undefined, number>>();
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const reference = exportDescriptorRef(
      entry.descriptor,
      pid,
      references,
      targetResources,
      codec,
    );
    arrayAppend(targetBindings, {
      fd: entry.fd,
      reference,
      rightsBase: entry.descriptor.rightsBase,
      rightsInheriting: entry.descriptor.rightsInheriting,
      ...(entry.descriptor.preopen === undefined ? {} : { preopen: entry.descriptor.preopen }),
    });
  }
}

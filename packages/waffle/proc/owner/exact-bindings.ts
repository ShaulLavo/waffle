import {
  DescriptorTable,
  OpenDescription,
  descriptorKernelFd,
  descriptorSlotAccess,
  type Descriptor,
} from "../../core/descriptors.js";
import type { StageFileAction } from "../../vfs/kernel/process-table.js";
import {
  MapConstructor,
  SetConstructor,
  arrayAppend,
  mapDelete,
  mapForEach,
  mapGet,
  mapHas,
  mapSet,
  setAdd,
  setHas,
} from "../intrinsics.ts";
import {
  ProcessErrno,
  ProcessError,
  checkedProcessKind,
  snapshotSpawnWorker,
  type JobLifetime,
  type SpawnRequest,
} from "../types.js";
import type {
  WorkerDescriptorBinding,
  WorkerDescriptorCodec,
  WorkerProcessTransport,
} from "../worker-client.js";
import type { OwnerWireBinding } from "./request-codec.js";

export function snapshotSpawnRequest(
  request: SpawnRequest,
  job: number,
  jobLifetime: JobLifetime | undefined,
  cwd: string,
  cgroup?: string,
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
    ...(request.exactDescriptors ? { exactDescriptors: true } : {}),
    ...(request.fileActions ? { fileActions: request.fileActions.slice() } : {}),
    ...(request.signalMask === undefined ? {} : { signalMask: request.signalMask }),
    ...(request.signalDefault === undefined ? {} : { signalDefault: request.signalDefault }),
    ...snapshotSpawnWorker(request.worker),
    ...(cgroup === undefined ? {} : { cgroup }),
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

function collectActionFds(actions: readonly StageFileAction[] | undefined): Set<number> {
  const referenced = new SetConstructor<number>();
  if (!actions) return referenced;
  for (let index = 0; index < actions.length; index++) {
    const action = actions[index]!;
    if (action.kind === "dup2") setAdd(referenced, action.oldFd);
    else if (action.kind === "fchdir") setAdd(referenced, action.fd);
  }
  return referenced;
}

function exportDescriptorRef(
  source: Descriptor,
  pid: number,
  references: Map<OpenDescription, Map<number | undefined, number>>,
  resources: unknown[],
  codec: WorkerDescriptorCodec,
): number {
  const kfd = descriptorKernelFd(source);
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

/**
 * Snapshot and export all live descriptors for an exact-table `posix_spawn`.
 * Keys VFS resources by exact kernel fd and preserves both `preopen` and `cloexec`.
 */
export function exportExactSpawnBindings(
  descriptors: DescriptorTable,
  actions: readonly StageFileAction[] | undefined,
  codec: WorkerDescriptorCodec,
  pid: number,
): { readonly bindings: OwnerWireBinding[]; readonly resources: unknown[] } {
  const snapshot = descriptors.snapshotAll();
  const referenced = collectActionFds(actions);
  const references = new MapConstructor<OpenDescription, Map<number | undefined, number>>();
  const bindings: OwnerWireBinding[] = [];
  const resources: unknown[] = [];
  for (let index = 0; index < snapshot.length; index++) {
    const entry = snapshot[index]!;
    if (entry.descriptor.resource.kind === "socket") {
      if (!entry.cloexec || setHas(referenced, entry.fd)) {
        throw new ProcessError(ProcessErrno.NOTSUP, "socket inheritance is unsupported");
      }
      continue;
    }
    const reference = exportDescriptorRef(entry.descriptor, pid, references, resources, codec);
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
 * sockets, and compact surviving implicit preopens into holes >= 3 in ascending fd order.
 */
export function prepareExactExec(descriptors: DescriptorTable): ExactExecPlan {
  const snapshot = descriptors.snapshotAll();
  const table = new MapConstructor<number, Descriptor>();
  const keptFds: number[] = [];
  const preopenFds: number[] = [];
  for (let index = 0; index < snapshot.length; index++) {
    const entry = snapshot[index]!;
    if (entry.cloexec) continue;
    if (entry.descriptor.resource.kind === "socket") {
      throw new ProcessError(ProcessErrno.NOTSUP, "socket inheritance is unsupported");
    }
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
  const entries: ExactExecEntry[] = [];
  mapForEach(table, (descriptor, fd) => {
    arrayAppend(entries, { fd, descriptor });
  });
  entries.sort((a, b) => a.fd - b.fd);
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

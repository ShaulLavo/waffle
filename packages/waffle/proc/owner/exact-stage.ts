import {
  RIGHTS_ALL,
  RIGHTS_SET_MODE,
  RIGHT_FD_ADVISE,
  RIGHT_FD_ALLOCATE,
  RIGHT_FD_DATASYNC,
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_FILESTAT_SET_SIZE,
  RIGHT_FD_FILESTAT_SET_TIMES,
  RIGHT_FD_READ,
  RIGHT_FD_READDIR,
  RIGHT_FD_SEEK,
  RIGHT_FD_SYNC,
  RIGHT_FD_TELL,
  RIGHT_FD_WRITE,
  RIGHT_PATH_CREATE_DIRECTORY,
  RIGHT_PATH_CREATE_FILE,
  RIGHT_PATH_FILESTAT_GET,
  RIGHT_PATH_FILESTAT_SET_SIZE,
  RIGHT_PATH_FILESTAT_SET_TIMES,
  RIGHT_PATH_LINK_SOURCE,
  RIGHT_PATH_LINK_TARGET,
  RIGHT_PATH_OPEN,
  RIGHT_PATH_READLINK,
  RIGHT_PATH_REMOVE_DIRECTORY,
  RIGHT_PATH_RENAME_SOURCE,
  RIGHT_PATH_RENAME_TARGET,
  RIGHT_PATH_SYMLINK,
  RIGHT_PATH_UNLINK_FILE,
  RIGHT_POLL_FD_READWRITE,
  RIGHT_SOCK_SHUTDOWN,
} from "../../core/rights.js";
import type {
  StageContextResult,
  StageFileAction,
  StageVfsEntry,
} from "../../vfs/kernel/process-table.js";
import {
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SEEK,
  FD_RIGHT_SOCK,
  FD_RIGHT_STAT,
  FD_RIGHT_SYNC,
  FD_RIGHT_WRITE,
  MAX_OPEN_FDS_PER_PROCESS,
} from "../../vfs/kernel/slot-table.js";
import type { PipeReservation, SharedPipe } from "../pipes.js";
import { ProcessErrno, ProcessError } from "../types.js";
import type { WorkerDescriptorBinding } from "../worker-client.js";
import type { CommittedResource } from "./attachment.js";
import type { OwnerWireBinding } from "./request-codec.js";

const ERRNO_MFILE = 33;
const ERRNO_NOTDIR = 54;
const KERNEL_MUTATE_RIGHTS = FD_RIGHT_WRITE | FD_RIGHT_STAT;
const KERNEL_POLL_RIGHTS = FD_RIGHT_POLL | FD_RIGHT_STAT | FD_RIGHT_SEEK;

/** Child-side pipe reservation held by a prepared spawn until commit or rollback. */
export interface HeldPipeReservation {
  readonly pipe: SharedPipe;
  readonly reservation: PipeReservation;
}

/**
 * Map a kernel `FD_RIGHT_*` mask additively to its exact WASI rights mask so nonzero restricted
 * masks attenuate both `rightsBase` and `rightsInheriting` rather than granting full rights.
 */
export function kernelRightsToWasiMask(rights: bigint): bigint {
  let mask = 0n;
  if ((rights & FD_RIGHT_READ) !== 0n) mask |= RIGHT_FD_READ | RIGHT_FD_READDIR;
  if ((rights & FD_RIGHT_WRITE) !== 0n) {
    mask |= RIGHT_FD_WRITE | RIGHT_FD_ALLOCATE | RIGHT_FD_FILESTAT_SET_SIZE;
  }
  if ((rights & FD_RIGHT_SEEK) !== 0n) mask |= RIGHT_FD_SEEK | RIGHT_FD_TELL;
  if ((rights & FD_RIGHT_STAT) !== 0n) {
    mask |=
      RIGHT_FD_FILESTAT_GET |
      RIGHT_PATH_FILESTAT_GET |
      RIGHT_PATH_READLINK |
      RIGHT_PATH_OPEN |
      RIGHT_FD_FDSTAT_SET_FLAGS |
      RIGHT_FD_ADVISE;
  }
  if ((rights & KERNEL_MUTATE_RIGHTS) === KERNEL_MUTATE_RIGHTS) {
    mask |=
      RIGHT_PATH_CREATE_DIRECTORY |
      RIGHT_PATH_CREATE_FILE |
      RIGHT_PATH_LINK_SOURCE |
      RIGHT_PATH_LINK_TARGET |
      RIGHT_PATH_RENAME_SOURCE |
      RIGHT_PATH_RENAME_TARGET |
      RIGHT_PATH_FILESTAT_SET_SIZE |
      RIGHT_PATH_FILESTAT_SET_TIMES |
      RIGHT_FD_FILESTAT_SET_TIMES |
      RIGHT_PATH_SYMLINK |
      RIGHT_PATH_REMOVE_DIRECTORY |
      RIGHT_PATH_UNLINK_FILE |
      RIGHTS_SET_MODE;
  }
  if ((rights & FD_RIGHT_SYNC) !== 0n) mask |= RIGHT_FD_SYNC | RIGHT_FD_DATASYNC;
  if ((rights & KERNEL_POLL_RIGHTS) === KERNEL_POLL_RIGHTS) mask |= RIGHT_POLL_FD_READWRITE;
  if ((rights & FD_RIGHT_SOCK) !== 0n) mask |= RIGHT_SOCK_SHUTDOWN;
  return mask;
}

interface ExactVfsSlot {
  readonly kind: "vfs";
  readonly kernelFd: number;
  readonly originalIndex?: number;
  readonly originalKernelFd?: number;
  readonly rightsBase?: bigint;
  readonly rightsInheriting?: bigint;
  readonly preopen?: string;
  implicitPreopen: boolean;
  namedPreopen: boolean;
  cloexec: boolean;
}

interface ExactNonVfsSlot {
  readonly kind: "non-vfs";
  readonly originalIndex: number;
  readonly rightsBase: bigint;
  readonly rightsInheriting: bigint;
  readonly preopen?: string;
  implicitPreopen: boolean;
  namedPreopen: boolean;
  cloexec: boolean;
}

type ExactSlot = ExactVfsSlot | ExactNonVfsSlot;

export interface ExactStagePlan {
  readonly kernelActions: readonly StageFileAction[];
  readonly slots: ReadonlyMap<number, ExactSlot>;
  readonly needsKernelStage: boolean;
  readonly cwdStaged: boolean;
  readonly deferredError?: ProcessError;
}

export interface ExactStageFinalized {
  readonly bindings: WorkerDescriptorBinding[];
  readonly resources: unknown[];
  readonly unusedReservations: readonly HeldPipeReservation[];
}

interface ExactPlanState {
  readonly table: Map<number, ExactSlot>;
  readonly kernelFdRefs: Map<number, number>;
  readonly usedKernelFds: Set<number>;
  readonly kernelCloexecCleared: Set<number>;
  readonly kernelActions: StageFileAction[];
  highWater: number;
  needsKernelStage: boolean;
  hasFallibleKernelPrefix: boolean;
  cwdStaged: boolean;
}

function seedExactState(
  bindings: readonly OwnerWireBinding[],
  resources: readonly CommittedResource[],
): ExactPlanState {
  const table = new Map<number, ExactSlot>();
  const kernelFdRefs = new Map<number, number>();
  const usedKernelFds = new Set<number>();
  let maxKernelFd = -1;
  for (let index = 0; index < bindings.length; index++) {
    const binding = bindings[index]!;
    const resource = resources[binding.reference];
    const hasPreopen = binding.preopen !== undefined;
    if (resource?.kind === "vfs") {
      table.set(binding.fd, {
        kind: "vfs",
        kernelFd: resource.kernelFd,
        originalIndex: binding.reference,
        originalKernelFd: resource.kernelFd,
        rightsBase: binding.rightsBase,
        rightsInheriting: binding.rightsInheriting,
        ...(hasPreopen ? { preopen: binding.preopen } : {}),
        implicitPreopen: hasPreopen,
        namedPreopen: false,
        cloexec: binding.cloexec === true,
      });
      kernelFdRefs.set(resource.kernelFd, (kernelFdRefs.get(resource.kernelFd) ?? 0) + 1);
      usedKernelFds.add(resource.kernelFd);
      if (resource.kernelFd > maxKernelFd) maxKernelFd = resource.kernelFd;
      continue;
    }
    table.set(binding.fd, {
      kind: "non-vfs",
      originalIndex: binding.reference,
      rightsBase: binding.rightsBase,
      rightsInheriting: binding.rightsInheriting,
      ...(hasPreopen ? { preopen: binding.preopen } : {}),
      implicitPreopen: hasPreopen,
      namedPreopen: false,
      cloexec: binding.cloexec === true,
    });
  }
  return {
    table,
    kernelFdRefs,
    usedKernelFds,
    kernelCloexecCleared: new Set<number>(),
    kernelActions: [],
    highWater: maxKernelFd + 1,
    needsKernelStage: usedKernelFds.size > 0,
    hasFallibleKernelPrefix: false,
    cwdStaged: false,
  };
}

function allocateKernelFd(state: ExactPlanState): number | ProcessError {
  if (state.highWater < MAX_OPEN_FDS_PER_PROCESS) {
    const kfd = state.highWater++;
    state.usedKernelFds.add(kfd);
    return kfd;
  }
  for (let candidate = 0; candidate < MAX_OPEN_FDS_PER_PROCESS; candidate++) {
    if (state.usedKernelFds.has(candidate)) continue;
    state.usedKernelFds.add(candidate);
    return candidate;
  }
  return new ProcessError(ERRNO_MFILE, "too many open kernel descriptors");
}

function releaseKernelFdRef(state: ExactPlanState, kernelFd: number): void {
  const remaining = (state.kernelFdRefs.get(kernelFd) ?? 0) - 1;
  if (remaining > 0) {
    state.kernelFdRefs.set(kernelFd, remaining);
    return;
  }
  state.kernelFdRefs.delete(kernelFd);
  state.usedKernelFds.delete(kernelFd);
  state.kernelCloexecCleared.delete(kernelFd);
  state.kernelActions.push({ kind: "close", fd: kernelFd });
}

function applyExactOpen(
  action: Extract<StageFileAction, { readonly kind: "open" }>,
  state: ExactPlanState,
): ProcessError | undefined {
  const allocated = allocateKernelFd(state);
  if (allocated instanceof ProcessError) return allocated;
  state.needsKernelStage = true;
  state.hasFallibleKernelPrefix = true;
  state.kernelActions.push({ ...action, targetFd: allocated });
  const existing = state.table.get(action.targetFd);
  if (existing?.kind === "vfs") releaseKernelFdRef(state, existing.kernelFd);
  state.kernelFdRefs.set(allocated, 1);
  if (!action.cloexec) state.kernelCloexecCleared.add(allocated);
  state.table.set(action.targetFd, {
    kind: "vfs",
    kernelFd: allocated,
    implicitPreopen: false,
    namedPreopen: false,
    cloexec: action.cloexec,
  });
  return undefined;
}

function applyExactClose(fd: number, state: ExactPlanState): ProcessError | undefined {
  const existing = state.table.get(fd);
  if (!existing) return new ProcessError(ProcessErrno.BADF, `bad file descriptor ${fd}`);
  state.table.delete(fd);
  if (existing.kind === "vfs") releaseKernelFdRef(state, existing.kernelFd);
  return undefined;
}

function applyExactCloseFrom(lowFd: number, state: ExactPlanState): void {
  for (const [fd, slot] of Array.from(state.table.entries())) {
    if (fd < lowFd) continue;
    state.table.delete(fd);
    if (slot.kind === "vfs") releaseKernelFdRef(state, slot.kernelFd);
  }
}

function applyExactDup2(
  oldFd: number,
  newFd: number,
  state: ExactPlanState,
): ProcessError | undefined {
  const source = state.table.get(oldFd);
  if (!source) return new ProcessError(ProcessErrno.BADF, `bad file descriptor ${oldFd}`);
  if (oldFd === newFd) {
    source.cloexec = false;
    if (source.preopen !== undefined) {
      source.implicitPreopen = false;
      source.namedPreopen = true;
    }
    if (source.kind === "vfs" && !state.kernelCloexecCleared.has(source.kernelFd)) {
      state.kernelCloexecCleared.add(source.kernelFd);
      state.kernelActions.push({ kind: "dup2", oldFd: source.kernelFd, newFd: source.kernelFd });
    }
    return undefined;
  }
  const replaced = state.table.get(newFd);
  if (source.kind === "non-vfs") {
    if (replaced?.kind === "vfs") releaseKernelFdRef(state, replaced.kernelFd);
    state.table.set(newFd, {
      ...source,
      implicitPreopen: false,
      namedPreopen: source.preopen !== undefined,
      cloexec: false,
    });
    return undefined;
  }
  const allocated = allocateKernelFd(state);
  if (allocated instanceof ProcessError) return allocated;
  state.needsKernelStage = true;
  state.kernelActions.push({ kind: "dup2", oldFd: source.kernelFd, newFd: allocated });
  if (replaced?.kind === "vfs") releaseKernelFdRef(state, replaced.kernelFd);
  state.kernelFdRefs.set(allocated, 1);
  state.kernelCloexecCleared.add(allocated);
  state.table.set(newFd, {
    kind: "vfs",
    kernelFd: allocated,
    ...(source.rightsBase === undefined ? {} : { rightsBase: source.rightsBase }),
    ...(source.rightsInheriting === undefined ? {} : { rightsInheriting: source.rightsInheriting }),
    ...(source.preopen === undefined ? {} : { preopen: source.preopen }),
    implicitPreopen: false,
    namedPreopen: source.preopen !== undefined,
    cloexec: false,
  });
  return undefined;
}

function applyExactAction(
  action: StageFileAction,
  state: ExactPlanState,
): ProcessError | undefined {
  switch (action.kind) {
    case "open":
      return applyExactOpen(action, state);
    case "close":
      return applyExactClose(action.fd, state);
    case "closefrom":
      applyExactCloseFrom(action.lowFd, state);
      return undefined;
    case "dup2":
      return applyExactDup2(action.oldFd, action.newFd, state);
    case "chdir":
      state.needsKernelStage = true;
      state.hasFallibleKernelPrefix = true;
      state.cwdStaged = true;
      state.kernelActions.push(action);
      return undefined;
    case "fchdir": {
      const slot = state.table.get(action.fd);
      if (!slot) return new ProcessError(ProcessErrno.BADF, `bad file descriptor ${action.fd}`);
      if (slot.kind !== "vfs") return new ProcessError(ERRNO_NOTDIR, "not a directory");
      state.needsKernelStage = true;
      state.hasFallibleKernelPrefix = true;
      state.cwdStaged = true;
      state.kernelActions.push({ kind: "fchdir", fd: slot.kernelFd });
      return undefined;
    }
  }
}

/**
 * Simulate guest-numbered `posix_spawn` file actions and translate VFS operations into
 * kernel-fd `STAGE_CONTEXT` actions while preserving exact POSIX error precedence.
 */
export function planExactStage(
  bindings: readonly OwnerWireBinding[],
  resources: readonly CommittedResource[],
  actions: readonly StageFileAction[] | undefined,
): ExactStagePlan {
  const state = seedExactState(bindings, resources);
  const list = actions ?? [];
  for (let index = 0; index < list.length; index++) {
    const error = applyExactAction(list[index]!, state);
    if (!error) continue;
    if (!state.hasFallibleKernelPrefix) throw error;
    return {
      kernelActions: state.kernelActions,
      slots: state.table,
      needsKernelStage: true,
      cwdStaged: state.cwdStaged,
      deferredError: error,
    };
  }
  for (const [fd, slot] of Array.from(state.table.entries())) {
    if (!slot.cloexec) continue;
    state.table.delete(fd);
    if (slot.kind === "vfs") releaseKernelFdRef(state, slot.kernelFd);
  }
  for (const slot of state.table.values()) {
    if (slot.kind !== "vfs") continue;
    if (state.kernelCloexecCleared.has(slot.kernelFd)) continue;
    state.kernelCloexecCleared.add(slot.kernelFd);
    state.kernelActions.push({ kind: "dup2", oldFd: slot.kernelFd, newFd: slot.kernelFd });
  }
  return {
    kernelActions: state.kernelActions,
    slots: state.table,
    needsKernelStage: state.needsKernelStage,
    cwdStaged: state.cwdStaged,
  };
}

function compactImplicitPreopens(table: Map<number, ExactSlot>): void {
  const implicitFds: number[] = [];
  for (const [fd, slot] of table.entries()) {
    if (slot.implicitPreopen) implicitFds.push(fd);
  }
  implicitFds.sort((a, b) => a - b);
  for (let index = 0; index < implicitFds.length; index++) {
    const current = implicitFds[index]!;
    let target = 3;
    while (target < current && table.has(target)) target++;
    if (target >= current) continue;
    const slot = table.get(current)!;
    table.delete(current);
    table.set(target, slot);
  }
}

function checkNamedPreopens(table: ReadonlyMap<number, ExactSlot>): void {
  for (const [fd, slot] of table.entries()) {
    if (!slot.namedPreopen || slot.preopen === undefined || fd < 3) continue;
    for (let hole = 3; hole < fd; hole++) {
      if (!table.has(hole)) {
        throw new ProcessError(
          ProcessErrno.INVAL,
          `named preopen at descriptor ${fd} sits behind empty slot ${hole}`,
        );
      }
    }
  }
}

function collectDroppedReservations(
  originalResources: readonly CommittedResource[],
  usedOriginalIndices: ReadonlySet<number>,
): { readonly resources: unknown[]; readonly droppedReservations: Set<PipeReservation> } {
  const resources: unknown[] = [];
  const droppedReservations = new Set<PipeReservation>();
  for (let index = 0; index < originalResources.length; index++) {
    const original = originalResources[index]!;
    if (usedOriginalIndices.has(index)) {
      resources.push(original);
      continue;
    }
    resources.push({ kind: "dropped" });
    if (original.kind === "pipe") droppedReservations.add(original.reservation);
    else if (original.kind === "pty") {
      droppedReservations.add(original.read);
      droppedReservations.add(original.write);
    }
  }
  return { resources, droppedReservations };
}

function resolveVfsReference(
  slot: ExactVfsSlot,
  live: StageVfsEntry,
  usedOriginalIndices: ReadonlySet<number>,
  stagedRefByKfd: Map<number, number>,
  resources: unknown[],
): number {
  if (
    slot.originalIndex !== undefined &&
    slot.kernelFd === slot.originalKernelFd &&
    usedOriginalIndices.has(slot.originalIndex)
  ) {
    return slot.originalIndex;
  }
  const existingRef = stagedRefByKfd.get(live.fd);
  if (existingRef !== undefined) return existingRef;
  const reference = resources.length;
  resources.push({ kind: "vfs-staged", resource: live.resource, kernelFd: live.fd });
  stagedRefByKfd.set(live.fd, reference);
  return reference;
}

function exactSlotRights(
  slot: ExactVfsSlot,
  live: StageVfsEntry,
): { readonly rightsBase: bigint; readonly rightsInheriting: bigint } {
  if (slot.rightsBase !== undefined) {
    return {
      rightsBase: slot.rightsBase,
      rightsInheriting: live.resource === "directory" ? (slot.rightsInheriting ?? 0n) : 0n,
    };
  }
  const base =
    live.resource === "directory" && (live.rights & FD_RIGHT_STAT) !== 0n
      ? RIGHTS_ALL
      : kernelRightsToWasiMask(live.rights);
  return {
    rightsBase: base,
    rightsInheriting: live.resource === "directory" ? base : 0n,
  };
}

function buildExactBinding(
  fd: number,
  slot: ExactSlot,
  vfsByFd: ReadonlyMap<number, StageVfsEntry>,
  usedOriginalIndices: ReadonlySet<number>,
  stagedRefByKfd: Map<number, number>,
  resources: unknown[],
): WorkerDescriptorBinding | undefined {
  if (slot.kind === "non-vfs") {
    return {
      fd,
      reference: slot.originalIndex,
      rightsBase: slot.rightsBase,
      rightsInheriting: slot.rightsInheriting,
      ...(slot.preopen === undefined ? {} : { preopen: slot.preopen }),
    };
  }
  const live = vfsByFd.get(slot.kernelFd);
  if (!live) return undefined;
  const reference = resolveVfsReference(slot, live, usedOriginalIndices, stagedRefByKfd, resources);
  const { rightsBase, rightsInheriting } = exactSlotRights(slot, live);
  return {
    fd,
    reference,
    rightsBase,
    rightsInheriting,
    ...(slot.preopen === undefined ? {} : { preopen: slot.preopen }),
  };
}

/**
 * Compact implicit preopens into holes >= 3, reject named preopens behind a hole, drop unused
 * original resources/reservations, and emit the child's exact guest bindings.
 */
export function finalizeExactStage(
  plan: ExactStagePlan,
  originalResources: readonly CommittedResource[],
  reservations: readonly HeldPipeReservation[],
  staged: StageContextResult | undefined,
): ExactStageFinalized {
  const table = new Map(plan.slots);
  compactImplicitPreopens(table);
  checkNamedPreopens(table);
  const vfsByFd = new Map<number, StageVfsEntry>();
  const vfsEntries = staged?.vfsEntries ?? [];
  for (let index = 0; index < vfsEntries.length; index++) {
    const entry = vfsEntries[index]!;
    vfsByFd.set(entry.fd, entry);
  }
  const usedOriginalIndices = new Set<number>();
  for (const slot of table.values()) {
    if (slot.kind === "non-vfs") {
      usedOriginalIndices.add(slot.originalIndex);
      continue;
    }
    if (
      slot.originalIndex !== undefined &&
      slot.kernelFd === slot.originalKernelFd &&
      vfsByFd.has(slot.kernelFd)
    ) {
      usedOriginalIndices.add(slot.originalIndex);
    }
  }
  const { resources, droppedReservations } = collectDroppedReservations(
    originalResources,
    usedOriginalIndices,
  );
  const unusedReservations = reservations.filter((held) =>
    droppedReservations.has(held.reservation),
  );
  const stagedRefByKfd = new Map<number, number>();
  const bindings: WorkerDescriptorBinding[] = [];
  for (const [fd, slot] of table.entries()) {
    const binding = buildExactBinding(
      fd,
      slot,
      vfsByFd,
      usedOriginalIndices,
      stagedRefByKfd,
      resources,
    );
    if (binding) bindings.push(binding);
  }
  bindings.sort((a, b) => a.fd - b.fd);
  return { bindings, resources, unusedReservations };
}

import { EIO, EMFILE, ENOTCAPABLE, ENOTDIR } from "../../core/control/errno.js"
import {
  openRequestedWasiRights,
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
} from "../../core/rights.js"
import {
  StageGuestFdFlag,
  type StageContextRequest,
  type StageContextResult,
  type StageFileAction,
  type StageGuestFdSpec,
  type StageVfsEntry,
} from "../../vfs/kernel/process-table.js"
import {
  FD_RIGHT_LOCK,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SEEK,
  FD_RIGHT_SET_FLAGS,
  FD_RIGHT_SOCK_SHUTDOWN,
  FD_RIGHT_STAT,
  FD_RIGHT_SYNC,
  FD_RIGHT_WRITE,
  MAX_OPEN_FDS_PER_PROCESS,
} from "../../vfs/kernel/slot-table.js"
import { socketKernelRightsToWasiMask } from "../../vfs/kernel/socket-rights.js"
import type { OpenOptions } from "../../vfs/types.js"
import { PipeDirection } from "../../core/slot-kind.js"
import { ProcessErrno, ProcessError } from "../types.js"
import type { WorkerDescriptorBinding } from "../worker-client.js"
import {
  isKernelSlotResource,
  UntransferableReason,
  type CommittedResource,
  type WirePipe,
} from "./attachment.js"
import type { OwnerWireBinding } from "./request-codec.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { OpenAccess } from "../../core/open-access.js"
import { SyntheticKind } from "../../core/synthetic-names.js"
import { syntheticFileCode, syntheticFileText } from "../../core/synthetic-files.js"
import { StageActionKind } from "../../vfs/kernel/stage-action-kind.js"
import { ResourceKind } from "./resource-kind.js"

const KERNEL_MUTATE_RIGHTS = FD_RIGHT_WRITE | FD_RIGHT_STAT
const KERNEL_POLL_RIGHTS = FD_RIGHT_POLL | FD_RIGHT_STAT | FD_RIGHT_SEEK

/** Resource entry during exact-spawn staging before surviving non-VFS holds are allocated. */
export type ExactStageResource =
  | CommittedResource
  | { readonly kind: "deferred-pipe"; readonly end: WirePipe }
  | { readonly kind: "deferred-tty"; readonly endpointId: number; readonly viaCtty?: boolean }

/**
 * Map a kernel `FD_RIGHT_*` mask additively to its exact WASI rights mask so nonzero restricted
 * masks attenuate both `rightsBase` and `rightsInheriting` rather than granting full rights.
 */
export function kernelRightsToWasiMask(
  rights: bigint,
  resource: StageVfsEntry["resource"] = "file",
): bigint {
  if (resource === NodeKinds.SOCKET) return socketKernelRightsToWasiMask(rights)
  let mask = 0n
  if ((rights & FD_RIGHT_READ) !== 0n) mask |= RIGHT_FD_READ | RIGHT_FD_READDIR
  if ((rights & FD_RIGHT_WRITE) !== 0n) {
    mask |= RIGHT_FD_WRITE | RIGHT_FD_ALLOCATE | RIGHT_FD_FILESTAT_SET_SIZE
  }
  if ((rights & FD_RIGHT_SEEK) !== 0n) mask |= RIGHT_FD_SEEK | RIGHT_FD_TELL
  if ((rights & FD_RIGHT_STAT) !== 0n) {
    mask |=
      RIGHT_FD_FILESTAT_GET |
      RIGHT_PATH_FILESTAT_GET |
      RIGHT_PATH_READLINK |
      RIGHT_PATH_OPEN |
      RIGHT_FD_ADVISE
  }
  if ((rights & FD_RIGHT_SET_FLAGS) !== 0n) mask |= RIGHT_FD_FDSTAT_SET_FLAGS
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
      RIGHTS_SET_MODE
  }
  if ((rights & FD_RIGHT_SYNC) !== 0n) mask |= RIGHT_FD_SYNC | RIGHT_FD_DATASYNC
  if ((rights & KERNEL_POLL_RIGHTS) === KERNEL_POLL_RIGHTS) mask |= RIGHT_POLL_FD_READWRITE
  if ((rights & FD_RIGHT_SOCK_SHUTDOWN) !== 0n) mask |= RIGHT_SOCK_SHUTDOWN
  return mask
}

interface ExactVfsSlot {
  readonly kind: typeof ResourceKind.VFS
  readonly resource?: "file" | "directory" | "socket" | typeof ResourceKind.ENDPOINT
  readonly kernelFd: number
  readonly originalIndex?: number
  readonly originalKernelFd?: number
  readonly rightsBase?: bigint
  readonly rightsInheriting?: bigint
  /** Inheriting rights ceiling from the root preopen that authorized an `open` file action. */
  readonly actionRootCap?: bigint
  readonly preopen?: string
  implicitPreopen: boolean
  namedPreopen: boolean
  cloexec: boolean
}

interface ExactNonVfsSlot {
  readonly kind: "non-vfs"
  readonly originalIndex: number
  readonly rightsBase: bigint
  readonly rightsInheriting: bigint
  readonly preopen?: string
  implicitPreopen: boolean
  namedPreopen: boolean
  cloexec: boolean
}

interface ExactUntransferableSlot {
  readonly kind: typeof ResourceKind.UNTRANSFERABLE
  readonly reason: UntransferableReason
  readonly preopen?: string
  implicitPreopen: boolean
  namedPreopen: boolean
  cloexec: boolean
}

type ExactSlot = ExactVfsSlot | ExactNonVfsSlot | ExactUntransferableSlot

export interface ExactStagePlan {
  readonly kernelActions: readonly StageFileAction[]
  readonly sourceKernelFds: readonly number[]
  readonly initialGuestFds?: readonly StageGuestFdSpec[]
  readonly slots: ReadonlyMap<number, ExactSlot>
  readonly needsKernelStage: boolean
  readonly cwdStaged: boolean
  readonly deferredError?: ProcessError
}

export interface ExactStageFinalized {
  readonly bindings: WorkerDescriptorBinding[]
  readonly resources: ExactStageResource[]
}

interface ExactPlanState {
  readonly table: Map<number, ExactSlot>
  readonly kernelFdRefs: Map<number, number>
  readonly usedKernelFds: Set<number>
  readonly kernelCloexecCleared: Set<number>
  readonly kernelActions: StageFileAction[]
  highWater: number
  needsKernelStage: boolean
  hasFallibleKernelPrefix: boolean
  cwdStaged: boolean
}

function seedExactState(
  bindings: readonly OwnerWireBinding[],
  resources: readonly ExactStageResource[],
): ExactPlanState {
  const table = new Map<number, ExactSlot>()
  const kernelFdRefs = new Map<number, number>()
  const usedKernelFds = new Set<number>()
  let maxKernelFd = -1
  for (let index = 0; index < bindings.length; index++) {
    const binding = bindings[index]!
    const resource = resources[binding.reference]
    const hasPreopen = binding.preopen !== undefined
    if (isKernelSlotResource(resource)) {
      table.set(binding.fd, {
        kind: ResourceKind.VFS,
        resource: resource.kind === ResourceKind.VFS ? resource.resource : resource.kind,
        kernelFd: resource.kernelFd,
        originalIndex: binding.reference,
        originalKernelFd: resource.kernelFd,
        rightsBase: binding.rightsBase,
        rightsInheriting: binding.rightsInheriting,
        ...(hasPreopen ? { preopen: binding.preopen } : {}),
        implicitPreopen: hasPreopen,
        namedPreopen: false,
        cloexec: binding.cloexec === true,
      })
      kernelFdRefs.set(resource.kernelFd, (kernelFdRefs.get(resource.kernelFd) ?? 0) + 1)
      usedKernelFds.add(resource.kernelFd)
      if (resource.kernelFd > maxKernelFd) maxKernelFd = resource.kernelFd
      continue
    }
    if (resource?.kind === ResourceKind.UNTRANSFERABLE) {
      table.set(binding.fd, {
        kind: ResourceKind.UNTRANSFERABLE,
        reason: resource.reason,
        ...(hasPreopen ? { preopen: binding.preopen } : {}),
        implicitPreopen: hasPreopen,
        namedPreopen: false,
        cloexec: binding.cloexec === true,
      })
      continue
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
    })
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
  }
}

function allocateKernelFd(state: ExactPlanState): number | ProcessError {
  if (state.highWater < MAX_OPEN_FDS_PER_PROCESS) {
    const kfd = state.highWater++
    state.usedKernelFds.add(kfd)
    return kfd
  }
  for (let candidate = 0; candidate < MAX_OPEN_FDS_PER_PROCESS; candidate++) {
    if (state.usedKernelFds.has(candidate)) continue
    state.usedKernelFds.add(candidate)
    return candidate
  }
  return new ProcessError(EMFILE, "too many open kernel descriptors")
}

function findLiveRootPreopen(state: ExactPlanState): ExactVfsSlot | undefined {
  let root: ExactVfsSlot | undefined
  for (const slot of state.table.values()) {
    if (
      slot.kind === ResourceKind.VFS &&
      slot.preopen === "/" &&
      slot.resource === NodeKinds.DIRECTORY
    ) {
      root = slot
    }
  }
  return root
}

function checkRootOpenAuthority(
  root: ExactVfsSlot | undefined,
  action: Extract<StageFileAction, { readonly kind: "open" }>,
): ProcessError | undefined {
  if (!root) return new ProcessError(ENOTCAPABLE, "open file action requires a root preopen")
  const base = root.rightsBase ?? 0n
  const inherit = root.rightsInheriting ?? 0n
  if ((base & RIGHT_PATH_OPEN) === 0n) {
    return new ProcessError(ENOTCAPABLE, "root preopen lacks path_open right")
  }
  if (action.options.create && (base & RIGHT_PATH_CREATE_FILE) === 0n) {
    return new ProcessError(ENOTCAPABLE, "root preopen lacks path_create_file right")
  }
  if (
    action.options.truncate &&
    ((base & RIGHT_PATH_FILESTAT_SET_SIZE) === 0n || (inherit & RIGHT_FD_FILESTAT_SET_SIZE) === 0n)
  ) {
    return new ProcessError(ENOTCAPABLE, "root preopen lacks truncate right")
  }
  return checkRootOpenAccess(inherit, action.options)
}

function checkRootOpenAccess(inherit: bigint, options: OpenOptions): ProcessError | undefined {
  if (options.access === OpenAccess.READ) {
    const needed = options.directory ? RIGHT_FD_READDIR : RIGHT_FD_READ
    if ((inherit & needed) === 0n) {
      return new ProcessError(ENOTCAPABLE, "root preopen lacks read inheriting right")
    }
    return undefined
  }
  if (options.access === OpenAccess.WRITE && (inherit & RIGHT_FD_WRITE) === 0n) {
    return new ProcessError(ENOTCAPABLE, "root preopen lacks write inheriting right")
  }
  if (
    options.access === OpenAccess.READWRITE &&
    (inherit & (RIGHT_FD_READ | RIGHT_FD_WRITE)) !== (RIGHT_FD_READ | RIGHT_FD_WRITE)
  ) {
    return new ProcessError(ENOTCAPABLE, "root preopen lacks read/write inheriting rights")
  }
  return undefined
}

function checkRootCwdAuthority(root: ExactVfsSlot | undefined): ProcessError | undefined {
  if (!root || ((root.rightsBase ?? 0n) & RIGHT_PATH_FILESTAT_GET) === 0n) {
    return new ProcessError(ENOTCAPABLE, "cwd file action requires root path_filestat_get right")
  }
  return undefined
}

function openKernelRightsFor(access: OpenOptions["access"], rootInheriting: bigint): bigint {
  let rights = FD_RIGHT_STAT | FD_RIGHT_LOCK
  if ((rootInheriting & (RIGHT_FD_SEEK | RIGHT_FD_TELL)) !== 0n) rights |= FD_RIGHT_SEEK
  if ((rootInheriting & (RIGHT_FD_SYNC | RIGHT_FD_DATASYNC)) !== 0n) rights |= FD_RIGHT_SYNC
  if ((rootInheriting & RIGHT_POLL_FD_READWRITE) !== 0n) rights |= FD_RIGHT_POLL
  if ((rootInheriting & RIGHT_FD_FDSTAT_SET_FLAGS) !== 0n) rights |= FD_RIGHT_SET_FLAGS
  if (
    (access === OpenAccess.READ || access === OpenAccess.READWRITE) &&
    (rootInheriting & (RIGHT_FD_READ | RIGHT_FD_READDIR)) !== 0n
  ) {
    rights |= FD_RIGHT_READ
  }
  if (
    (access === OpenAccess.WRITE || access === OpenAccess.READWRITE) &&
    (rootInheriting & RIGHT_FD_WRITE) !== 0n
  ) {
    rights |= FD_RIGHT_WRITE
  }
  return rights
}

function canReuseTargetKernelFd(state: ExactPlanState, slot: ExactSlot | undefined): boolean {
  return slot?.kind === ResourceKind.VFS && state.kernelFdRefs.get(slot.kernelFd) === 1
}

function releaseKernelFdRef(state: ExactPlanState, kernelFd: number): void {
  const remaining = (state.kernelFdRefs.get(kernelFd) ?? 0) - 1
  if (remaining > 0) {
    state.kernelFdRefs.set(kernelFd, remaining)
    return
  }
  state.kernelFdRefs.delete(kernelFd)
  state.usedKernelFds.delete(kernelFd)
  state.kernelCloexecCleared.delete(kernelFd)
  state.kernelActions.push({ kind: StageActionKind.CLOSE, fd: kernelFd })
}

function pipeModeOf(resource: ExactStageResource | undefined): PipeDirection | undefined {
  if (resource?.kind === NodeKinds.PIPE) return resource.reservation.mode
  if (resource?.kind === "deferred-pipe") return resource.end.mode
  return undefined
}

function buildInitialGuestFds(
  bindings: readonly OwnerWireBinding[],
  resources: readonly ExactStageResource[],
): StageGuestFdSpec[] {
  const specs: StageGuestFdSpec[] = []
  for (let index = 0; index < bindings.length; index++) {
    const binding = bindings[index]!
    const resource = resources[binding.reference]
    let rightsBase = binding.rightsBase
    const rightsInheriting = binding.rightsInheriting
    let flags = 0
    if (isKernelSlotResource(resource)) {
      specs.push({
        guestFd: binding.fd,
        flags: StageGuestFdFlag.IS_VFS,
        ref: resource.kernelFd,
        rightsBase,
        rightsInheriting,
      })
      continue
    }
    // The kernel reopens an inherited synthetic file by its table code (`/dev/fd/N`).
    if (resource?.kind === ResourceKind.SYNTHETIC_FILE) {
      specs.push({
        guestFd: binding.fd,
        flags: StageGuestFdFlag.IS_SYNTHETIC_FILE,
        ref: syntheticFileCode(resource.file),
        rightsBase,
        rightsInheriting,
      })
      continue
    }
    const pipeMode = pipeModeOf(resource)
    if (pipeMode !== undefined) {
      rightsBase &= pipeMode === PipeDirection.READ ? ~RIGHT_FD_WRITE : ~RIGHT_FD_READ
    } else if (resource?.kind === ResourceKind.UNTRANSFERABLE) {
      flags |= StageGuestFdFlag.IS_UNTRANSFERABLE
    }
    specs.push({
      guestFd: binding.fd,
      flags,
      ref: binding.reference,
      rightsBase,
      rightsInheriting,
    })
  }
  return specs
}

function applyExactOpen(
  action: Extract<StageFileAction, { readonly kind: "open" }>,
  state: ExactPlanState,
): ProcessError | undefined {
  const root = findLiveRootPreopen(state)
  const denied = checkRootOpenAuthority(root, action)
  if (denied) return denied
  const rootInheriting = root!.rightsInheriting ?? 0n
  const requestedWasi = openRequestedWasiRights(action.options.access, rootInheriting)
  const existing = state.table.get(action.targetFd)
  const reuseInPlace = canReuseTargetKernelFd(state, existing)
  const targetKernelFd = reuseInPlace
    ? (existing as ExactVfsSlot).kernelFd
    : allocateKernelFd(state)
  if (targetKernelFd instanceof ProcessError) return targetKernelFd
  // Reuse keeps the number reserved, but closes its old description before path lookup.
  // The kernel closes the authorizing root inside OPEN, immediately after validating it.
  if (reuseInPlace && targetKernelFd !== root!.kernelFd) {
    state.kernelActions.push({ kind: StageActionKind.CLOSE, fd: targetKernelFd })
  }
  if (!reuseInPlace && existing?.kind === ResourceKind.VFS)
    releaseKernelFdRef(state, existing.kernelFd)
  // Even when another binding keeps the description alive, /dev/fd must lose this guest fd.
  if (existing) state.kernelActions.push({ kind: StageActionKind.GUEST_CLOSE, fd: action.targetFd })
  state.needsKernelStage = true
  state.hasFallibleKernelPrefix = true
  state.kernelActions.push({
    ...action,
    targetFd: targetKernelFd,
    rootFd: root!.kernelFd,
    rights: openKernelRightsFor(action.options.access, rootInheriting),
    wasiRightsBase: requestedWasi.base,
    wasiRightsInheriting: requestedWasi.inheriting,
    guestFd: action.targetFd,
  })
  state.kernelFdRefs.set(targetKernelFd, 1)
  if (action.cloexec) state.kernelCloexecCleared.delete(targetKernelFd)
  else state.kernelCloexecCleared.add(targetKernelFd)
  state.table.set(action.targetFd, {
    kind: ResourceKind.VFS,
    kernelFd: targetKernelFd,
    actionRootCap: rootInheriting,
    implicitPreopen: false,
    namedPreopen: false,
    cloexec: action.cloexec,
  })
  return undefined
}

function applyExactClose(
  fd: number,
  state: ExactPlanState,
  trackGuestFds: boolean,
): ProcessError | undefined {
  const existing = state.table.get(fd)
  if (!existing) return new ProcessError(ProcessErrno.BADF, `bad file descriptor ${fd}`)
  state.table.delete(fd)
  if (existing.kind === ResourceKind.VFS) releaseKernelFdRef(state, existing.kernelFd)
  if (trackGuestFds) state.kernelActions.push({ kind: StageActionKind.GUEST_CLOSE, fd })
  return undefined
}

function applyExactCloseFrom(lowFd: number, state: ExactPlanState, trackGuestFds: boolean): void {
  for (const [fd, slot] of Array.from(state.table.entries())) {
    if (fd < lowFd) continue
    state.table.delete(fd)
    if (slot.kind === ResourceKind.VFS) releaseKernelFdRef(state, slot.kernelFd)
  }
  if (trackGuestFds) state.kernelActions.push({ kind: StageActionKind.GUEST_CLOSE_FROM, lowFd })
}

function applyExactDup2(
  oldFd: number,
  newFd: number,
  state: ExactPlanState,
  trackGuestFds: boolean,
): ProcessError | undefined {
  const source = state.table.get(oldFd)
  if (!source) return new ProcessError(ProcessErrno.BADF, `bad file descriptor ${oldFd}`)
  if (oldFd === newFd) {
    source.cloexec = false
    if (source.preopen !== undefined) {
      source.implicitPreopen = false
      source.namedPreopen = true
    }
    if (source.kind === ResourceKind.VFS && !state.kernelCloexecCleared.has(source.kernelFd)) {
      state.kernelCloexecCleared.add(source.kernelFd)
      state.kernelActions.push({
        kind: StageActionKind.DUP2,
        oldFd: source.kernelFd,
        newFd: source.kernelFd,
      })
    }
    return undefined
  }
  const replaced = state.table.get(newFd)
  if (source.kind !== ResourceKind.VFS) {
    if (replaced?.kind === ResourceKind.VFS) releaseKernelFdRef(state, replaced.kernelFd)
    state.table.set(newFd, {
      ...source,
      implicitPreopen: false,
      namedPreopen: source.preopen !== undefined,
      cloexec: false,
    })
    if (trackGuestFds) state.kernelActions.push({ kind: StageActionKind.GUEST_DUP2, oldFd, newFd })
    return undefined
  }
  const reuseInPlace = canReuseTargetKernelFd(state, replaced)
  const targetKernelFd = reuseInPlace
    ? (replaced as ExactVfsSlot).kernelFd
    : allocateKernelFd(state)
  if (targetKernelFd instanceof ProcessError) return targetKernelFd
  state.needsKernelStage = true
  state.kernelActions.push({
    kind: StageActionKind.DUP2,
    oldFd: source.kernelFd,
    newFd: targetKernelFd,
  })
  if (!reuseInPlace && replaced?.kind === ResourceKind.VFS)
    releaseKernelFdRef(state, replaced.kernelFd)
  state.kernelFdRefs.set(targetKernelFd, 1)
  state.kernelCloexecCleared.add(targetKernelFd)
  state.table.set(newFd, {
    kind: ResourceKind.VFS,
    ...(source.resource === undefined ? {} : { resource: source.resource }),
    kernelFd: targetKernelFd,
    ...(source.rightsBase === undefined ? {} : { rightsBase: source.rightsBase }),
    ...(source.rightsInheriting === undefined ? {} : { rightsInheriting: source.rightsInheriting }),
    ...(source.actionRootCap === undefined ? {} : { actionRootCap: source.actionRootCap }),
    ...(source.preopen === undefined ? {} : { preopen: source.preopen }),
    implicitPreopen: false,
    namedPreopen: source.preopen !== undefined,
    cloexec: false,
  })
  if (trackGuestFds) {
    state.kernelActions.push({
      kind: StageActionKind.GUEST_DUP2,
      oldFd,
      newFd,
      kernelFd: targetKernelFd,
    })
  }
  return undefined
}

function applyExactChdir(path: string, state: ExactPlanState): ProcessError | undefined {
  const root = findLiveRootPreopen(state)
  const denied = checkRootCwdAuthority(root)
  if (denied) return denied
  state.needsKernelStage = true
  state.hasFallibleKernelPrefix = true
  state.cwdStaged = true
  state.kernelActions.push({ kind: StageActionKind.CHDIR, path, rootFd: root!.kernelFd })
  return undefined
}

function applyExactFchdir(fd: number, state: ExactPlanState): ProcessError | undefined {
  const slot = state.table.get(fd)
  if (!slot) return new ProcessError(ProcessErrno.BADF, `bad file descriptor ${fd}`)
  if (
    slot.kind !== ResourceKind.VFS ||
    slot.resource === NodeKinds.FILE ||
    slot.resource === NodeKinds.SOCKET ||
    slot.resource === ResourceKind.ENDPOINT
  ) {
    return new ProcessError(ENOTDIR, "not a directory")
  }
  const root = findLiveRootPreopen(state)
  const denied = checkRootCwdAuthority(root)
  if (denied) return denied
  state.needsKernelStage = true
  state.hasFallibleKernelPrefix = true
  state.cwdStaged = true
  state.kernelActions.push({
    kind: StageActionKind.FCHDIR,
    fd: slot.kernelFd,
    rootFd: root!.kernelFd,
  })
  return undefined
}

function applyExactAction(
  action: StageFileAction,
  state: ExactPlanState,
  trackGuestFds: boolean,
): ProcessError | undefined {
  switch (action.kind) {
    case StageActionKind.OPEN:
      return applyExactOpen(action, state)
    case StageActionKind.CLOSE:
      return applyExactClose(action.fd, state, trackGuestFds)
    case StageActionKind.CLOSEFROM:
      applyExactCloseFrom(action.lowFd, state, trackGuestFds)
      return undefined
    case StageActionKind.DUP2:
      return applyExactDup2(action.oldFd, action.newFd, state, trackGuestFds)
    case StageActionKind.CHDIR:
      return applyExactChdir(action.path, state)
    case StageActionKind.FCHDIR:
      return applyExactFchdir(action.fd, state)
    case StageActionKind.GUEST_CLOSE:
    case StageActionKind.GUEST_DUP2:
    case StageActionKind.GUEST_CLOSE_FROM:
      return undefined
  }
}

function survivingUntransferableError(
  table: ReadonlyMap<number, ExactSlot>,
): ProcessError | undefined {
  for (const slot of table.values()) {
    if (slot.kind !== ResourceKind.UNTRANSFERABLE) continue
    if (slot.reason === UntransferableReason.SOCKET) {
      return new ProcessError(ProcessErrno.NOTSUP, "socket inheritance is unsupported")
    }
    return new ProcessError(ProcessErrno.INVAL, "untransferable descriptor survived staging")
  }
  return undefined
}

function lastOpenActionIndex(list: readonly StageFileAction[]): number {
  for (let index = list.length - 1; index >= 0; index--) {
    if (list[index]!.kind === StageActionKind.OPEN) return index
  }
  return -1
}

/**
 * Simulate guest-numbered `posix_spawn` file actions and translate VFS operations into
 * kernel-fd `STAGE_CONTEXT` actions while preserving exact POSIX error precedence.
 */
export function planExactStage(
  bindings: readonly OwnerWireBinding[],
  resources: readonly ExactStageResource[],
  actions: readonly StageFileAction[] | undefined,
  stage?: Pick<StageContextRequest, "dropCloexec">,
): ExactStagePlan {
  const state = seedExactState(bindings, resources)
  const sourceKernelFds = Array.from(state.usedKernelFds)
  sourceKernelFds.sort((a, b) => a - b)
  if (stage?.dropCloexec === false) {
    const error = survivingUntransferableError(state.table)
    if (error) throw error
    // The same image resumes with the preopen numbers libc has already discovered.
    for (const slot of state.table.values()) slot.implicitPreopen = false
    return {
      kernelActions: [],
      sourceKernelFds,
      slots: state.table,
      needsKernelStage: true,
      cwdStaged: true,
    }
  }
  const list = actions ?? []
  const lastOpen = lastOpenActionIndex(list)
  const initialGuestFds = lastOpen >= 0 ? buildInitialGuestFds(bindings, resources) : undefined
  for (let index = 0; index < list.length; index++) {
    const error = applyExactAction(list[index]!, state, index <= lastOpen)
    if (!error) continue
    if (!state.hasFallibleKernelPrefix) throw error
    return {
      kernelActions: state.kernelActions,
      sourceKernelFds,
      ...(initialGuestFds === undefined ? {} : { initialGuestFds }),
      slots: state.table,
      needsKernelStage: true,
      cwdStaged: state.cwdStaged,
      deferredError: error,
    }
  }
  for (const [fd, slot] of Array.from(state.table.entries())) {
    if (!slot.cloexec) continue
    state.table.delete(fd)
    if (slot.kind === ResourceKind.VFS) releaseKernelFdRef(state, slot.kernelFd)
  }
  const transferError = survivingUntransferableError(state.table)
  if (transferError) {
    if (!state.hasFallibleKernelPrefix) throw transferError
    return {
      kernelActions: state.kernelActions,
      sourceKernelFds,
      ...(initialGuestFds === undefined ? {} : { initialGuestFds }),
      slots: state.table,
      needsKernelStage: true,
      cwdStaged: state.cwdStaged,
      deferredError: transferError,
    }
  }
  for (const slot of state.table.values()) {
    if (slot.kind !== ResourceKind.VFS) continue
    if (state.kernelCloexecCleared.has(slot.kernelFd)) continue
    state.kernelCloexecCleared.add(slot.kernelFd)
    state.kernelActions.push({
      kind: StageActionKind.DUP2,
      oldFd: slot.kernelFd,
      newFd: slot.kernelFd,
    })
  }
  return {
    kernelActions: state.kernelActions,
    sourceKernelFds,
    ...(initialGuestFds === undefined ? {} : { initialGuestFds }),
    slots: state.table,
    needsKernelStage: state.needsKernelStage,
    cwdStaged: state.cwdStaged,
  }
}

function compactImplicitPreopens(table: Map<number, ExactSlot>): void {
  const implicitFds: number[] = []
  for (const [fd, slot] of table.entries()) {
    if (slot.implicitPreopen) implicitFds.push(fd)
  }
  implicitFds.sort((a, b) => a - b)
  for (let index = 0; index < implicitFds.length; index++) {
    const current = implicitFds[index]!
    let target = 3
    while (target < current && table.has(target)) target++
    if (target >= current) continue
    const slot = table.get(current)!
    table.delete(current)
    table.set(target, slot)
  }
}

function assertNoHoleBefore(table: ReadonlyMap<number, ExactSlot>, fd: number): void {
  for (let hole = 3; hole < fd; hole++) {
    if (!table.has(hole)) {
      throw new ProcessError(
        ProcessErrno.INVAL,
        `named preopen at descriptor ${fd} sits behind empty slot ${hole}`,
      )
    }
  }
}

function checkNamedPreopens(table: ReadonlyMap<number, ExactSlot>): void {
  for (const [fd, slot] of table.entries()) {
    if (!slot.namedPreopen || slot.preopen === undefined || fd < 3) continue
    assertNoHoleBefore(table, fd)
  }
}

function collectDroppedResources(
  originalResources: readonly ExactStageResource[],
  usedOriginalIndices: ReadonlySet<number>,
): ExactStageResource[] {
  const resources: ExactStageResource[] = []
  for (let index = 0; index < originalResources.length; index++) {
    resources.push(
      usedOriginalIndices.has(index) ? originalResources[index]! : { kind: ResourceKind.DROPPED },
    )
  }
  return resources
}

interface ExactBindingContext {
  readonly vfsByFd: ReadonlyMap<number, StageVfsEntry>
  readonly originalResources: readonly ExactStageResource[]
  readonly usedOriginalIndices: ReadonlySet<number>
  readonly stagedRefByKfd: Map<number, number>
  readonly virtualRefByGroup: Map<number, number>
  readonly resources: ExactStageResource[]
  readonly rootMachineId: string | undefined
}

function resolveVfsReference(
  slot: ExactVfsSlot,
  live: StageVfsEntry,
  ctx: ExactBindingContext,
): number {
  if (live.resource === SyntheticKind.NULL_DEVICE) {
    const existingRef = ctx.virtualRefByGroup.get(live.virtualGroup)
    if (existingRef !== undefined) return existingRef
    const reference = ctx.resources.length
    ctx.resources.push({ kind: ResourceKind.NULL_DEVICE_STAGED, fdflags: live.fdflags })
    ctx.virtualRefByGroup.set(live.virtualGroup, reference)
    return reference
  }
  if (live.resource === SyntheticKind.SYNTHETIC_FILE) {
    const text = syntheticFileText(live.file, ctx.rootMachineId)
    if (text === undefined) {
      throw new ProcessError(EIO, `synthetic /etc/${live.file} opened on a root that lacks it`)
    }
    const existingRef = ctx.virtualRefByGroup.get(live.virtualGroup)
    if (existingRef !== undefined) return existingRef
    const reference = ctx.resources.length
    ctx.resources.push({
      kind: ResourceKind.SYNTHETIC_FILE_STAGED,
      file: live.file,
      text,
      fdflags: live.fdflags,
    })
    ctx.virtualRefByGroup.set(live.virtualGroup, reference)
    return reference
  }
  if (live.resource === "reopen-non-vfs") {
    const original = ctx.originalResources[live.sourceIndex]
    if (!original) {
      throw new ProcessError(EIO, `staged reopened resource index ${live.sourceIndex} out of range`)
    }
    return live.sourceIndex
  }
  if (
    slot.originalIndex !== undefined &&
    slot.kernelFd === slot.originalKernelFd &&
    ctx.usedOriginalIndices.has(slot.originalIndex)
  ) {
    return slot.originalIndex
  }
  const existingRef = ctx.stagedRefByKfd.get(live.fd)
  if (existingRef !== undefined) return existingRef
  const reference = ctx.resources.length
  ctx.resources.push({ kind: ResourceKind.VFS_STAGED, resource: live.resource, kernelFd: live.fd })
  ctx.stagedRefByKfd.set(live.fd, reference)
  return reference
}

function exactSlotRights(
  slot: ExactVfsSlot,
  live: StageVfsEntry,
): { readonly rightsBase: bigint; readonly rightsInheriting: bigint } {
  if (slot.rightsBase !== undefined) {
    const rightsBase =
      live.resource === NodeKinds.SOCKET
        ? slot.rightsBase & kernelRightsToWasiMask(live.rights, "socket")
        : slot.rightsBase
    return {
      rightsBase,
      rightsInheriting: live.resource === NodeKinds.DIRECTORY ? (slot.rightsInheriting ?? 0n) : 0n,
    }
  }
  if (live.wasiRightsBase !== undefined && live.wasiRightsInheriting !== undefined) {
    const rightsBase =
      live.resource === NodeKinds.SOCKET
        ? live.wasiRightsBase & kernelRightsToWasiMask(live.rights, "socket")
        : live.wasiRightsBase
    return {
      rightsBase,
      rightsInheriting: live.resource === NodeKinds.DIRECTORY ? live.wasiRightsInheriting : 0n,
    }
  }
  const kernelMask =
    live.resource === NodeKinds.DIRECTORY && (live.rights & FD_RIGHT_STAT) !== 0n
      ? RIGHTS_ALL | RIGHTS_SET_MODE
      : kernelRightsToWasiMask(live.rights, live.resource)
  const cap = slot.actionRootCap ?? 0n
  let base = kernelMask & cap
  if (live.resource === SyntheticKind.SYNTHETIC_FILE) base &= ~RIGHT_FD_WRITE
  return {
    rightsBase: base,
    rightsInheriting: live.resource === NodeKinds.DIRECTORY ? base : 0n,
  }
}

function buildExactBinding(
  fd: number,
  slot: ExactSlot,
  ctx: ExactBindingContext,
): WorkerDescriptorBinding {
  if (slot.kind === ResourceKind.UNTRANSFERABLE) {
    throw new ProcessError(
      slot.reason === UntransferableReason.SOCKET ? ProcessErrno.NOTSUP : ProcessErrno.INVAL,
      slot.reason === UntransferableReason.SOCKET
        ? "socket inheritance is unsupported"
        : "untransferable descriptor survived staging",
    )
  }
  if (slot.kind === "non-vfs") {
    return {
      fd,
      reference: slot.originalIndex,
      ...(slot.cloexec ? { cloexec: true } : {}),
      rightsBase: slot.rightsBase,
      rightsInheriting: slot.rightsInheriting,
      ...(slot.preopen === undefined ? {} : { preopen: slot.preopen }),
    }
  }
  const live = ctx.vfsByFd.get(slot.kernelFd)
  if (!live) {
    throw new ProcessError(
      EIO,
      `staged kernel descriptor ${slot.kernelFd} missing for guest fd ${fd}`,
    )
  }
  const reference = resolveVfsReference(slot, live, ctx)
  const { rightsBase, rightsInheriting } = exactSlotRights(slot, live)
  return {
    fd,
    reference,
    ...(slot.cloexec ? { cloexec: true } : {}),
    rightsBase,
    rightsInheriting,
    ...(slot.preopen === undefined ? {} : { preopen: slot.preopen }),
  }
}

function checkReopenedNonVfs(
  live: Extract<StageVfsEntry, { readonly resource: "reopen-non-vfs" }>,
  originalResources: readonly ExactStageResource[],
  usedOriginalIndices: Set<number>,
): void {
  const original = originalResources[live.sourceIndex]
  if (!original) {
    throw new ProcessError(EIO, `staged reopened resource index ${live.sourceIndex} out of range`)
  }
  if (original.kind === ResourceKind.UNTRANSFERABLE) {
    throw new ProcessError(
      original.reason === UntransferableReason.SOCKET ? ProcessErrno.NOTSUP : ProcessErrno.INVAL,
      original.reason === UntransferableReason.SOCKET
        ? "socket inheritance is unsupported"
        : "untransferable descriptor survived staging",
    )
  }
  usedOriginalIndices.add(live.sourceIndex)
}

/**
 * Compact implicit preopens into holes >= 3, reject named preopens behind a hole, drop unused
 * original resources, reconcile against the checked kernel stage result (enforcing strict set
 * equality between planned and staged kernel fds), and emit the child's exact guest bindings.
 */
export function finalizeExactStage(
  plan: ExactStagePlan,
  originalResources: readonly ExactStageResource[],
  staged: StageContextResult | undefined,
  rootMachineId?: string,
): ExactStageFinalized {
  const table = new Map(plan.slots)
  compactImplicitPreopens(table)
  checkNamedPreopens(table)
  const vfsByFd = new Map<number, StageVfsEntry>()
  const vfsEntries = staged?.vfsEntries ?? []
  for (let index = 0; index < vfsEntries.length; index++) {
    const entry = vfsEntries[index]!
    vfsByFd.set(entry.fd, entry)
  }
  const expectedKernelFds = new Set<number>()
  const usedOriginalIndices = new Set<number>()
  for (const slot of table.values()) {
    if (slot.kind === "non-vfs") {
      usedOriginalIndices.add(slot.originalIndex)
      continue
    }
    if (slot.kind !== ResourceKind.VFS) continue
    const live = vfsByFd.get(slot.kernelFd)
    if (!live) {
      throw new ProcessError(
        EIO,
        `staged kernel descriptor ${slot.kernelFd} missing from kernel result`,
      )
    }
    expectedKernelFds.add(slot.kernelFd)
    if (live.resource === "reopen-non-vfs") {
      checkReopenedNonVfs(live, originalResources, usedOriginalIndices)
      continue
    }
    if (
      (live.resource === NodeKinds.FILE ||
        live.resource === NodeKinds.DIRECTORY ||
        live.resource === NodeKinds.SOCKET ||
        live.resource === ResourceKind.ENDPOINT) &&
      slot.originalIndex !== undefined &&
      slot.kernelFd === slot.originalKernelFd
    ) {
      usedOriginalIndices.add(slot.originalIndex)
    }
  }
  for (const kernelFd of vfsByFd.keys()) {
    if (!expectedKernelFds.has(kernelFd)) {
      throw new ProcessError(
        EIO,
        `unexpected extra staged kernel descriptor ${kernelFd} in kernel result`,
      )
    }
  }
  const resources = collectDroppedResources(originalResources, usedOriginalIndices)
  const ctx: ExactBindingContext = {
    vfsByFd,
    originalResources,
    usedOriginalIndices,
    stagedRefByKfd: new Map(),
    virtualRefByGroup: new Map(),
    resources,
    rootMachineId,
  }
  const bindings: WorkerDescriptorBinding[] = []
  for (const [fd, slot] of table.entries()) {
    bindings.push(buildExactBinding(fd, slot, ctx))
  }
  bindings.sort((a, b) => a.fd - b.fd)
  return { bindings, resources }
}

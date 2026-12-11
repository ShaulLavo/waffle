import type { OpenOptions } from "../../vfs/types.js"
import type { StageFileAction, StagePreopenSpec } from "../../vfs/kernel/process-table.js"
import { PipeDirection } from "../../core/slot-kind.js"
import {
  CommandPrograms,
  checkedSearchPath,
  checkedSpawnAttributes,
  ProcessErrno,
  ProcessError,
  snapshotSpawnWorker,
  type DescriptorBinding,
} from "../types.js"
import { UntransferableReason, type WirePipe, type WireResource } from "./attachment.js"
import type { OwnerWireBinding } from "./request-codec.js"
import type { OwnerSpawnRequest } from "./spawn.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { OpenAccess } from "../../core/open-access.js"
import { isSyntheticFileName } from "../../core/synthetic-files.js"
import { StageActionKind } from "../../vfs/kernel/stage-action-kind.js"
import { TtyRole } from "../tty/table.js"
import { ResourceKind } from "./resource-kind.js"

const MAX_WIRE_FD = 0x7fff_ffff
const MAX_STAGE_RIGHTS = 0xffff_ffff_ffff_ffffn

const fail = (errno: number, message: string) => new ProcessError(errno, message)
const malformed = () => fail(ProcessErrno.INVAL, "malformed spawn request")
const malformedBinding = () => fail(ProcessErrno.INVAL, "malformed spawn descriptor binding")

/**
 * Copy a cloned array index by index. A structured clone keeps own string-keyed properties,
 * so the requester can shadow `map` or `every`; nothing here calls a method on its arrays.
 */
function copiedArray<T>(value: unknown, item: (entry: unknown) => T): T[] {
  if (!Array.isArray(value)) throw malformed()
  const length = value.length
  const copy: T[] = []
  for (let index = 0; index < length; index++) copy.push(item(value[index]))
  return copy
}

function checkedString(value: unknown): string {
  if (typeof value !== "string") throw malformed()
  return value
}

/** A program name or argument, which a C string holds: no NUL byte. */
function checkedProgramString(value: unknown): string {
  const text = checkedString(value)
  if (text.includes("\0")) throw fail(ProcessErrno.INVAL, "a program name or argument holds a NUL")
  return text
}

function checkedMode(value: unknown): PipeDirection {
  if (value !== PipeDirection.READ && value !== PipeDirection.WRITE) throw malformed()
  return value
}

/** A named pipe end, checked for shape before any ring word is read. */
function checkedPipe(value: unknown): WirePipe {
  const end = value as WirePipe
  if (
    !end ||
    typeof end !== "object" ||
    typeof end.pipeId !== "string" ||
    !Number.isInteger(end.slot) ||
    end.slot < 0 ||
    !Number.isInteger(end.incarnation) ||
    end.incarnation < 0
  )
    throw fail(ProcessErrno.INVAL, "malformed spawn pipe binding")
  return {
    pipeId: end.pipeId,
    mode: checkedMode(end.mode),
    slot: end.slot,
    incarnation: end.incarnation,
  }
}

function checkedOptionalSlotIncarnation(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw malformed()
  }
  return value
}

function checkedTtyResource(
  resource: Extract<WireResource, { readonly kind: typeof ResourceKind.TTY }>,
): Extract<WireResource, { readonly kind: typeof ResourceKind.TTY }> {
  if (resource.role !== TtyRole.MASTER && resource.role !== TtyRole.SLAVE) throw malformed()
  // Only a slave end may arrive through the controlling terminal or as the host terminal.
  const slave = resource.role === TtyRole.SLAVE
  if (resource.viaCtty !== undefined && (typeof resource.viaCtty !== "boolean" || !slave))
    throw malformed()
  const hostTerminalSlave = resource.hostTerminalSlave
  if (
    hostTerminalSlave !== undefined &&
    (typeof hostTerminalSlave !== "boolean" || !slave || resource.viaCtty === true)
  )
    throw malformed()
  if (!Number.isInteger(resource.slot) || resource.slot < 0) throw malformed()
  if (!Number.isInteger(resource.generation) || resource.generation <= 0) throw malformed()
  if (!Number.isInteger(resource.endpointId) || resource.endpointId <= 0) throw malformed()
  return {
    kind: ResourceKind.TTY,
    slot: resource.slot,
    generation: resource.generation,
    endpointId: resource.endpointId,
    role: resource.role,
    ...(resource.viaCtty ? { viaCtty: true } : {}),
    ...(resource.hostTerminalSlave ? { hostTerminalSlave: true } : {}),
  }
}

/** A synthetic `/etc` file travels as its table entry; the owner regenerates its text. */
function checkedSyntheticFile(
  resource: Extract<WireResource, { readonly kind: typeof ResourceKind.SYNTHETIC_FILE }>,
): WireResource {
  const { file, fdflags } = resource
  if (!isSyntheticFileName(file) || !Number.isInteger(fdflags)) throw malformed()
  return { kind: ResourceKind.SYNTHETIC_FILE, file, fdflags }
}

function checkedResource(value: unknown): WireResource {
  const resource = value as WireResource
  if (!resource || typeof resource !== "object") throw malformed()
  switch (resource.kind) {
    case ResourceKind.VFS: {
      if (
        (resource.resource !== NodeKinds.FILE && resource.resource !== NodeKinds.DIRECTORY) ||
        !Number.isSafeInteger(resource.kernelFd) ||
        resource.kernelFd < 0
      )
        throw malformed()
      const slotIncarnation = checkedOptionalSlotIncarnation(resource.slotIncarnation)
      return {
        kind: ResourceKind.VFS,
        resource: resource.resource,
        kernelFd: resource.kernelFd,
        ...(slotIncarnation !== undefined ? { slotIncarnation } : {}),
      }
    }
    case NodeKinds.SOCKET:
    case ResourceKind.ENDPOINT: {
      if (!Number.isSafeInteger(resource.kernelFd) || resource.kernelFd < 0) throw malformed()
      const slotIncarnation = checkedOptionalSlotIncarnation(resource.slotIncarnation)
      return {
        kind: resource.kind,
        kernelFd: resource.kernelFd,
        ...(slotIncarnation !== undefined ? { slotIncarnation } : {}),
      }
    }
    case NodeKinds.PIPE:
      return { kind: NodeKinds.PIPE, ...checkedPipe(resource) }
    case ResourceKind.TTY:
      return checkedTtyResource(resource)
    case ResourceKind.SYNTHETIC_FILE:
      return checkedSyntheticFile(resource)
    case ResourceKind.PLAIN:
      return { kind: ResourceKind.PLAIN, token: resource.token }
    case ResourceKind.PLAIN_ATTACHED:
      return { kind: ResourceKind.PLAIN_ATTACHED }
    case ResourceKind.UNTRANSFERABLE:
      if (
        resource.reason !== UntransferableReason.DROPPED &&
        resource.reason !== UntransferableReason.SOCKET
      )
        throw malformed()
      return { kind: ResourceKind.UNTRANSFERABLE, reason: resource.reason }
    default:
      throw malformed()
  }
}

function checkedFd(value: unknown): DescriptorBinding {
  const binding = value as DescriptorBinding
  if (!binding || typeof binding !== "object") throw malformed()
  return { child: binding.child, parent: binding.parent }
}

function checkedBinding(value: unknown, resources: number): OwnerWireBinding {
  const binding = value as OwnerWireBinding
  if (!binding || !Number.isInteger(binding.fd) || binding.fd < 0) throw malformedBinding()
  const reference = binding.reference
  if (!Number.isInteger(reference) || reference < 0 || reference >= resources)
    throw malformedBinding()
  if (typeof binding.rightsBase !== "bigint" || typeof binding.rightsInheriting !== "bigint")
    throw malformedBinding()
  if (binding.preopen !== undefined && typeof binding.preopen !== "string") throw malformedBinding()
  if (binding.cloexec !== undefined && typeof binding.cloexec !== "boolean")
    throw malformedBinding()
  return {
    fd: binding.fd,
    reference: binding.reference,
    rightsBase: binding.rightsBase,
    rightsInheriting: binding.rightsInheriting,
    ...(binding.preopen === undefined ? {} : { preopen: binding.preopen }),
    ...(binding.cloexec ? { cloexec: true } : {}),
  }
}

function checkedEnv(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw malformed()
  // Defined, not assigned: an own `__proto__` key is a valid variable name.
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, checkedString(entry)]),
  )
}

function checkedStageFd(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_WIRE_FD)
    throw malformed()
  return value
}

function checkedOptionalBool(value: unknown): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "boolean") throw malformed()
  return value
}

function checkedOptionalStageRights(value: unknown): bigint | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "bigint" || value < 0n || value > MAX_STAGE_RIGHTS) throw malformed()
  return value
}

function checkedOpenOptions(value: unknown): OpenOptions {
  if (!value || typeof value !== "object") throw malformed()
  const raw = value as OpenOptions
  if (
    raw.access !== OpenAccess.READ &&
    raw.access !== OpenAccess.WRITE &&
    raw.access !== OpenAccess.READWRITE &&
    raw.access !== OpenAccess.SEARCH
  )
    throw malformed()
  const mode = raw.mode
  if (mode !== undefined && (!Number.isInteger(mode) || mode < 0 || mode > 0xffff))
    throw malformed()
  const create = checkedOptionalBool(raw.create)
  const exclusive = checkedOptionalBool(raw.exclusive)
  const truncate = checkedOptionalBool(raw.truncate)
  const append = checkedOptionalBool(raw.append)
  const sync = checkedOptionalBool(raw.sync)
  const noFollow = checkedOptionalBool(raw.noFollow)
  const directory = checkedOptionalBool(raw.directory)
  return {
    access: raw.access,
    ...(create === undefined ? {} : { create }),
    ...(exclusive === undefined ? {} : { exclusive }),
    ...(truncate === undefined ? {} : { truncate }),
    ...(append === undefined ? {} : { append }),
    ...(sync === undefined ? {} : { sync }),
    ...(noFollow === undefined ? {} : { noFollow }),
    ...(directory === undefined ? {} : { directory }),
    ...(mode === undefined ? {} : { mode }),
  }
}

function checkedStageAction(value: unknown): StageFileAction {
  if (!value || typeof value !== "object") throw malformed()
  const action = value as StageFileAction
  switch (action.kind) {
    case StageActionKind.OPEN: {
      if (typeof action.cloexec !== "boolean" || typeof action.nonBlock !== "boolean")
        throw malformed()
      const rights = checkedOptionalStageRights(action.rights)
      return {
        kind: StageActionKind.OPEN,
        targetFd: checkedStageFd(action.targetFd),
        path: checkedString(action.path),
        options: checkedOpenOptions(action.options),
        cloexec: action.cloexec,
        nonBlock: action.nonBlock,
        ...(rights === undefined ? {} : { rights }),
      }
    }
    case StageActionKind.CLOSE:
      return { kind: StageActionKind.CLOSE, fd: checkedStageFd(action.fd) }
    case StageActionKind.DUP2:
      return {
        kind: StageActionKind.DUP2,
        oldFd: checkedStageFd(action.oldFd),
        newFd: checkedStageFd(action.newFd),
      }
    case StageActionKind.CHDIR:
      return { kind: StageActionKind.CHDIR, path: checkedString(action.path) }
    case StageActionKind.FCHDIR:
      return { kind: StageActionKind.FCHDIR, fd: checkedStageFd(action.fd) }
    case StageActionKind.CLOSEFROM:
      return { kind: StageActionKind.CLOSEFROM, lowFd: checkedStageFd(action.lowFd) }
    case StageActionKind.GUEST_CLOSE:
    case StageActionKind.GUEST_DUP2:
    case StageActionKind.GUEST_CLOSE_FROM:
      // Guest-table actions are planned by the owner from guest file actions, never requested.
      throw malformed()
    default:
      throw malformed()
  }
}

function checkedStagePreopen(value: unknown): StagePreopenSpec {
  if (!value || typeof value !== "object") throw malformed()
  const spec = value as StagePreopenSpec
  const minFd = spec.minFd === undefined ? undefined : checkedStageFd(spec.minFd)
  const rights = checkedOptionalStageRights(spec.rights)
  return {
    path: checkedString(spec.path),
    ...(minFd === undefined ? {} : { minFd }),
    ...(rights === undefined ? {} : { rights }),
  }
}

function checkedHostTerminalMaster(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > 0xffff_ffff)
    throw malformed()
  return value
}

function checkedHostPrograms(value: unknown): CommandPrograms {
  if (value !== CommandPrograms.BYTE_BACKED && value !== CommandPrograms.GUEST) throw malformed()
  return value
}

/** The request as it arrives: fields read without a typed check stay `unknown`. */
type ReceivedSpawnRequest = Omit<OwnerSpawnRequest, "launchData"> & {
  readonly launchData?: unknown
}

/** The requester is untrusted: accept only the documented shape, as a copy the owner owns. */
export function checkedRequest(raw: unknown): OwnerSpawnRequest {
  const request = raw as ReceivedSpawnRequest
  if (!request || typeof request !== "object") throw malformed()
  const executable = checkedProgramString(request.executable)
  const exactDescriptors = checkedOptionalBool(request.exactDescriptors)
  const observeStart = checkedOptionalBool(request.observeStart)
  const fds = copiedArray(request.fds, checkedFd)
  if (exactDescriptors && fds.length > 0)
    throw fail(ProcessErrno.INVAL, "exactDescriptors cannot be combined with fds")
  const signalMask = checkedOptionalStageRights(request.signalMask)
  const signalDefault = checkedOptionalStageRights(request.signalDefault)
  const searchPath = checkedSearchPath(request.searchPath, executable)
  const resources = copiedArray(request.resources, checkedResource)
  const stageActions =
    request.stageActions === undefined
      ? undefined
      : copiedArray(request.stageActions, checkedStageAction)
  const stagePreopens =
    request.stagePreopens === undefined
      ? undefined
      : copiedArray(request.stagePreopens, checkedStagePreopen)
  const attributes = checkedSpawnAttributes({
    processKind: request.processKind,
    pgroup: request.pgroup,
    setsid: request.setsid,
  })
  const hostTerminalMaster =
    request.hostTerminalMaster === undefined
      ? undefined
      : checkedHostTerminalMaster(request.hostTerminalMaster)
  const hostPrograms =
    request.hostPrograms === undefined ? undefined : checkedHostPrograms(request.hostPrograms)
  return {
    executable,
    ...(request.processKind === undefined ? {} : { processKind: request.processKind }),
    argv: copiedArray(request.argv, checkedProgramString),
    env: checkedEnv(request.env),
    cwd: request.cwd,
    job: request.job,
    ...(request.jobLifetime === undefined ? {} : { jobLifetime: request.jobLifetime }),
    fds,
    ...snapshotSpawnWorker(request.worker),
    ...(request.cgroup === undefined ? {} : { cgroup: request.cgroup }),
    bindings: copiedArray(request.bindings, (binding) => checkedBinding(binding, resources.length)),
    resources,
    // Only the literal `true` enables launch data.
    launchData: request.launchData === true,
    ...(exactDescriptors ? { exactDescriptors: true } : {}),
    ...(observeStart ? { observeStart: true } : {}),
    ...(signalMask === undefined ? {} : { signalMask }),
    ...(signalDefault === undefined ? {} : { signalDefault }),
    ...(stageActions === undefined ? {} : { stageActions }),
    ...(stagePreopens === undefined ? {} : { stagePreopens }),
    ...(searchPath === undefined ? {} : { searchPath }),
    ...(hostTerminalMaster === undefined ? {} : { hostTerminalMaster }),
    ...(hostPrograms === undefined ? {} : { hostPrograms }),
    ...attributes,
  }
}

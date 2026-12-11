import { MAX_DESCRIPTOR, type DescriptorTable } from "../../core/descriptors.js"
import type { StageFileAction } from "../../vfs/kernel/process-table.js"
import type { OpenOptions } from "../../vfs/types.js"
import { arrayAppend, arrayIsArray, objectHasOwn, objectValues } from "../intrinsics.ts"
import {
  checkedCgroup,
  checkedJobLifetime,
  checkedProcessCwd,
  checkedProcessKind,
  checkedSearchPath,
  checkedSpawnAttributes,
  ownCgroup,
  ProcessErrno,
  ProcessError,
  type DescriptorBinding,
  type SpawnRequest,
} from "../types.js"
import { OpenAccess } from "../../core/open-access.js"
import { StageActionKind } from "../../vfs/kernel/stage-action-kind.js"

const POSIX_O_APPEND = 0x0001
const POSIX_O_DSYNC = 0x0002
const POSIX_O_NONBLOCK = 0x0004
const POSIX_O_RSYNC = 0x0008
const POSIX_O_SYNC = 0x0010
const POSIX_O_CREAT = 0x1000
const POSIX_O_DIRECTORY = 0x2000
const POSIX_O_EXCL = 0x4000
const POSIX_O_TRUNC = 0x8000
const POSIX_O_NOFOLLOW = 0x01000000
const POSIX_O_EXEC = 0x02000000
const POSIX_O_RDONLY = 0x04000000
const POSIX_O_SEARCH = 0x08000000
const POSIX_O_WRONLY = 0x10000000
const POSIX_O_CLOEXEC = 0x20000000
const POSIX_O_NOCTTY = 0x40000000
const POSIX_O_RDWR = POSIX_O_RDONLY | POSIX_O_WRONLY
const POSIX_O_ACCMODE = POSIX_O_EXEC | POSIX_O_RDWR | POSIX_O_SEARCH
const POSIX_O_KNOWN =
  POSIX_O_APPEND |
  POSIX_O_DSYNC |
  POSIX_O_NONBLOCK |
  POSIX_O_RSYNC |
  POSIX_O_SYNC |
  POSIX_O_CREAT |
  POSIX_O_DIRECTORY |
  POSIX_O_EXCL |
  POSIX_O_TRUNC |
  POSIX_O_NOFOLLOW |
  POSIX_O_ACCMODE |
  POSIX_O_CLOEXEC |
  POSIX_O_NOCTTY
const SIGNAL_SET_PATTERN = /^(?:0|[1-9][0-9]*)$/
const MAX_SIGNAL_SET = 0xffff_ffff_ffff_ffffn

function isInteger(value: unknown): value is number {
  return typeof value === "number" && value % 1 === 0
}

function isValidFd(value: unknown): value is number {
  return isInteger(value) && value >= 0 && value <= MAX_DESCRIPTOR
}

function isValidActionPath(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0")
}

function parsePosixAccess(oflags: number): OpenOptions["access"] {
  const acc = oflags & POSIX_O_ACCMODE
  if (acc === 0 || acc === POSIX_O_RDONLY) return OpenAccess.READ
  if (acc === POSIX_O_WRONLY) return OpenAccess.WRITE
  if (acc === POSIX_O_RDWR) return OpenAccess.READWRITE
  if (acc === POSIX_O_SEARCH || acc === POSIX_O_EXEC) return OpenAccess.SEARCH
  throw new ProcessError(ProcessErrno.INVAL, "invalid open access flags")
}

function parseOpenFileAction(raw: Record<string, unknown>): StageFileAction {
  const fd = objectHasOwn(raw, "fd") ? raw.fd : undefined
  const path = objectHasOwn(raw, "path") ? raw.path : undefined
  const oflags = objectHasOwn(raw, "oflags") ? raw.oflags : undefined
  const mode = objectHasOwn(raw, "mode") ? raw.mode : undefined
  if (!isValidFd(fd) || !isValidActionPath(path))
    throw new ProcessError(ProcessErrno.INVAL, "invalid open file action")
  if (!isInteger(oflags) || oflags < 0 || oflags > 0xffffffff || (oflags & ~POSIX_O_KNOWN) !== 0)
    throw new ProcessError(ProcessErrno.INVAL, "invalid open file action flags")
  if ((oflags & (POSIX_O_DSYNC | POSIX_O_RSYNC)) !== 0)
    throw new ProcessError(ProcessErrno.NOTSUP, "unsupported synchronous open flag")
  if (mode !== undefined && (!isInteger(mode) || mode < 0 || mode > 0xffff))
    throw new ProcessError(ProcessErrno.INVAL, "invalid open file action mode")
  const options: OpenOptions = {
    access: parsePosixAccess(oflags),
    ...(oflags & POSIX_O_CREAT ? { create: true } : {}),
    ...(oflags & POSIX_O_EXCL ? { exclusive: true } : {}),
    ...(oflags & POSIX_O_TRUNC ? { truncate: true } : {}),
    ...(oflags & POSIX_O_APPEND ? { append: true } : {}),
    ...(oflags & POSIX_O_SYNC ? { sync: true } : {}),
    ...(oflags & POSIX_O_NOFOLLOW ? { noFollow: true } : {}),
    ...(oflags & POSIX_O_DIRECTORY ? { directory: true } : {}),
    ...(mode === undefined ? {} : { mode }),
  }
  return {
    kind: StageActionKind.OPEN,
    targetFd: fd,
    path,
    options,
    cloexec: (oflags & POSIX_O_CLOEXEC) !== 0,
    nonBlock: (oflags & POSIX_O_NONBLOCK) !== 0,
  }
}

function parseFileAction(raw: unknown): StageFileAction {
  if (!raw || typeof raw !== "object" || arrayIsArray(raw))
    throw new ProcessError(ProcessErrno.INVAL, "invalid file action")
  const action = raw as Record<string, unknown>
  const kind = objectHasOwn(action, "kind") ? action.kind : undefined
  if (kind === StageActionKind.OPEN) return parseOpenFileAction(action)
  if (kind === StageActionKind.CLOSE) {
    const fd = objectHasOwn(action, "fd") ? action.fd : undefined
    if (!isValidFd(fd)) throw new ProcessError(ProcessErrno.INVAL, "invalid close file action")
    return { kind: StageActionKind.CLOSE, fd }
  }
  if (kind === StageActionKind.DUP2) {
    const oldFd = objectHasOwn(action, "oldFd") ? action.oldFd : undefined
    const newFd = objectHasOwn(action, "newFd") ? action.newFd : undefined
    if (!isValidFd(oldFd) || !isValidFd(newFd))
      throw new ProcessError(ProcessErrno.INVAL, "invalid dup2 file action")
    return { kind: StageActionKind.DUP2, oldFd, newFd }
  }
  if (kind === StageActionKind.CHDIR) {
    const path = objectHasOwn(action, "path") ? action.path : undefined
    if (!isValidActionPath(path))
      throw new ProcessError(ProcessErrno.INVAL, "invalid chdir file action")
    return { kind: StageActionKind.CHDIR, path }
  }
  if (kind === StageActionKind.FCHDIR) {
    const fd = objectHasOwn(action, "fd") ? action.fd : undefined
    if (!isValidFd(fd)) throw new ProcessError(ProcessErrno.INVAL, "invalid fchdir file action")
    return { kind: StageActionKind.FCHDIR, fd }
  }
  if (kind === StageActionKind.CLOSEFROM) {
    const lowFd = objectHasOwn(action, "lowFd") ? action.lowFd : undefined
    if (!isValidFd(lowFd))
      throw new ProcessError(ProcessErrno.INVAL, "invalid closefrom file action")
    return { kind: StageActionKind.CLOSEFROM, lowFd }
  }
  throw new ProcessError(ProcessErrno.INVAL, "unknown file action kind")
}

function parseSignalSetField(object: object, key: string): bigint | undefined {
  if (!objectHasOwn(object, key)) return undefined
  const value = (object as Record<string, unknown>)[key]
  if (value === undefined) return undefined
  if (typeof value !== "string" || !SIGNAL_SET_PATTERN.test(value))
    throw new ProcessError(ProcessErrno.INVAL, `invalid ${key}`)
  const bits = BigInt(value)
  if (bits > MAX_SIGNAL_SET) throw new ProcessError(ProcessErrno.INVAL, `${key} out of range`)
  return bits
}

function parseOptionalBoolField(object: object, key: string): boolean | undefined {
  if (!objectHasOwn(object, key)) return undefined
  const value = (object as Record<string, unknown>)[key]
  if (value === undefined) return undefined
  if (typeof value !== "boolean") throw new ProcessError(ProcessErrno.INVAL, `invalid ${key} flag`)
  return value
}

function parseOptionalExactDescriptors(object: object): boolean | undefined {
  return parseOptionalBoolField(object, "exactDescriptors")
}

function parseOptionalFileActions(
  object: object,
  exactDescriptors: boolean | undefined,
): StageFileAction[] | undefined {
  if (!objectHasOwn(object, "fileActions")) return undefined
  const raw = (object as Record<string, unknown>).fileActions
  if (raw === undefined) return undefined
  if (!arrayIsArray(raw)) throw new ProcessError(ProcessErrno.INVAL, "invalid fileActions")
  if (exactDescriptors !== true)
    throw new ProcessError(ProcessErrno.INVAL, "fileActions requires exactDescriptors")
  const actions: StageFileAction[] = []
  for (let index = 0; index < raw.length; index++) arrayAppend(actions, parseFileAction(raw[index]))
  return actions
}

const EXEC_DISALLOWED_FIELDS = [
  "job",
  "jobLifetime",
  "worker",
  "processKind",
  "cgroup",
  "pgroup",
  "setsid",
  "fileActions",
  "signalMask",
  "signalDefault",
  "searchPath",
  "observeStart",
] as const

function rejectExecOnlyFields(request: object): void {
  for (let index = 0; index < EXEC_DISALLOWED_FIELDS.length; index++) {
    if (objectHasOwn(request, EXEC_DISALLOWED_FIELDS[index]!)) {
      throw new ProcessError(
        ProcessErrno.INVAL,
        "exec cannot select a job, worker, cgroup, process group, fileActions or signal attributes",
      )
    }
  }
}

function allStrings(values: readonly unknown[]): boolean {
  for (let index = 0; index < values.length; index++) {
    if (typeof values[index] !== "string") return false
  }
  return true
}

function checkedBaseSpawnFields(object: Partial<SpawnRequest> | null): void {
  if (!validBaseSpawnFields(object))
    throw new ProcessError(ProcessErrno.INVAL, "invalid spawn description")
}

function validBaseSpawnFields(object: Partial<SpawnRequest> | null): boolean {
  if (!object || typeof object !== "object") return false
  if (typeof object.executable !== "string" || !object.executable) return false
  if (!arrayIsArray(object.argv) || !allStrings(object.argv)) return false
  if (!object.env || typeof object.env !== "object" || arrayIsArray(object.env)) return false
  if (!allStrings(objectValues(object.env))) return false
  if (typeof object.cwd !== "string" || !object.cwd) return false
  return isInteger(object.job) && object.job >= -1
}

function parseSpawnFds(
  object: Partial<SpawnRequest>,
  exactDescriptors: boolean | undefined,
  descriptors: DescriptorTable,
): DescriptorBinding[] {
  const rawFds = objectHasOwn(object, "fds") ? object.fds : undefined
  if (exactDescriptors === true) {
    if (rawFds !== undefined && (!arrayIsArray(rawFds) || rawFds.length > 0)) {
      throw new ProcessError(
        ProcessErrno.INVAL,
        "exactDescriptors cannot be combined with explicit fds",
      )
    }
    return []
  }
  if (!arrayIsArray(rawFds)) {
    throw new ProcessError(ProcessErrno.INVAL, "invalid spawn description")
  }
  const kept: DescriptorBinding[] = []
  for (let index = 0; index < rawFds.length; index++) {
    const binding = rawFds[index] as Partial<DescriptorBinding> | null
    if (
      !binding ||
      typeof binding !== "object" ||
      !isValidFd(binding.child) ||
      !isValidFd(binding.parent)
    ) {
      throw new ProcessError(ProcessErrno.INVAL, "invalid spawn description")
    }
    if (descriptors.closeOnExec(binding.parent) !== true) {
      arrayAppend(kept, binding as DescriptorBinding)
    }
  }
  return kept
}

const decode = new TextDecoder("utf-8", { fatal: true })

/** Validate and normalize a guest JSON `spawn` or `exec` request against `descriptors`. */
export function parseSpawnRequestJson(
  bytes: Uint8Array,
  descriptors: DescriptorTable,
  replacing = false,
): SpawnRequest {
  let request: unknown
  try {
    request = JSON.parse(decode.decode(bytes))
  } catch {
    throw new ProcessError(ProcessErrno.INVAL, "invalid spawn JSON")
  }
  if (replacing && request && typeof request === "object") {
    rejectExecOnlyFields(request)
    request = { ...request, job: 0 }
  }
  const object = request as Partial<SpawnRequest> | null
  checkedBaseSpawnFields(object)
  if (objectHasOwn(object!, "unresolvedCwd") || objectHasOwn(object!, "cwdContext")) {
    throw new ProcessError(ProcessErrno.INVAL, "invalid spawn description")
  }
  const exactDescriptors = parseOptionalExactDescriptors(object!)
  const observeStart = parseOptionalBoolField(object!, "observeStart")
  const fds = parseSpawnFds(object!, exactDescriptors, descriptors)
  const fileActions = parseOptionalFileActions(object!, exactDescriptors)
  const signalMask = parseSignalSetField(object!, "signalMask")
  const signalDefault = parseSignalSetField(object!, "signalDefault")
  const rawSearchPath = objectHasOwn(object!, "searchPath") ? object!.searchPath : undefined
  const searchPath = checkedSearchPath(rawSearchPath, object!.executable!)
  checkedJobLifetime(object!.job!, object!.jobLifetime)
  checkedProcessCwd(object!.cwd!)
  checkedProcessKind(object!.processKind)
  checkedCgroup(ownCgroup(object!))
  checkedSpawnAttributes(object!)
  return {
    ...(object as SpawnRequest),
    fds,
    ...(exactDescriptors === undefined ? {} : { exactDescriptors }),
    ...(observeStart === undefined ? {} : { observeStart }),
    ...(fileActions === undefined ? {} : { fileActions }),
    ...(signalMask === undefined ? {} : { signalMask }),
    ...(signalDefault === undefined ? {} : { signalDefault }),
    ...(searchPath === undefined ? {} : { searchPath }),
  }
}

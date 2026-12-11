import type { ProcessObservationTransfer } from "./observation.js"
import { ProcessError, ProcessErrno } from "../core/control/errors.ts"
export { ExitCompletionError, ProcessError, ProcessErrno } from "../core/control/errors.ts"
import { objectFreeze, objectHasOwn } from "./intrinsics.ts"
import type { StartFailure } from "./start-errno.ts"
import type { ControlCells } from "./control.js"
import type { OutcomeWord } from "./outcome.js"
import type { ResolvedCommand } from "./registry.js"
import type { DescriptorTable } from "../core/descriptors.js"
import type { StageFileAction } from "../vfs/kernel/process-table.js"
import type { ExecutableCwdContext } from "../vfs/types.js"

export const Signal = objectFreeze({
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGBUS: 7,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGSEGV: 11,
  SIGUSR2: 12,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
  SIGSTKFLT: 16,
  SIGCHLD: 17,
  SIGCONT: 18,
  SIGSTOP: 19,
  SIGTSTP: 20,
  SIGTTIN: 21,
  SIGTTOU: 22,
  SIGURG: 23,
  SIGXCPU: 24,
  SIGXFSZ: 25,
  SIGVTALRM: 26,
  SIGPROF: 27,
  SIGWINCH: 28,
  SIGIO: 29,
  SIGPWR: 30,
  SIGSYS: 31,
  SIGRTMIN: 34,
  SIGRTMAX: 64,
})
/**
 * Guest programs a command tree may run:
 * - `"byte-backed"`: interrupt-rewritten byte-backed guest Wasm (both registered source programs
 *   and executable raw VFS `\0asm` files on the built-in Preview 1 guest launcher).
 * - `"guest"`: also admits registered `cooperative: true` guest modules.
 * Neither admits host commands, host adapters, scripts, or non-Wasm files.
 */
export const CommandPrograms = objectFreeze({ BYTE_BACKED: "byte-backed", GUEST: "guest" })
export type CommandPrograms = (typeof CommandPrograms)[keyof typeof CommandPrograms]

/** `ProgramLoadState.kind`: how far a registered program's module load has come. A program
 * collection adds `REMOVED` once its member is gone. */
export const ProgramLoadKind = objectFreeze({
  REGISTERED: "registered",
  PREPARING: "preparing",
  LOADED: "loaded",
  ERROR: "error",
  REMOVED: "removed",
} as const)

/** @public What happens to the rest of the tree when the command's first process ends. */
export const CommandLeaderExit = objectFreeze({ JOIN: "join", STOP: "stop" })
export type CommandLeaderExit = (typeof CommandLeaderExit)[keyof typeof CommandLeaderExit]
export type ProcessSignal = number
export type Signal = ProcessSignal
/** How a process ended: it exited, a signal ended it, or it never started. */
export const ProcessExitKind = objectFreeze({
  EXITED: "exited",
  SIGNALED: "signaled",
  START_FAILED: "start-failed",
})
/** The job-control events `waitid` reports besides an exit. */
export const ProcessWaitStateKind = objectFreeze({ STOPPED: "stopped", CONTINUED: "continued" })
/** The exit kinds that carry a status code the process itself produced. */
export type ProcessCompletionKind = typeof ProcessExitKind.EXITED | typeof ProcessExitKind.SIGNALED
export type ProcessExit = Readonly<
  | {
      kind: ProcessCompletionKind
      code: number
      status: number
    }
  | { kind: typeof ProcessExitKind.START_FAILED; code: number; error: StartFailure; status: null }
>
export interface DescriptorBinding {
  child: number
  parent: number
}
/** Whether a job outlives its caller's death or is retired with it. */
export const JobLifetime = objectFreeze({
  INDEPENDENT: "independent",
  CALLER_FATAL: "caller-fatal",
})
export type JobLifetime = (typeof JobLifetime)[keyof typeof JobLifetime]
export type ProcessKind = "process" | "thread"
export interface LogicalProcessIdentity {
  readonly pid: number
  readonly parentPid: number
}
export function checkedProcessKind(value: unknown): ProcessKind {
  if (value === undefined || value === "process") return "process"
  if (value === "thread") return "thread"
  throw new ProcessError(ProcessErrno.INVAL, "invalid process kind")
}
export function snapshotLogicalProcessIdentity(
  value: LogicalProcessIdentity,
): LogicalProcessIdentity {
  const pid = value?.pid,
    parentPid = value?.parentPid
  if (
    !Number.isInteger(pid) ||
    pid <= 0 ||
    pid > 0x7fffffff ||
    !Number.isInteger(parentPid) ||
    parentPid < 0 ||
    parentPid > 0x7fffffff ||
    parentPid === pid
  )
    throw new ProcessError(ProcessErrno.INVAL, "invalid logical process identity")
  return objectFreeze({ pid, parentPid })
}
/** A process-tree label: an opaque, non-empty string of at most 256 UTF-16 units. */
export function checkedCgroup(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || value.length === 0 || value.length > 256)
    throw new ProcessError(ProcessErrno.INVAL, "invalid cgroup")
  return value
}
/** Reads only an own `cgroup` field, so a guest-installed inherited getter is never invoked. */
export function ownCgroup(value: object): unknown {
  return objectHasOwn(value, "cgroup") ? (value as { readonly cgroup?: unknown }).cgroup : undefined
}
/**
 * A child inherits its parent's cgroup. Only a process outside every cgroup may place a new
 * process in one; a thread always shares its process's cgroup, and a member can never move a
 * child out of its own cgroup.
 */
export function inheritedCgroup(
  parent: string | undefined,
  request: object,
  kind: ProcessKind,
): string | undefined {
  const cgroup = checkedCgroup(ownCgroup(request))
  if (cgroup === undefined || cgroup === parent) return parent
  if (parent === undefined && kind === "process") return cgroup
  throw new ProcessError(ProcessErrno.PERM, "cgroup differs from the spawning process's cgroup")
}
export function checkedJobLifetime(job: number, value: unknown): JobLifetime {
  if (value === undefined) return JobLifetime.INDEPENDENT
  if (job !== 0 && job !== -1)
    throw new ProcessError(ProcessErrno.INVAL, "job lifetime requires a new job")
  if (value === JobLifetime.INDEPENDENT || value === JobLifetime.CALLER_FATAL) return value
  throw new ProcessError(ProcessErrno.INVAL, "invalid job lifetime")
}
/** The cwd a root process starts in when its host omits one. */
export const ROOT_PROCESS_CWD = "/"
/** Request metadata is UTF-8, absolute, NUL-free and preserved without normalization. */
export function checkedProcessCwd(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.includes("\0") ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
  )
    throw new ProcessError(ProcessErrno.INVAL, "invalid process cwd")
  return value
}
/** Optional colon-delimited PATH string for bare-name executable lookup at the child's final cwd. */
export function checkedSearchPath(value: unknown, executable: string): string | undefined {
  if (value === undefined) return undefined
  if (
    typeof value !== "string" ||
    value.includes("\0") ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value) ||
    executable.includes("/")
  )
    throw new ProcessError(ProcessErrno.INVAL, "invalid searchPath")
  return value
}
export interface SpawnRequest {
  processKind?: ProcessKind
  executable: string
  argv: string[]
  env: Record<string, string>
  cwd: string
  /** 0 creates a foreground job, -1 a background job; positive ids join a job. */
  job: number
  /** New jobs only; omission preserves independent foreground/background jobs. */
  jobLifetime?: JobLifetime
  fds: DescriptorBinding[]
  /** Snapshot all live parent descriptors in exact-table mode (POSIX spawn / exec). */
  exactDescriptors?: boolean
  /** Reserve an owner-tracked startup receipt (`runtime_proc.release_start_status`) for `posix_spawn`. */
  observeStart?: boolean
  /** Ordered `posix_spawn` file actions staged in the filesystem kernel. */
  fileActions?: readonly StageFileAction[]
  /** Optional `POSIX_SPAWN_SETSIGMASK` override (64-bit unsigned signal set). */
  signalMask?: bigint
  /** Optional `POSIX_SPAWN_SETSIGDEF` reset mask (64-bit unsigned signal set). */
  signalDefault?: bigint
  /** Optional colon-delimited PATH string for bare-name lookup at the child's final cwd. */
  searchPath?: string
  /** Host-only: retained kernel cwd has no resolvable pathname (for example, unlinked). */
  unresolvedCwd?: boolean
  /** Host-only: live kernel process/context whose retained cwd resolves relative executable paths. */
  cwdContext?: ExecutableCwdContext
  /** A guest thread started as a process. Waffle gives its contents no meaning. */
  worker?: Readonly<Record<string, unknown>>
  /** Process-tree label, inherited by every descendant. Omit to inherit the parent's. */
  cgroup?: string
  /** POSIX_SPAWN_SETPGROUP: 0 makes the child a group leader; a positive id joins that group. */
  pgroup?: number
  /** POSIX_SPAWN_SETSID: the child leads a new session and process group. */
  setsid?: boolean
  /** Host-only: attach this host-held PTY master as the child session's controlling terminal. */
  hostTerminalMaster?: number
  /** Host-only: per-command program policy inherited by the child and its descendants. */
  hostPrograms?: CommandPrograms
}
export type ExecRequest = Omit<
  SpawnRequest,
  | "job"
  | "jobLifetime"
  | "worker"
  | "processKind"
  | "cgroup"
  | "pgroup"
  | "setsid"
  | "fileActions"
  | "signalMask"
  | "signalDefault"
  | "searchPath"
  | "observeStart"
>
/** Owned copy of the POSIX spawn attributes; threads share their process's membership. */
export function checkedSpawnAttributes(
  request: Pick<SpawnRequest, "pgroup" | "setsid" | "processKind">,
): Pick<SpawnRequest, "pgroup" | "setsid"> {
  const pgroup = objectHasOwn(request, "pgroup") ? request.pgroup : undefined
  const setsid = objectHasOwn(request, "setsid") ? request.setsid : undefined
  const processKind = objectHasOwn(request, "processKind") ? request.processKind : undefined
  if (pgroup !== undefined && (!Number.isInteger(pgroup) || pgroup < 0 || pgroup > 0x7fffffff))
    throw new ProcessError(ProcessErrno.INVAL, "invalid spawn process group")
  if (setsid !== undefined && typeof setsid !== "boolean")
    throw new ProcessError(ProcessErrno.INVAL, "invalid spawn session attribute")
  if (processKind === "thread" && (pgroup !== undefined || setsid))
    throw new ProcessError(ProcessErrno.INVAL, "threads share their process's group")
  if (setsid && pgroup !== undefined)
    throw new ProcessError(ProcessErrno.PERM, "spawn cannot set both setsid and pgroup")
  return {
    ...(pgroup === undefined ? {} : { pgroup }),
    ...(setsid ? { setsid } : {}),
  }
}
/** Owned copy of the guest-supplied Worker field. A non-object value is not a Worker. */
export function snapshotSpawnWorker(worker: unknown): Pick<SpawnRequest, "worker"> {
  return worker !== null && typeof worker === "object" ? { worker: { ...worker } } : {}
}
/** Immutable shared-directory job identity, independent of controller message order. */
export interface SharedJobIdentity {
  readonly ownerPid: number
  readonly controlParent?: number
  readonly rootPid?: number
  readonly leaderPid: number
  readonly outcome: OutcomeWord
  readonly foreground: boolean
  readonly jobLifetime?: JobLifetime
}
/** The identity and shared cells a root or an adopted spawn may bring with it. */
export interface SpawnReservation {
  readonly observation?: ProcessObservationTransfer
  pid?: number
  job?: number
  interrupt?: ControlCells | SharedArrayBuffer
  requestedSignal?: ControlCells | SharedArrayBuffer
  signalState?: ControlCells | SharedArrayBuffer
  jobStop?: ControlCells | SharedArrayBuffer
  jobStopAck?: ControlCells | SharedArrayBuffer
  outcome?: OutcomeWord | SharedArrayBuffer
}
/** An owner-admitted spawn's published row: the supervisor adopts these values unchanged. */
export interface AdmittedSpawnReservation extends SpawnReservation {
  readonly processIdentity: LogicalProcessIdentity
  readonly observation: ProcessObservationTransfer
  /** Captured owner callback, invoked only at successful native return or proved no-agent rollback. */
  nativeReturn(): void
  pid: number
  job: number
  rootPid: number
  controlParent?: number
}
export interface ProcessHandle {
  /** Physical teardown only: revoked shared buffers are never reused, even after this returns. */
  terminate(): void | Promise<void>
}
/** A process's first image; each exec replacement increments its generation. */
export const FIRST_IMAGE_GENERATION = 1
export interface ProcessLifecycle {
  readonly processIdentity: LogicalProcessIdentity
  readonly generation: number
  readonly observation: ProcessObservationTransfer
  readonly pid: number
  readonly parentPid: number
  readonly job: number
  /** Inherited process-tree label; absent outside every cgroup. */
  readonly cgroup?: string
  readonly request: Readonly<SpawnRequest>
  readonly descriptors: DescriptorTable
  /** Wake hint only; signal identity and pending delivery live in signalState. */
  readonly interrupt: ControlCells
  /** Unlike interrupt, this word preserves the last requested signal after a checkpoint. */
  readonly requestedSignal: ControlCells
  /** Shared per-signal disposition and pending cells, indexed by signal number. */
  readonly signalState: ControlCells
  /** Shared immutable terminal outcome, atomically arbitrated with synchronous parent stubs. */
  readonly outcome: OutcomeWord
  /** Commit executable entry after setup; false means a terminal winner prevented entry. */
  started(): boolean
  exit(code: number): void
  /** Execution failures after startup retain ordinary exit status 126. */
  fail(error: unknown): void
  startFailed(error: unknown): void
  defaultSignal(signal?: number): void
  registerRevocation(hook: () => void): () => void
}
export interface ProcessContext extends ProcessLifecycle {
  readonly execution?: import("./registry.js").AdapterExecution
  /** For a registered script: the interpreter admission selected, launched by built-in dispatch. */
  readonly interpreter?: import("./registry.js").AdmittedInterpreter
  readonly module: WebAssembly.Module
  readonly adapter: string
  readonly interruptible: boolean
}
export interface CommandProcessContext extends ProcessLifecycle {
  readonly command: ResolvedCommand
}
export interface ChildExitEvent {
  readonly pid: number
  readonly parentPid: number
  readonly job: number
  readonly result: ProcessExit
}
export interface ProcessWaitStateEvent {
  readonly kind: typeof ProcessWaitStateKind.STOPPED | typeof ProcessWaitStateKind.CONTINUED
  readonly code: number
}
export type ProcessWaitResult = ProcessExit | ProcessWaitStateEvent
/** POSIX `waitid` selector kind (`runtime_proc.waitid`). */
export const WaitIdType = objectFreeze({
  P_ALL: 0,
  P_PID: 1,
  P_PGID: 2,
} as const)
/** POSIX `waitid` option bitmask (`runtime_proc.waitid`). */
export const WaitIdOptions = objectFreeze({
  WNOHANG: 1,
  WSTOPPED: 2,
  WEXITED: 4,
  WCONTINUED: 8,
  WNOWAIT: 0x01000000,
} as const)
const WAITID_EVENT_MASK = WaitIdOptions.WEXITED | WaitIdOptions.WSTOPPED | WaitIdOptions.WCONTINUED
const WAITID_ALLOWED_MASK = WAITID_EVENT_MASK | WaitIdOptions.WNOHANG | WaitIdOptions.WNOWAIT
export const WAITID_RESULT_BYTES = 20
export interface WaitIdResult {
  readonly pid: number
  readonly code: number
  readonly status: number
  readonly uid: number
  readonly signo: number
}
export function checkedWaitIdSelector(idtype: number, id: number): void {
  if (!Number.isInteger(idtype)) {
    throw new ProcessError(ProcessErrno.INVAL, "invalid waitid idtype")
  }
  if (idtype === WaitIdType.P_ALL) return
  if (idtype === WaitIdType.P_PID) {
    if (!Number.isInteger(id) || id <= 0 || id > 0x7fffffff) {
      throw new ProcessError(ProcessErrno.INVAL, "invalid waitid pid")
    }
    return
  }
  if (idtype === WaitIdType.P_PGID) {
    if (!Number.isInteger(id) || id < 0 || id > 0x7fffffff) {
      throw new ProcessError(ProcessErrno.INVAL, "invalid waitid pgid")
    }
    return
  }
  throw new ProcessError(ProcessErrno.INVAL, "unsupported waitid idtype")
}
export function checkedWaitIdOptions(options: number): number {
  if (
    !Number.isInteger(options) ||
    (options & ~WAITID_ALLOWED_MASK) !== 0 ||
    (options & WAITID_EVENT_MASK) === 0
  ) {
    throw new ProcessError(ProcessErrno.INVAL, "invalid waitid options")
  }
  return options
}
export const WaitFlag = {
  UNTRACED: 2,
  CONTINUED: 8,
} as const
const WAIT_FLAGS_MASK = WaitFlag.UNTRACED | WaitFlag.CONTINUED
export function checkedWaitFlags(flags: number): number {
  if (
    !Number.isInteger(flags) ||
    flags < 0 ||
    flags > 0xffffffff ||
    (flags & ~WAIT_FLAGS_MASK) !== 0
  ) {
    throw new ProcessError(ProcessErrno.INVAL, `invalid wait flags ${flags}`)
  }
  return flags
}
export function checkedSignal(signal: number): ProcessSignal {
  if (!Number.isInteger(signal) || signal < 1 || signal > 64 || signal === 32 || signal === 33) {
    throw new ProcessError(ProcessErrno.INVAL, `invalid signal ${signal}`)
  }
  return signal
}
/** Signal 0 is valid only for existence/permission probes on kill and killJob, never delivery. */
export function checkedKillSignal(signal: number): number {
  if (signal === 0) return 0
  return checkedSignal(signal)
}

/** Which shape of observation a process outcome is read through. */
export const ObservationSourceKind = objectFreeze({
  DIRECTORY: "directory",
  DIRECTORY_PRESET: "directory-preset",
  STANDALONE: "standalone",
} as const)

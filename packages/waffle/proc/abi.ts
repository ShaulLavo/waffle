import { ArbiterState, readArbiter } from "./directory/arbiter.js"
import { reopenDescriptor } from "../core/fd-reopen.js"
import { createNullDevice } from "../core/devices.js"
import { FIRST_PREOPEN_FD } from "../core/fd-numbering.js"
import {
  arrayAppend,
  atomicsAdd,
  atomicsLoad,
  atomicsNotify,
  ErrorConstructor,
  Int32ArrayConstructor,
  isSharedArrayBuffer,
  DataViewConstructor,
  Uint8ArrayConstructor,
  dataViewSetBigUint64,
  dataViewSetInt32,
  dataViewSetUint32,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteLength,
  typedArrayByteOffset,
  typedArrayLength,
  typedArraySet,
  reflectApply,
  SetConstructor,
  setHas,
  setAdd,
} from "./intrinsics.ts"
import {
  NOT_READY,
  parsePollSubscriptions,
  PollKind,
  pollRestartClass,
  READ_READY,
  registerPollWakes,
  releasePollWakes,
  RW_READY,
  sameWord,
  scanPollSubscriptions,
  selectPollWake,
  sharedPollSource,
  validPollKind,
  validWakeWord,
  FilesystemWait,
  type PollCapabilities,
  type PollSubscription,
  type PollWakeContext,
  type PollWakeRegistration,
  type PollWatch,
  type Subscription,
} from "./abi/poll.js"
export type { PollSubscription, PollWakeRegistration }
import { EINTR, EPIPE } from "../core/control/errno.js"
import { MAIN_IMAGE, ParkLaneWord } from "../core/control/park-lane.js"
import { PID_MAX } from "./identity.js"
import { ExecutionUnwind } from "../core/unwind.js"
import { readExecCompletion, waitForExecAccess } from "./exec.js"
import { type ControlCells, controlLoad, controlWait } from "./control.js"
import {
  describeResource,
  type Descriptor,
  type DescriptorTable,
  type Readiness,
  type Stream,
} from "../core/descriptors.js"
import { parseSpawnRequestJson } from "./owner/spawn-action-parse.js"
import { FilesystemError, type FileSystem } from "../core/filesystem.js"
import { PipeDirection } from "../core/slot-kind.js"
import { PipeController, type PipeEndpoint } from "./pipes.js"
import type { TtyEndpoint } from "./tty/endpoint.js"
import { runTtyIoctl, runTtyOpenPeer, runTtyOpenpt, type TtyAbiHost } from "./abi/tty.js"
import {
  runClockNanosleep,
  runItimerGet,
  runItimerSet,
  runTimerCreate,
  runTimerDelete,
  runTimerGetoverrun,
  runTimerGettime,
  runTimerSettime,
  type TimerAbiHost,
  type TimerService,
} from "./abi/timers.js"
import type { ClaimedTimerSignal } from "./owner/timer-codec.js"
import { readOutcome } from "./outcome.js"
import { WasiExit } from "../core/wasi.js"
import type { SupportedClock } from "../core/wasi/constants.js"

const UNREGISTERED_JOB_WAIT_MS = 10
/** The `flags` argument of the job wait import: block, return EAGAIN when empty, or clean up. */
const JobWait = objectFreeze({ BLOCK: 0, POLL: 1, CLEANUP: 2 } as const)
import { spawnError, startFailureErrno } from "./start-failure.js"
import { describeStartError, diagnosticBytes, errorInstance } from "./start-diagnostic.ts"
import {
  createManagedSignalBackend,
  createSignalHandlers,
  RuntimeSignalMode,
  type SignalHandlerBackend,
} from "./abi/signal-handlers.js"
import type { SignalDispatcher } from "./abi/signal-dispatcher.js"
import {
  isGuestWasmThrow,
  RestartClass,
  RestartError,
  runInterruptibleImport,
  SignalDispatchKind,
} from "../core/control/signal-restart.js"
import {
  claimedSignalPending,
  SignalClaim,
  type SignalTransport,
  type SignalView,
} from "./signals.js"
import {
  ProcessExitKind,
  ProcessWaitStateKind,
  ExitCompletionError,
  ProcessErrno,
  ProcessError,
  WaitIdOptions,
  checkedKillSignal,
  snapshotLogicalProcessIdentity,
  type LogicalProcessIdentity,
  type ProcessExit,
  type ProcessWaitResult,
  type SpawnRequest,
  type ExecRequest,
  type WaitIdResult,
} from "./types.js"
import { runWaitIdImport } from "./abi/waitid.js"
import { NodeKinds } from "../core/node-kinds.js"

/** One outstanding owner spawn. */
export interface OwnerSpawnTicket {
  /** The child pid once the owner answered; throws its refusal, or EIO once the owner faulted. */
  poll(): number | undefined
  /** Withdraw a request the owner has not claimed; returns true when cancellation won. */
  cancel(): boolean
}

/** Synchronous control plane. Implementations reserve/retain before returning from spawn;
 * module loading and guest startup happen elsewhere, never on this import's stack. */
export interface ExecAccessTicket {
  /** Returns the signed WASI result once `DONE`, or `undefined` while still pending. */
  poll(): number | undefined
  /**
   * Atomically cancels a pending query and detaches its unsettled cell.
   * If a result already raced to `DONE`, returns that result instead.
   */
  cancel(): number | undefined
}

export interface ProcessService extends TimerService {
  /** Directory services notify signals and cleanup-confirmed child/job readiness here. */
  readonly wake?: Int32Array
  cwd(pid: number): string
  /**
   * A spawn served by the process owner, the only spawn path: publish the request and return its
   * ticket. The caller waits on its process wake, so a fatal signal stops the wait at once.
   * `ProcessABIOptions.requestSpawn` overrides it. With neither, the guest's spawn returns ENOSYS.
   */
  requestSpawn?(parentPid: number, request: SpawnRequest): OwnerSpawnTicket
  exec?(pid: number, request: ExecRequest): SharedArrayBuffer
  /** Consume one safely exited child (or, with flags, a pending stop/continue event); null if pending. */
  wait?(parentPid: number, pid: number): ProcessExit | null
  wait?(parentPid: number, pid: number, flags: number): ProcessWaitResult | null
  /** Canonical POSIX `waitid` selector/options query; returns null when blocking caller should park. */
  waitid(parentPid: number, idtype: number, id: number, options: number): WaitIdResult | null
  /** Release an owner-tracked `observeStart: true` startup receipt; idempotent if absent. */
  releaseStartStatus?(parentPid: number, pid: number): number
  registerWaitWake?(parentPid: number, wake: Int32Array): () => void
  /** Observe child readiness without consuming its status or capacity. */
  childExited(parentPid: number, pid: number): boolean
  childStopped?(parentPid: number, pid: number): boolean
  childContinued?(parentPid: number, pid: number): boolean
  /** Disposition writes return zero. A member query returns the representable leader class. */
  signalDisposition?(pid: number, signal: number, mode: number): number
  signalMask?(pid: number, how: number, set?: bigint): bigint
  /** Owner-serialized `SI_TIMER` claim for a pending POSIX timer signal. */
  claimTimerSignal?(pid: number, signo: number): ClaimedTimerSignal | null
  startStatus(parentPid: number, pid: number): number
  spawnDiagnostic?(parentPid: number, pid: number): string | null
  registerChildStartWake?(parentPid: number, pid: number, wake: Int32Array): () => void
  waitJob(callerPid: number, job: number): ProcessExit | null
  jobEmpty(callerPid: number, job: number): boolean
  jobCleanupReady(callerPid: number, job: number): boolean
  registerJobWake?(callerPid: number, job: number, wake: Int32Array): () => void
  registerJobCleanupWake?(callerPid: number, job: number, wake: Int32Array): () => void
  kill(pid: number, signal: number): void
  killJob(job: number, signal: number): void
  jobOf(pid: number): number
  /**
   * The caller image's public task ID for local thread `selector` in its current thread set, or
   * a negated errno. Without it, `thread_id_of` returns ENOSYS.
   */
  threadIdOf?(selector: number): number
  defaultSignal(pid: number, signal: number): void
  /** Privileged local services check guest authority; broker clients are already caller-bound. */
  canSignal?(callerPid: number, targetPid: number): boolean
  canProbe?(callerPid: number, targetPid: number): boolean
  canSignalJob?(callerPid: number, job: number): boolean
  canProbeJob?(callerPid: number, job: number): boolean
  canSignalProcess?(callerPid: number, processId: number): boolean
  /** POSIX groups and sessions; mutations are serialized on the process owner. */
  setpgid?(callerPid: number, pid: number, pgid: number): number
  setsid?(callerPid: number): number
  getpgid?(callerPid: number, pid: number): number
  getsid?(callerPid: number, pid: number): number
  killGroup?(callerPid: number, pgid: number, signal: number): number
  /** Owner-backed TTY open operations. */
  ttyOpenpt?(callerPid: number, flags: number): TtyEndpoint
  ttyOpenPeer?(callerPid: number, masterEndpointId: number, flags: number): TtyEndpoint
  /** Worker-transport synchronous executable admission query. */
  requestExecAccess?(pid: number, path: string, cwd: string): ExecAccessTicket
  /** In-process synchronous executable admission query (non-VFS standalone registries). */
  execAccessSync?(pid: number, path: string, cwd: string): number
  filesystemReady?(pid: number, request: number): boolean
  registerRevocation?(pid: number, hook: () => void): () => void
}

interface NonblockingFileSystem extends FileSystem {
  readonly signal?: Int32Array
  readonly directDisabled?: boolean
  tryRead?(handle: number, chunks: readonly Uint8Array[], offset?: number): number
  tryWrite?(handle: number, chunks: readonly Uint8Array[], offset?: number): number
  tryAppend?(
    handle: number,
    chunks: readonly Uint8Array[],
  ): { written: number; offset: number } | number
  ioReadiness?(handle: number, writing: boolean): Readiness
  ioPending?(handle: number, writing: boolean): boolean
  readiness?(request: number): { ready: boolean } | undefined
}
interface NonblockingStream extends Stream {
  readonly notification?: Int32Array
  tryRead?(chunks: readonly Uint8Array[]): number
  tryWrite?(chunks: readonly Uint8Array[]): number
  registerWake?(wake: Int32Array): (() => void) | void
}
type FileResource = Extract<Descriptor["resource"], { kind: "file" }>
/** Publishes one spawn on the caller's process owner and returns its ticket. */
export type OwnerSpawnRequester = (parentPid: number, request: SpawnRequest) => OwnerSpawnTicket
/** The service's own process owner, or none when the service has no `requestSpawn`. */
function serviceSpawnRequester(service: ProcessService): OwnerSpawnRequester | undefined {
  if (!service.requestSpawn) return undefined
  return (parentPid, request) => service.requestSpawn!(parentPid, request)
}

export interface ProcessChildMode {
  readonly childPid: number
  readonly parentLogicalPid: number
  readonly exec: (request: ExecRequest) => number
}

/** A shared secondary installs its imports before the owner grants its start. */
export class SecondaryTask {
  #id = MAIN_IMAGE

  constructor(private readonly executionId: number) {}

  /** Only the launcher calls this, after checking the grant and the image epoch. */
  bind(lane: SharedArrayBuffer): void {
    if (this.#id !== MAIN_IMAGE) throw new ErrorConstructor("secondary task already bound")
    const id = atomicsLoad(new Int32ArrayConstructor(lane), ParkLaneWord.SECONDARY_TASK)
    // The same monotonic allocator issued the row's execution ID before this task.
    if (id <= this.executionId || id >= PID_MAX)
      throw new ErrorConstructor("invalid secondary task ID")
    this.#id = id
  }

  get id(): number {
    if (this.#id === MAIN_IMAGE) throw new ErrorConstructor("secondary task has no start grant")
    return this.#id
  }
}

export interface ProcessABIOptions {
  processIdentity: LogicalProcessIdentity
  /** Only shared secondaries need a separate task. Each row's main image uses pid. */
  secondaryTask?: SecondaryTask
  memory: WebAssembly.Memory | (() => WebAssembly.Memory)
  descriptors: DescriptorTable
  fs: FileSystem
  pid: number
  service: ProcessService
  /**
   * Serves this guest's spawns. Defaults to the service's process owner (`service.requestSpawn`),
   * resolved once at the first spawn; a test may pass an owner of its own. With neither, spawn
   * returns ENOSYS.
   */
  requestSpawn?: OwnerSpawnRequester
  signals: SignalTransport
  /** Optional mutable per-image signal view; defaults to wrapping `signals`. */
  signalView?: SignalView
  pipeCapacity?: number
  /** Workers inject broker-owned endpoints; the default is an in-process controller. */
  createPipe?(): readonly [Stream, Stream]
  /** Optional direct TTY open overrides (e.g. for in-process unit tests). */
  ttyOpenpt?(flags: number): TtyEndpoint
  ttyOpenPeer?(master: TtyEndpoint, flags: number): TtyEndpoint
  /** One shared readiness sequence. Publishers increment and notify after publishing state. */
  wake?: Int32Array
  /** Per-thread park word woken by signals, sockets, VFS, TTY, and owner replies/loss. */
  park?: Int32Array
  /** Synchronous wait hook, primarily for embedders and deterministic tests. poll and blocking wait_job call it. */
  wait?(milliseconds: number, word: ControlCells, expected: number): void
  /** Fatal-only wait hook (never parks on job stop); used while waiting for committed exec replacement or owner spawn. */
  waitFatal?(milliseconds: number, word: ControlCells, expected: number): void
  now?(): number
  /** Optional deterministic nanosecond clock override for `clock_nanosleep` unit tests. */
  nowNs?(clockId: SupportedClock): bigint
  /** Optional deterministic monotonic origin override for `timer_settime(TIMER_ABSTIME)` unit tests. */
  monotonicOriginNs?(): bigint
  /** Poll kind 7: a memory group FUTEX watch by id. Undefined for an unknown watch. */
  futexReady?(id: number): boolean | undefined
  /** Returns true when this image is job-stopped; used to cancel unclaimed spawns before parking. */
  isJobStopped?(): boolean
  /** Park while this logical process is job-stopped; never called while holding owner lanes. */
  parkIfStopped?(): void
  /** Which pending signals this image takes; its process's main image by default. */
  signalClaim?: SignalClaim
  /** Per-image signal dispatcher for interruptible blocking imports and synchronous dispatch. */
  signalDispatcher?: SignalDispatcher
  /** Canonical `SIGPIPE` publisher invoked on broken pipe/socket writes returning `-EPIPE`. */
  raiseSigpipe?(): void
  /** Optional worker liveness check wrapped around canonical signal handlers. */
  checkActive?(): void
}

/** Explicit default-action unwind; an unrelated WASM trap must never be treated as a signal. */
export class ProcessSignalExit extends ExecutionUnwind {
  readonly status: number
  constructor(readonly signal: number) {
    super(`default action for signal ${signal}`)
    this.name = "ProcessSignalExit"
    this.status = 128 + signal
  }
}

const READ = 1n << 1n,
  FDSTAT_SET_FLAGS = 1n << 3n,
  WRITE = 1n << 6n,
  FILESTAT_GET = 1n << 21n,
  POLL = 1n << 27n
/** runtime_proc descriptor flag bits: close-on-exec (pipe2, fd_dup) and exact target (fd_dup). */
const DESCRIPTOR_CLOEXEC = 1,
  DUP_EXACT = 2
const FAULT = 21,
  ISDIR = 31,
  NOSYS = 52,
  NOTCAPABLE = 76
// A leading BOM is a filename character, not a byte-order marker to strip.
const pathDecode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const clock = performance.now.bind(performance)

/** Guest adapter for the runtime_proc WASM namespace. Only poll, blocking wait_job, and
 * bounded regular-file RPCs on direct-disabled backends wait. FileSystem supplies immediate
 * nonblocking I/O whenever direct shared-memory access is enabled; streams with potentially
 * blocking read/write must expose tryRead/tryWrite. */
/** Writes ready poll events as 16-byte WASI `event` records. */
function writePollEvents(
  output: DataView,
  ready: readonly { readonly sub: Subscription; readonly flags: number }[],
): void {
  for (let index = 0; index < ready.length; index++) {
    const { sub, flags } = ready[index]!
    const at = index * 16
    dataViewSetBigUint64(output, at, sub.userdata, true)
    dataViewSetUint32(output, at + 8, sub.kind, true)
    dataViewSetUint32(output, at + 12, flags, true)
  }
}

export class ProcessABI {
  readonly imports: Readonly<Record<string, (...args: number[]) => number>>
  readonly signalView: SignalView
  readonly signalBackend: SignalHandlerBackend
  private readonly now: () => number
  private readonly signalClaim: SignalClaim
  /** Lazy because the service must not be touched until the first spawn; null means no owner. */
  private spawnOwner: OwnerSpawnRequester | null | undefined
  private readonly processIdentity: LogicalProcessIdentity
  private pollWatch: PollWatch | undefined
  private childMode: ProcessChildMode | undefined
  private landingPending = false
  constructor(private readonly options: ProcessABIOptions) {
    if (
      options.wake &&
      (!isSharedArrayBuffer(typedArrayBuffer(options.wake)) || typedArrayLength(options.wake) !== 1)
    ) {
      throw new TypeError("poll wake must be one shared int32")
    }
    if (
      options.park &&
      (!isSharedArrayBuffer(typedArrayBuffer(options.park)) || typedArrayLength(options.park) !== 1)
    ) {
      throw new TypeError("thread park must be one shared int32")
    }
    this.now = options.now ?? clock
    this.signalClaim = options.signalClaim ?? SignalClaim.MAIN
    this.signalView = options.signalView ?? {
      get physicalOutcome() {
        return options.signals.outcome
      },
      get physicalInterrupt() {
        return options.signals.interrupt
      },
      signals: options.signals,
      spawnDiagnostic: "",
    }
    const processIdentity = snapshotLogicalProcessIdentity(options.processIdentity)
    const { pid: executionId, secondaryTask } = options
    this.processIdentity = processIdentity
    this.signalBackend = createManagedSignalBackend({
      service: options.service,
      pid: options.pid,
      signalView: this.signalView,
      signals: options.signals,
      dispatcher: options.signalDispatcher,
      park: options.park,
      wake: options.wake,
      wait: options.wait,
      signalClaim: this.signalClaim,
      inChildMode: () => this.childMode !== undefined,
      hasPendingLanding: () => this.landingPending,
      assertNotLanding: () => this.assertNotLanding(),
      checkActive: () => options.checkActive?.(),
      checkFatal: () => this.checkFatal(),
      parkIfStopped: options.parkIfStopped,
      afterJobControlAction: () => this.afterJobControlAction(),
      notifyLocalWake: () => this.notifyLocalWake(),
      view: (ptr, length) => this.view(ptr, length),
      runResult: (op) => this.result(op),
      exitWasi: (status) => {
        throw new WasiExit(status)
      },
      exitSignal: (sig) => {
        throw new ProcessSignalExit(sig)
      },
    })
    const signalImports = createSignalHandlers(() => this.signalBackend)
    this.imports = objectFreeze({
      getpid: () => {
        this.assertNotLanding()
        return this.childMode ? this.childMode.childPid : options.pid
      },
      process_id: () => {
        this.assertNotLanding()
        return this.childMode ? this.childMode.childPid : processIdentity.pid
      },
      thread_id: () => {
        this.assertNotLanding()
        if (this.childMode) return this.childMode.childPid
        return secondaryTask ? secondaryTask.id : executionId
      },
      // A borrowed fork child has no thread set of its own and never resolves the parent's.
      thread_id_of: (selector) =>
        this.result(() => {
          if (this.childMode || !options.service.threadIdOf) return -NOSYS
          return options.service.threadIdOf(selector!)
        }),
      parent_process_id: () => {
        this.assertNotLanding()
        return this.childMode ? this.childMode.parentLogicalPid : processIdentity.parentPid
      },
      cwd: (ptr, capacity) => this.result(() => this.cwd(ptr!, capacity!)),
      exec_access: (ptr, length, cwdPtr, cwdLength) =>
        this.result(() =>
          this.childMode ? -NOSYS : this.execAccess(ptr!, length!, cwdPtr!, cwdLength!),
        ),
      spawn: (ptr, length) =>
        this.result(() => (this.childMode ? -NOSYS : this.spawn(ptr!, length!))),
      spawn_error: (pid, ptr, capacity) =>
        this.result(() => this.spawnDiagnostic(pid!, ptr!, capacity!)),
      exec: (ptr, length) => this.result(() => this.exec(ptr!, length!)),
      job_of: (pid) =>
        this.result(() =>
          this.childMode
            ? -ProcessErrno.CHILD
            : options.service.jobOf(pid === 0 ? options.pid : pid!),
        ),
      pipe: (ptr) => this.result(() => this.pipe(ptr!, 0)),
      pipe2: (ptr, flags) => this.result(() => this.pipe(ptr!, flags!)),
      tty_openpt: (flags, outFd) => this.result(() => this.ttyOpenpt(flags!, outFd!)),
      tty_open_peer: (masterFd, flags, outFd) =>
        this.result(() => this.ttyOpenPeer(masterFd!, flags!, outFd!)),
      tty_ioctl: (fd, request, argPtr) =>
        this.result(() =>
          runInterruptibleImport(
            options.signalDispatcher,
            () => {
              const res = this.ttyIoctl(fd!, request!, argPtr!)
              if (res === -EINTR && this.pending()) {
                throw new RestartError(RestartClass.SYS)
              }
              return res
            },
            () => -EINTR,
          ),
        ),
      dup: (fd) => {
        this.assertNotLanding()
        return options.descriptors.dup(fd! >>> 0)
      },
      fd_dup: (fd, target, flags) => this.result(() => this.fdDup(fd!, target!, flags!)),
      fd_cloexec: (fd, mode) => this.result(() => this.fdCloexec(fd!, mode!)),
      fill_stdio: (fd) => this.result(() => this.fillStdio(fd! >>> 0)),
      fd_kind: (fd) => {
        this.assertNotLanding()
        return options.descriptors.kind(fd! >>> 0)
      },
      fd_reopen: (
        fd: number,
        oflags: number,
        fdflags: number,
        base: bigint | number,
        out: number,
      ) => {
        const result = this.result(() => this.reopen(fd, oflags, fdflags, BigInt(base), out))
        return result < 0 ? -result : 0
      },
      read: (fd, ptr, length) => this.result(() => this.interruptibleIo(false, fd!, ptr!, length!)),
      write: (fd, ptr, length) => this.result(() => this.interruptibleIo(true, fd!, ptr!, length!)),
      waitid: (idtype, id, waitOptions, outPtr) =>
        this.result(() =>
          this.childMode ? -ProcessErrno.CHILD : this.waitId(idtype!, id!, waitOptions!, outPtr!),
        ),
      wait_job: (job, flags, ptr) =>
        this.result(() =>
          this.childMode ? -ProcessErrno.CHILD : this.waitJob(job!, flags!, ptr!),
        ),
      kill: (pid, signal) => this.result(() => this.killImport(pid!, signal!)),
      kill_job: (job, signal) => this.result(() => this.killJobImport(job!, signal!)),
      setpgid: (pid, pgid) =>
        this.result(() =>
          this.childMode ? -NOSYS : (options.service.setpgid?.(options.pid, pid!, pgid!) ?? -NOSYS),
        ),
      setsid: () =>
        this.result(() =>
          this.childMode ? -NOSYS : (options.service.setsid?.(options.pid) ?? -NOSYS),
        ),
      getpgid: (pid) => this.result(() => this.getpgidImport(pid!)),
      getsid: (pid) => this.result(() => this.getsidImport(pid!)),
      kill_group: (pgid, signal) =>
        this.result(() => {
          if (this.childMode) return -ProcessErrno.PERM
          if (!options.service.killGroup) return -NOSYS
          const res = options.service.killGroup(options.pid, pgid!, checkedKillSignal(signal!))
          this.afterJobControlAction()
          if (!this.landingPending && this.pending()) {
            options.signalDispatcher?.dispatchPendingSignals()
          }
          return res
        }),
      probe_process: (pid) =>
        this.result(() => {
          if (this.childMode) return -ProcessErrno.CHILD
          if (!options.service.canSignalProcess) return -NOSYS
          return options.service.canSignalProcess(options.pid, pid!) ? 0 : -ProcessErrno.PERM
        }),
      start_status: (pid) =>
        this.result(() =>
          this.childMode ? -ProcessErrno.CHILD : options.service.startStatus(options.pid, pid!),
        ),
      release_start_status: (pid) =>
        this.result(() =>
          this.childMode
            ? -ProcessErrno.CHILD
            : (options.service.releaseStartStatus?.(options.pid, pid!) ?? 0),
        ),
      poll: (ptr, count, timeout, out) =>
        this.result(() => this.poll(ptr!, count!, timeout!, out!)),
      itimer_get: (which, outPtr) =>
        this.result(() => runItimerGet(this.timerHost(), which!, outPtr!)),
      itimer_set: (which, newPtr, oldPtr) =>
        this.result(() => runItimerSet(this.timerHost(), which!, newPtr!, oldPtr!)),
      timer_create: (clockId, notify, signo, sivalLo, sivalHi, outIdPtr) =>
        this.result(() =>
          runTimerCreate(
            this.timerHost(),
            clockId!,
            notify!,
            signo!,
            sivalLo!,
            sivalHi!,
            outIdPtr!,
          ),
        ),
      timer_settime: (timerId, flags, newPtr, oldPtr) =>
        this.result(() => runTimerSettime(this.timerHost(), timerId!, flags!, newPtr!, oldPtr!)),
      timer_gettime: (timerId, outPtr) =>
        this.result(() => runTimerGettime(this.timerHost(), timerId!, outPtr!)),
      timer_getoverrun: (timerId) =>
        this.result(() => runTimerGetoverrun(this.timerHost(), timerId!)),
      timer_delete: (timerId) => this.result(() => runTimerDelete(this.timerHost(), timerId!)),
      clock_nanosleep: (clockId, flags, reqPtr, remPtr) =>
        this.result(() => runClockNanosleep(this.timerHost(), clockId!, flags!, reqPtr!, remPtr!)),
      ...signalImports,
    })
  }
  /** Enter Phase 1 fork child mode on this ABI instance. */
  enterChildMode(mode: ProcessChildMode): void {
    this.childMode = mode
    this.landingPending = false
  }
  /** Latch pending fork landing: only fork_restore and bounded __waffle_fatal checkpoints may run until `exitChildMode()`. */
  markLandingPending(): void {
    this.landingPending = true
  }
  /** Exit Phase 1 fork child mode and clear any pending landing latch. */
  exitChildMode(): void {
    this.childMode = undefined
    this.landingPending = false
  }
  get inChildMode(): boolean {
    return this.childMode !== undefined
  }
  get isLandingPending(): boolean {
    return this.landingPending
  }
  private assertNotLanding(): void {
    if (this.landingPending) {
      throw new ErrorConstructor(
        "pending fork landing: only fork_restore and bounded __waffle_fatal checkpoints are permitted",
      )
    }
  }
  private killImport(pid: number, signal: number): number {
    if (this.childMode) {
      if (pid !== this.childMode.childPid) return -ProcessErrno.PERM
      const sig = checkedKillSignal(signal)
      if (sig === 0) return 0
      return this.signalBackend.signal(sig, RuntimeSignalMode.RAISE)
    }
    const sig = checkedKillSignal(signal)
    const allowed =
      sig === 0 && this.options.service.canProbe
        ? this.options.service.canProbe(this.options.pid, pid)
        : this.options.service.canSignal?.(this.options.pid, pid)
    if (allowed === false) return -ProcessErrno.PERM
    if (sig === 0 && allowed === true) return 0
    this.options.service.kill(pid, sig)
    this.afterJobControlAction()
    if (!this.landingPending && this.pending()) {
      this.options.signalDispatcher?.dispatchPendingSignals()
    }
    return 0
  }
  private killJobImport(job: number, signal: number): number {
    if (this.childMode) return -ProcessErrno.PERM
    const sig = checkedKillSignal(signal)
    const allowed =
      sig === 0 && this.options.service.canProbeJob
        ? this.options.service.canProbeJob(this.options.pid, job)
        : this.options.service.canSignalJob?.(this.options.pid, job)
    if (allowed === false) return -ProcessErrno.PERM
    if (sig === 0 && allowed === true) return 0
    this.options.service.killJob(job, sig)
    this.afterJobControlAction()
    if (!this.landingPending && this.pending()) {
      this.options.signalDispatcher?.dispatchPendingSignals()
    }
    return 0
  }
  private getpgidImport(pid: number): number {
    if (this.childMode) {
      if (pid !== 0 && pid !== this.childMode.childPid) return -ProcessErrno.PERM
      return this.options.service.getpgid?.(this.options.pid, 0) ?? -NOSYS
    }
    return this.options.service.getpgid?.(this.options.pid, pid) ?? -NOSYS
  }
  private getsidImport(pid: number): number {
    if (this.childMode) {
      if (pid !== 0 && pid !== this.childMode.childPid) return -ProcessErrno.PERM
      return this.options.service.getsid?.(this.options.pid, 0) ?? -NOSYS
    }
    return this.options.service.getsid?.(this.options.pid, pid) ?? -NOSYS
  }
  private spawnDiagnostic(pid: number, ptr: number, capacity: number): number {
    if (
      !Number.isInteger(pid) ||
      pid < 0 ||
      pid > 0x7fffffff ||
      !Number.isInteger(ptr) ||
      ptr < -0x80000000 ||
      ptr > 0xffffffff ||
      !Number.isInteger(capacity) ||
      capacity < -0x80000000 ||
      capacity > 0xffffffff
    )
      return -ProcessErrno.INVAL
    if (this.childMode && pid !== 0) return -ProcessErrno.CHILD
    this.options.service.cwd(this.options.pid)
    const output = this.span(ptr, capacity)
    const text =
      pid === 0
        ? this.signalView.spawnDiagnostic
        : this.options.service.spawnDiagnostic?.(this.options.pid, pid)
    if (text === undefined) return -NOSYS
    if (text === null) return -ProcessErrno.AGAIN
    const bytes = diagnosticBytes(text),
      length = typedArrayLength(bytes)
    this.options.service.cwd(this.options.pid)
    if (pid !== 0) this.options.service.spawnDiagnostic?.(this.options.pid, pid)
    if (length <= capacity >>> 0) typedArraySet(output, bytes)
    return length
  }
  private cwd(ptr: number, capacity: number): number {
    if (
      !Number.isInteger(ptr) ||
      !Number.isInteger(capacity) ||
      ptr < -0x80000000 ||
      ptr > 0xffffffff ||
      capacity < -0x80000000 ||
      capacity > 0xffffffff
    )
      return -ProcessErrno.INVAL
    const cwd = this.options.service.cwd(this.options.pid)
    const bytes = new TextEncoder().encode(cwd)
    const output = this.span(ptr, capacity)
    this.options.service.cwd(this.options.pid)
    if (bytes.length <= capacity >>> 0) output.set(bytes)
    return bytes.length
  }
  private reopen(fd: number, oflags: number, fdflags: number, base: bigint, out: number): number {
    const view = this.view(out, 4)
    const result = reopenDescriptor(
      this.options.descriptors,
      this.options.fs,
      fd >>> 0,
      oflags,
      fdflags,
      base,
    )
    if (result < 0) return result
    view.setUint32(0, result, true)
    return 0
  }
  private result(operation: () => number): number {
    this.assertNotLanding()
    try {
      return operation()
    } catch (caught) {
      // When both exit completion callbacks fail, the guest sees the notice's errno.
      const error = caught instanceof ExitCompletionError ? caught.notice : caught
      if (error instanceof ProcessError || error instanceof FilesystemError) return -error.errno
      if (error instanceof RangeError) return -48 // ENOMEM, including host buffer allocation.
      throw caught
    }
  }
  private memory(): WebAssembly.Memory {
    return typeof this.options.memory === "function" ? this.options.memory() : this.options.memory
  }
  private span(ptr: number, length: number): Uint8Array {
    ptr >>>= 0
    length >>>= 0
    const memory = this.memory()
    if (length > memory.buffer.byteLength - ptr)
      throw new ProcessError(FAULT, "guest memory out of bounds")
    return new Uint8ArrayConstructor(memory.buffer, ptr, length)
  }
  private view(ptr: number, length: number): DataView {
    const bytes = this.span(ptr, length)
    return new DataViewConstructor(
      typedArrayBuffer(bytes),
      typedArrayByteOffset(bytes),
      typedArrayByteLength(bytes),
    )
  }
  private decodeAccessString(ptr: number, length: number, allowEmpty: boolean): string {
    const bytes = new Uint8ArrayConstructor(this.span(ptr, length))
    let text: string
    try {
      text = pathDecode.decode(bytes)
    } catch {
      throw new ProcessError(ProcessErrno.INVAL, "invalid path encoding")
    }
    if ((!allowEmpty && !text) || text.includes("\0")) {
      throw new ProcessError(ProcessErrno.INVAL, "invalid path")
    }
    return text
  }
  private execAccess(ptr: number, length: number, cwdPtr: number, cwdLength: number): number {
    const path = this.decodeAccessString(ptr, length, false)
    const cwd = this.decodeAccessString(cwdPtr, cwdLength, true)
    if (cwd !== "" && !cwd.startsWith("/")) return -ProcessErrno.INVAL
    const service = this.options.service
    if (service.execAccessSync) {
      return service.execAccessSync(this.options.pid, path, cwd)
    }
    if (!service.requestExecAccess) return -ProcessErrno.NOTSUP
    const wake = this.options.wake
    if (!wake) return -ProcessErrno.NOTSUP
    return runInterruptibleImport(
      this.options.signalDispatcher,
      () => {
        const res = waitForExecAccess(wake, {
          submit: () => service.requestExecAccess!(this.options.pid, path, cwd),
          ...(service.registerRevocation
            ? { registerRevocation: (hook) => service.registerRevocation!(this.options.pid, hook) }
            : {}),
          checkFatal: () => this.checkFatal(),
          afterJobControlAction: () => this.afterJobControlAction(),
          pending: () => Boolean(this.pending()),
          wait: this.options.wait,
        })
        if (res === -EINTR && this.pending()) {
          throw new RestartError(RestartClass.SYS)
        }
        return res
      },
      () => -EINTR,
    )
  }
  private spawnRequest(ptr: number, length: number, replacing = false): SpawnRequest {
    // Guest memory may be resizable; TextDecoder's WebIDL input requires a fixed buffer.
    const bytes = new Uint8ArrayConstructor(this.span(ptr, length))
    return parseSpawnRequestJson(bytes, this.options.descriptors, replacing)
  }
  private exec(ptr: number, length: number): number {
    this.signalView.spawnDiagnostic = ""
    try {
      if (
        !Number.isInteger(ptr) ||
        !Number.isInteger(length) ||
        ptr < -0x80000000 ||
        ptr > 0xffffffff ||
        length < -0x80000000 ||
        length > 0xffffffff
      )
        throw new ProcessError(ProcessErrno.INVAL, "exec arguments must be i32 values")
      const parsed = this.spawnRequest(ptr, length, true)
      const request: ExecRequest = {
        executable: parsed.executable,
        argv: parsed.argv,
        env: parsed.env,
        cwd: parsed.cwd,
        fds: parsed.fds,
        ...(parsed.exactDescriptors === undefined
          ? {}
          : { exactDescriptors: parsed.exactDescriptors }),
      }
      if (this.childMode) return this.childMode.exec(request)
      if (!this.options.service.exec)
        throw new ProcessError(NOSYS, "process service has no exec capability")
      const wake = this.options.wake
      if (!wake || !this.options.service.registerRevocation)
        throw new ProcessError(
          ProcessErrno.NOTSUP,
          "exec requires a process wake and revocation registration",
        )
      const unregister = this.options.service.registerRevocation(this.options.pid, () => {
        atomicsAdd(wake, 0, 1)
        atomicsNotify(wake, 0)
      })
      try {
        const completion = this.options.service.exec(this.options.pid, request)
        return this.waitExec(completion, wake)
      } finally {
        unregister()
      }
    } catch (error) {
      // A hostile throw must reach the exec diagnostic, so the check cannot trap.
      if (errorInstance(error, ExecutionUnwind)) throw error
      this.checkFatal()
      // A sibling can win while this caller prepares its bindings, before the page
      // even sees a notice. The losing caller still cannot return to the old image.
      const arbiter = this.signalView.signals.arbiter
      if (arbiter && this.options.wake && readArbiter(arbiter).kind !== ArbiterState.RUNNING)
        return this.waitExec(undefined, this.options.wake)
      this.signalView.spawnDiagnostic = describeStartError(error)
      throw spawnError(error)
    }
  }
  private resolveSpawnOwner(): OwnerSpawnRequester | null {
    if (this.spawnOwner !== undefined) return this.spawnOwner
    this.spawnOwner =
      this.options.requestSpawn ?? serviceSpawnRequester(this.options.service) ?? null
    return this.spawnOwner
  }
  private spawn(ptr: number, length: number): number {
    this.signalView.spawnDiagnostic = ""
    try {
      // A missing facility is reported before the request is read, as Linux reports ENOSYS.
      const owner = this.resolveSpawnOwner()
      if (!owner) throw new ProcessError(NOSYS, "spawn requires a process owner")
      const request = this.spawnRequest(ptr, length)
      const result = this.ownerSpawn(owner, request)
      this.options.signalDispatcher?.dispatchAfterEffect()
      this.signalView.spawnDiagnostic = ""
      return result
    } catch (error) {
      // spawnError rethrows an unwind or guest Wasm throw; it reads hostile throws without trapping.
      const normalized = spawnError(error)
      const diagnostic = describeStartError(error)
      this.options.signalDispatcher?.dispatchAfterEffect()
      this.signalView.spawnDiagnostic = diagnostic
      throw normalized
    }
  }
  /** The guest has nothing to unwind: a fatal signal withdraws or abandons the request.
   * On job stop or deliverable handled signal, cancel only if unclaimed; if the owner already
   * claimed the lane, finish waiting for the committed result and handle signals/stop after (I10). */
  private ownerSpawn(owner: OwnerSpawnRequester, request: SpawnRequest): number {
    const service = this.options.service
    const waitWord = this.options.park ?? this.options.wake
    if (!waitWord)
      throw new ProcessError(ProcessErrno.NOTSUP, "owner spawn requires a process wake")
    const unregister = service.registerRevocation?.(this.options.pid, () => {
      atomicsAdd(waitWord, 0, 1)
      atomicsNotify(waitWord, 0)
    })
    let allowSignalCancel = true
    try {
      for (;;) {
        const outcome = this.runOwnerSpawnStep(owner, request, waitWord, allowSignalCancel)
        if (outcome === "retry") continue
        if (outcome === "retry-no-signal") {
          allowSignalCancel = false
          continue
        }
        this.afterJobControlAction()
        return outcome
      }
    } finally {
      unregister?.()
    }
  }
  private canDispatchSpawnSignal(): boolean {
    const dispatcher = this.options.signalDispatcher
    return (
      dispatcher !== undefined &&
      dispatcher.hasDispatcher &&
      !dispatcher.isInCriticalSection &&
      !this.landingPending
    )
  }
  private runOwnerSpawnStep(
    owner: OwnerSpawnRequester,
    request: SpawnRequest,
    waitWord: Int32Array,
    allowSignalCancel: boolean,
  ): number | "retry" | "retry-no-signal" {
    try {
      return this.runOwnerSpawnAttempt(owner, request, waitWord, allowSignalCancel)
    } catch (error) {
      // A hostile throw must reach the spawn diagnostic, so the check cannot trap.
      if (errorInstance(error, ExecutionUnwind) || isGuestWasmThrow(error)) throw error
      this.afterJobControlAction()
      throw error
    }
  }
  private runOwnerSpawnAttempt(
    owner: OwnerSpawnRequester,
    request: SpawnRequest,
    waitWord: Int32Array,
    allowSignalCancel: boolean,
  ): number | "retry" | "retry-no-signal" {
    this.checkFatal()
    this.afterJobControlAction()
    if (allowSignalCancel && this.pending() && this.canDispatchSpawnSignal()) {
      const outcome = this.options.signalDispatcher!.dispatchPendingSignals()
      if (outcome.kind !== SignalDispatchKind.dispatched) return "retry-no-signal"
    }
    const ticket = owner(this.options.pid, request)
    try {
      return this.waitSpawn(ticket, waitWord, allowSignalCancel)
    } catch (error) {
      if (errorInstance(error, ExecutionUnwind)) ticket.cancel()
      throw error
    }
  }
  private tryCancelStoppedSpawn(ticket: OwnerSpawnTicket): number | "retry" | "claimed" {
    if (ticket.cancel()) return "retry"
    return ticket.poll() ?? "claimed"
  }
  private tryCancelSignaledSpawn(
    ticket: OwnerSpawnTicket,
  ): number | "retry" | "retry-no-signal" | "claimed" {
    if (!ticket.cancel()) return ticket.poll() ?? "claimed"
    const outcome = this.options.signalDispatcher!.dispatchPendingSignals()
    return outcome.kind === SignalDispatchKind.dispatched ? "retry" : "retry-no-signal"
  }
  private waitSpawn(
    ticket: OwnerSpawnTicket,
    wake: Int32Array,
    allowSignalCancel: boolean,
  ): number | "retry" | "retry-no-signal" {
    let claimed = false
    const spawnWait = this.options.waitFatal ?? this.options.wait
    for (;;) {
      const sequence = controlLoad(wake, 0)
      this.checkFatal()
      const result = ticket.poll()
      if (result !== undefined) return result
      const stopAction =
        !claimed && this.options.isJobStopped?.() ? this.tryCancelStoppedSpawn(ticket) : undefined
      if (stopAction !== undefined && stopAction !== "claimed") return stopAction
      if (stopAction === "claimed") claimed = true
      const sigAction =
        !claimed && allowSignalCancel && this.pending() && this.canDispatchSpawnSignal()
          ? this.tryCancelSignaledSpawn(ticket)
          : undefined
      if (sigAction !== undefined && sigAction !== "claimed") return sigAction
      if (sigAction === "claimed") claimed = true
      if (spawnWait) spawnWait(Infinity, wake, sequence)
      else controlWait(wake, 0, sequence)
    }
  }
  private waitExec(completion: SharedArrayBuffer | undefined, wake: Int32Array): number {
    for (;;) {
      const sequence = controlLoad(wake, 0)
      this.checkFatal()
      const result = completion && readExecCompletion(completion)
      const arbiter = this.signalView.signals.arbiter
      if (
        result &&
        result.result < 0 &&
        (!arbiter || readArbiter(arbiter).kind === ArbiterState.RUNNING)
      ) {
        this.signalView.spawnDiagnostic = result.diagnostic
        this.afterJobControlAction()
        return result.result
      }
      const execWait = this.options.waitFatal ?? this.options.wait
      if (execWait) execWait(Infinity, wake, sequence)
      else controlWait(wake, 0, sequence)
      this.checkFatal()
    }
  }
  private pipe(ptr: number, flags: number): number {
    if ((flags & ~DESCRIPTOR_CLOEXEC) !== 0) return -ProcessErrno.INVAL
    // Validate before retaining endpoints or mutating the descriptor namespace.
    this.span(ptr, 8)
    const endpoints = this.options.createPipe?.() ?? this.localPipeEndpoints()
    const cloexec = (flags & DESCRIPTOR_CLOEXEC) !== 0
    const descriptors = this.options.descriptors
    let fds: readonly [number, number]
    try {
      fds = descriptors.addPipe(describeResource(endpoints[0]), describeResource(endpoints[1]), {
        readBase: READ | FILESTAT_GET | POLL | FDSTAT_SET_FLAGS,
        writeBase: WRITE | FILESTAT_GET | POLL | FDSTAT_SET_FLAGS,
        cloexec,
      })
    } catch (error) {
      // Neither end stayed in the table; closing an end its descriptor already closed is a no-op.
      endpoints[0].close?.()
      endpoints[1].close?.()
      throw error
    }
    try {
      const output = this.view(ptr, 8)
      dataViewSetUint32(output, 0, fds[0], true)
      dataViewSetUint32(output, 4, fds[1], true)
      return 0
    } catch (error) {
      descriptors.close(fds[0])
      descriptors.close(fds[1])
      throw error
    }
  }
  /** dup3 (EXACT) or F_DUPFD (lowest free at or above `target`), optionally close-on-exec. */
  private fdDup(fd: number, target: number, flags: number): number {
    if ((flags & ~(DESCRIPTOR_CLOEXEC | DUP_EXACT)) !== 0) return -ProcessErrno.INVAL
    fd >>>= 0
    target >>>= 0
    const cloexec = (flags & DESCRIPTOR_CLOEXEC) !== 0
    const descriptors = this.options.descriptors
    if (!descriptors.get(fd)) return -ProcessErrno.BADF
    if (!(flags & DUP_EXACT)) {
      if (target > descriptors.highestDescriptor) return -ProcessErrno.INVAL
      return descriptors.dupFrom(fd, target, cloexec)
    }
    if (target > descriptors.highestDescriptor) return -ProcessErrno.BADF
    if (target === fd) return -ProcessErrno.INVAL
    return descriptors.dupTo(fd, target, cloexec)
  }
  private fillStdio(fd: number): number {
    if (fd >= FIRST_PREOPEN_FD) return -ProcessErrno.INVAL
    return this.options.descriptors.fillStream(
      fd,
      createNullDevice(),
      READ | WRITE | FILESTAT_GET | FDSTAT_SET_FLAGS | POLL,
    )
  }
  /** Mode 0 clears, 1 sets, 2 queries (returns 0 or 1). */
  private fdCloexec(fd: number, mode: number): number {
    const descriptors = this.options.descriptors
    const cloexec = descriptors.closeOnExec(fd >>> 0)
    if (cloexec === undefined) return -ProcessErrno.BADF
    if (mode === 2) return cloexec ? 1 : 0
    if (mode !== 0 && mode !== 1) return -ProcessErrno.INVAL
    const err = descriptors.setCloexec(fd >>> 0, mode === 1)
    return err === 0 ? 0 : -err
  }
  private ttyHost(): TtyAbiHost {
    return {
      pid: this.options.pid,
      descriptors: this.options.descriptors,
      openpt: (flags) =>
        this.options.ttyOpenpt?.(flags) ??
        this.options.service.ttyOpenpt?.(this.options.pid, flags),
      openPeer: (master, flags) =>
        this.options.ttyOpenPeer?.(master, flags) ??
        this.options.service.ttyOpenPeer?.(this.options.pid, master.endpointId, flags),
      span: (ptr, length) => this.span(ptr, length),
      view: (ptr, length) => this.view(ptr, length),
    }
  }
  private timerHost(): TimerAbiHost {
    return {
      pid: this.options.pid,
      service: this.options.service,
      signalView: this.signalView,
      dispatcher: this.options.signalDispatcher,
      park: this.options.park,
      wake: this.options.wake,
      wait: this.options.wait,
      inChildMode: () => this.childMode !== undefined,
      hasPendingLanding: () => this.landingPending,
      checkFatal: () => this.checkFatal(),
      parkIfStopped: this.options.parkIfStopped,
      view: (ptr, length) => this.view(ptr, length),
      nowNs: this.options.nowNs,
      monotonicOriginNs: this.options.monotonicOriginNs,
    }
  }
  private ttyOpenpt(flags: number, outPtr: number): number {
    return runTtyOpenpt(this.ttyHost(), flags, outPtr)
  }
  private ttyOpenPeer(masterFd: number, flags: number, outPtr: number): number {
    return runTtyOpenPeer(this.ttyHost(), masterFd, flags, outPtr)
  }
  private ttyIoctl(fd: number, request: number, argPtr: number): number {
    return runTtyIoctl(this.ttyHost(), fd, request, argPtr)
  }
  private localPipeEndpoints(): readonly [PipeEndpoint, PipeEndpoint] {
    const controller = new PipeController({
      capacity: this.options.pipeCapacity,
      wake: this.options.wake,
      interrupted: () => this.pending(),
      realmLocal: true,
    })
    const read = controller.retain(this.options.pid, PipeDirection.READ)
    let write: PipeEndpoint
    try {
      write = controller.retain(this.options.pid, PipeDirection.WRITE)
    } catch (error) {
      read.close()
      throw error
    }
    const unregister = this.options.service.registerRevocation?.(this.options.pid, () =>
      controller.revoke(this.options.pid),
    )
    if (unregister) {
      let remaining = 2
      const endpoints = [read, write]
      for (let index = 0; index < endpoints.length; index++) {
        const endpoint = endpoints[index]!
        const close = endpoint.close
        let closed = false
        endpoint.close = () => {
          if (closed) return
          closed = true
          try {
            reflectApply(close, endpoint, [])
          } finally {
            if (--remaining === 0) unregister()
          }
        }
      }
    }
    return [read, write]
  }
  private descriptor(fd: number, rights: bigint): Descriptor {
    const entry = this.options.descriptors.get(fd >>> 0)
    if (!entry) throw new ProcessError(ProcessErrno.BADF, `missing descriptor ${fd}`)
    if ((entry.rightsBase & rights) !== rights)
      throw new ProcessError(NOTCAPABLE, "descriptor rights denied")
    return entry
  }
  private interruptibleIo(write: boolean, fd: number, ptr: number, length: number): number {
    this.descriptor(fd, write ? WRITE : READ)
    return runInterruptibleImport(
      this.options.signalDispatcher,
      () => {
        const result = this.io(write, fd, ptr, length)
        if (result === -EINTR && this.pending()) {
          throw new RestartError(RestartClass.SYS)
        }
        return result
      },
      () => -EINTR,
    )
  }
  private io(write: boolean, fd: number, ptr: number, length: number): number {
    const entry = this.descriptor(fd, write ? WRITE : READ),
      resource = entry.resource
    if (resource.kind === NodeKinds.DIRECTORY) return -ISDIR
    const bytes = this.span(ptr, length)
    // An empty socket write still sends, so it can report a pending error or raise SIGPIPE.
    if (typedArrayLength(bytes) === 0 && (!write || resource.kind !== NodeKinds.SOCKET)) return 0
    if (resource.kind === NodeKinds.FILE) return this.fileIO(write, resource, bytes)
    const stream: NonblockingStream = resource
    if (write && stream.tryWrite) {
      const result = stream.tryWrite([bytes])
      if (
        result === -EPIPE &&
        !stream.suppressSigpipe &&
        (stream.kind === NodeKinds.PIPE || stream.kind === NodeKinds.SOCKET)
      ) {
        this.options.raiseSigpipe?.()
      }
      return result
    }
    if (!write && stream.tryRead) return stream.tryRead([bytes])
    // readiness describes availability, not whether read/write may enter a blocking callback.
    // A terminal backed only by preview1 stdin must opt into the immediate I/O contract.
    return stream.kind === NodeKinds.TERMINAL ? -ProcessErrno.AGAIN : -NOSYS
  }
  private fileIO(write: boolean, resource: FileResource, bytes: Uint8Array): number {
    const fs: NonblockingFileSystem = this.options.fs
    if (!write) {
      return fs.tryRead ? fs.tryRead(resource.handle, [bytes]) : fs.read(resource.handle, [bytes])
    }
    const liveFlags = fs.getFileFlags?.(resource.handle)
    const isAppend = liveFlags !== undefined ? (liveFlags & 1) !== 0 : resource.append
    if (isAppend) {
      const result = fs.tryAppend
        ? fs.tryAppend(resource.handle, [bytes])
        : fs.append(resource.handle, [bytes])
      return typeof result === "number" ? result : result.written
    }
    return fs.tryWrite ? fs.tryWrite(resource.handle, [bytes]) : fs.write(resource.handle, [bytes])
  }
  private waitId(idtype: number, id: number, options: number, outPtr: number): number {
    const wake = this.options.wake ?? this.options.park
    const word = wake ?? this.signalView.physicalInterrupt
    const watchesStateChange = (options & (WaitIdOptions.WSTOPPED | WaitIdOptions.WCONTINUED)) !== 0
    const hasRegisteredWake =
      wake !== undefined && this.options.service.registerWaitWake !== undefined
    const sharesServiceWake = wake !== undefined && sameWord(this.options.service.wake, wake)
    // `registerWaitWake` only signals child exit; keep bounded rescans when host waits also
    // watch stop/continue transitions without sharing the service wake word.
    const waitTimeout =
      sharesServiceWake || (hasRegisteredWake && !watchesStateChange)
        ? Infinity
        : UNREGISTERED_JOB_WAIT_MS
    return runWaitIdImport(
      {
        dispatcher: this.options.signalDispatcher,
        wake,
        word,
        waitTimeout,
        wait: this.options.wait,
        registerWaitWake: () =>
          wake ? this.options.service.registerWaitWake?.(this.options.pid, wake) : undefined,
        span: (ptr, len) => this.span(ptr, len),
        view: (ptr, len) => this.view(ptr, len),
        checkFatal: () => this.checkFatal(),
        afterJobControlAction: () => this.afterJobControlAction(),
        pending: () => this.pending(),
        query: (t, i, o) => this.options.service.waitid(this.options.pid, t, i, o),
      },
      idtype,
      id,
      options,
      outPtr,
    )
  }
  private writeWaitResult(ptr: number, result: ProcessWaitResult): void {
    const output = this.view(ptr, 8)
    let kind = 4
    let value = 0
    if (result.kind === ProcessExitKind.EXITED) [kind, value] = [0, result.code]
    else if (result.kind === ProcessExitKind.SIGNALED) [kind, value] = [1, result.code]
    else if (result.kind === ProcessExitKind.START_FAILED)
      [kind, value] = [2, startFailureErrno(result.error)]
    else if (result.kind === ProcessWaitStateKind.STOPPED) [kind, value] = [3, result.code]
    dataViewSetUint32(output, 0, kind, true)
    dataViewSetInt32(output, 4, value, true)
  }
  private afterJobControlAction(): void {
    this.options.parkIfStopped?.()
    this.checkFatal()
  }
  private notifyLocalWake(): void {
    const wake = this.options.wake
    if (!wake) return
    atomicsAdd(wake, 0, 1)
    atomicsNotify(wake, 0)
  }
  private waitJob(job: number, flags: number, ptr: number): number {
    if (flags !== JobWait.BLOCK && flags !== JobWait.POLL && flags !== JobWait.CLEANUP)
      return -ProcessErrno.INVAL
    if (flags === JobWait.CLEANUP) return this.cleanupWait(job, ptr)
    this.span(ptr, 8) // Faults must not consume a completed job.
    const wake = this.options.wake ?? this.options.park
    const release = wake
      ? this.options.service.registerJobWake?.(this.options.pid, job, wake)
      : undefined
    const word = wake ?? this.signalView.physicalInterrupt
    // Block timer-free whenever a publisher wakes `word` (shared directory wake or registered job wake);
    // standalone/unregistered callers without a completion publisher fall back to bounded rescan.
    const waitTimeout =
      release !== undefined || (wake !== undefined && sameWord(this.options.service.wake, wake))
        ? Infinity
        : UNREGISTERED_JOB_WAIT_MS
    const pollWaitJob = (): number => {
      for (;;) {
        this.checkFatal()
        const sequence = controlLoad(word, 0)
        this.afterJobControlAction()
        const result = this.tryWaitJob(job, ptr)
        if (result) {
          this.writeWaitResult(ptr, result)
          return 0
        }
        this.checkFatal()
        if (flags === JobWait.POLL) return -ProcessErrno.AGAIN
        if (this.pending()) throw new RestartError(RestartClass.SYS)
        if (this.options.wait) this.options.wait(waitTimeout, word, sequence)
        else controlWait(word, 0, sequence, waitTimeout)
      }
    }
    try {
      return runInterruptibleImport(this.options.signalDispatcher, pollWaitJob, () => -EINTR)
    } finally {
      release?.()
    }
  }
  private tryWaitJob(job: number, ptr: number): ProcessExit | null {
    if (!this.options.service.jobEmpty(this.options.pid, job)) return null
    this.checkFatal()
    // A host readiness callback may grow memory. Validate again before consuming the job.
    this.span(ptr, 8)
    this.checkFatal()
    return this.options.service.waitJob(this.options.pid, job)
  }
  private cleanupWait(job: number, ptr: number): number {
    this.span(ptr, 8)
    const wake = this.options.wake
    if (this.options.service.jobOf(this.options.pid) === job) return -ProcessErrno.INVAL
    if (!wake) return -58
    const shared = sameWord(this.options.service.wake, wake)
    if (
      !shared &&
      (!this.options.service.registerJobCleanupWake || !this.options.service.registerRevocation)
    )
      return -58
    const releaseJob = this.options.service.registerJobCleanupWake?.(this.options.pid, job, wake)
    let releaseOwner: (() => void) | undefined
    try {
      releaseOwner = this.options.service.registerRevocation?.(this.options.pid, () => {
        atomicsAdd(wake, 0, 1)
        atomicsNotify(wake, 0)
      })
      return this.runCleanupWait(job, ptr, wake)
    } catch (error) {
      this.checkFatal()
      throw error
    } finally {
      releaseOwner?.()
      releaseJob?.()
    }
  }
  private runCleanupWait(job: number, ptr: number, wake: Int32Array): number {
    for (;;) {
      const sequence = controlLoad(wake, 0)
      this.afterJobControlAction()
      if (this.collectCleanup(job, ptr)) return 0
      if (this.options.wait) this.options.wait(Infinity, wake, sequence)
      else controlWait(wake, 0, sequence)
      this.afterJobControlAction()
    }
  }
  private collectCleanup(job: number, ptr: number): boolean {
    if (!this.options.service.jobCleanupReady(this.options.pid, job)) return false
    this.span(ptr, 8)
    this.checkFatal()
    const result = this.options.service.waitJob(this.options.pid, job)
    if (!result) return false
    this.writeWaitResult(ptr, result)
    return true
  }
  private checkFatal(): void {
    const outcome = readOutcome(this.signalView.physicalOutcome)
    if (outcome?.kind === ProcessExitKind.SIGNALED) throw new ProcessSignalExit(outcome.code)
  }
  private pending(): boolean {
    return claimedSignalPending(this.signalClaim, this.signalView.signals)
  }
  private pollCapabilities(): PollCapabilities {
    return {
      futexReady: Boolean(this.options.futexReady),
      childStopped: Boolean(this.options.service.childStopped),
      childContinued: Boolean(this.options.service.childContinued),
    }
  }
  private validPollKind(kind: number): boolean {
    return validPollKind(kind, this.pollCapabilities())
  }
  private pollWakeContext(): PollWakeContext {
    return {
      pid: this.options.pid,
      service: this.options.service,
      fs: this.options.fs,
      descriptors: this.options.descriptors,
      wake: this.options.wake,
      park: this.options.park,
      pollRight: POLL,
      descriptor: (fd, rights) => this.descriptor(fd, rights),
    }
  }
  registerPoll(
    subscriptions: readonly PollSubscription[],
    ownership: "local" | "shared" = "local",
  ): PollWakeRegistration {
    for (const subscription of subscriptions) {
      if (!this.validPollKind(subscription.kind))
        throw new ProcessError(ProcessErrno.INVAL, "invalid poll subscription kind")
      if (!Number.isInteger(subscription.id) || subscription.id < 0 || subscription.id > 0xffffffff)
        throw new ProcessError(ProcessErrno.INVAL, "invalid poll subscription id")
    }
    const ctx = this.pollWakeContext()
    if (ownership === "shared") return this.sharedPollRegistration(ctx, subscriptions)
    const unregister: (() => void)[] = []
    let disposed = false
    try {
      const covered = registerPollWakes(ctx, subscriptions, this.options.wake, unregister)
      return {
        wake: this.options.wake,
        covered,
        dispose: () => {
          if (disposed) return
          disposed = true
          const cleanup = releasePollWakes(unregister)
          if (cleanup.failed) throw cleanup.error
        },
      }
    } catch (error) {
      releasePollWakes(unregister)
      throw error
    }
  }

  private sharedPollRegistration(
    ctx: PollWakeContext,
    subscriptions: readonly PollSubscription[],
  ): PollWakeRegistration {
    const wake = this.options.wake
    let covered = wake !== undefined && sameWord(this.options.service.wake, wake)
    for (let index = 0; index < subscriptions.length; index++) {
      if (!sharedPollSource(ctx, subscriptions[index]!, wake)) covered = false
    }
    return { wake, covered, dispose() {} }
  }
  private readiness(sub: Subscription, timeout: number): Readiness | null {
    if (sub.kind === PollKind.CHILD_STOP || sub.kind === PollKind.CHILD_CONTINUE)
      return this.childStateReadiness(sub)
    if (sub.kind === PollKind.FUTEX) return this.futexReadiness(sub.id)
    if (sub.kind === PollKind.CHILD_START)
      return this.options.service.startStatus(this.options.pid, sub.id) !== -ProcessErrno.AGAIN
        ? READ_READY
        : null
    if (sub.kind === PollKind.JOB_EMPTY)
      return this.options.service.jobEmpty(this.options.pid, sub.id) ? READ_READY : null
    if (sub.kind === PollKind.CHILD_EXIT)
      return this.options.service.childExited(this.options.pid, sub.id) ? READ_READY : null
    if (sub.kind === PollKind.FS_COMPLETION) return this.filesystemCompletionReadiness(sub.id)
    return this.descriptorReadiness(sub, timeout)
  }
  private childStateReadiness(sub: Subscription): Readiness | null {
    const ready =
      sub.kind === PollKind.CHILD_STOP
        ? this.options.service.childStopped?.(this.options.pid, sub.id)
        : this.options.service.childContinued?.(this.options.pid, sub.id)
    return ready ? READ_READY : null
  }
  private futexReadiness(id: number): Readiness | null {
    const ready = this.options.futexReady?.(id)
    if (ready === undefined) throw new ProcessError(ProcessErrno.BADF, "unknown futex watch")
    return ready ? READ_READY : null
  }
  private filesystemCompletionReadiness(id: number): Readiness | null {
    const fs: NonblockingFileSystem = this.options.fs
    const ready = this.options.service.filesystemReady
      ? this.options.service.filesystemReady(this.options.pid, id)
      : fs.readiness?.(id)?.ready
    if (ready === undefined)
      throw new ProcessError(NOSYS, "filesystem completion service is unavailable")
    return ready ? READ_READY : null
  }
  private descriptorReadiness(sub: Subscription, timeout: number): Readiness {
    const fs: NonblockingFileSystem = this.options.fs
    const resource = this.descriptor(sub.id, POLL).resource
    if (resource.kind === NodeKinds.FILE) {
      // Zero-time read observation reports regular-file readiness, not whether
      // a previous asynchronous I/O has completed.
      // Waiting polls still follow those completions before retrying the I/O.
      if (sub.kind === PollKind.FD_READ && timeout === 0) return READ_READY
      return fs.ioReadiness?.(resource.handle, sub.kind === PollKind.FD_WRITE) ?? RW_READY
    }
    if (resource.kind === NodeKinds.DIRECTORY) return RW_READY
    // Preview1 terminal callbacks may block. Availability there is not immediate ABI I/O:
    // an unsupported direction must not report ready (including hangup) forever after EAGAIN.
    if (
      resource.kind === NodeKinds.TERMINAL &&
      !(sub.kind === PollKind.FD_WRITE ? resource.tryWrite : resource.tryRead)
    ) {
      return NOT_READY
    }
    if (this.pollWatch && resource.unwatchReadiness && !setHas(this.pollWatch.seen, resource)) {
      setAdd(this.pollWatch.seen, resource)
      arrayAppend(this.pollWatch.unregister, () => resource.unwatchReadiness!())
    }
    return resource.readiness()
  }
  private pollFilesystemWait(sub: Subscription): FilesystemWait {
    if (sub.kind === PollKind.FS_COMPLETION)
      return this.options.service.filesystemReady ? FilesystemWait.NONE : FilesystemWait.PENDING
    if (sub.kind !== PollKind.FD_READ && sub.kind !== PollKind.FD_WRITE) return FilesystemWait.NONE
    const resource = this.descriptor(sub.id, POLL).resource
    if (resource.kind !== NodeKinds.FILE) return FilesystemWait.NONE
    const fs: NonblockingFileSystem = this.options.fs
    return fs.ioPending?.(resource.handle, sub.kind === PollKind.FD_WRITE)
      ? FilesystemWait.PENDING
      : FilesystemWait.FILE
  }
  private poll(ptr: number, count: number, timeout: number, out: number): number {
    count >>>= 0
    if (!Number.isInteger(timeout) || timeout < -1) return -ProcessErrno.INVAL
    const parsed = parsePollSubscriptions(
      this.memory().buffer.byteLength,
      (offset, length) => this.view(offset, length),
      ptr,
      count,
      this.childMode !== undefined,
      this.pollCapabilities(),
    )
    if (typeof parsed === "number") return parsed
    this.span(out, count * 16)
    const subscriptions = parsed
    const deadline = timeout === -1 ? Infinity : this.now() + timeout
    return runInterruptibleImport(
      this.options.signalDispatcher,
      () => this.runPollAttempt(subscriptions, timeout, deadline, out),
      () => 0,
    )
  }
  private runPollAttempt(
    subscriptions: readonly Subscription[],
    timeout: number,
    deadline: number,
    out: number,
  ): number {
    const restartClass = pollRestartClass(subscriptions, timeout)
    this.checkFatal()
    this.options.parkIfStopped?.()
    this.checkFatal()
    if (this.pending()) throw new RestartError(restartClass)
    const unregister: (() => void)[] = []
    const armWatchKicks: (() => void)[] = []
    const prevWatch = this.pollWatch
    this.pollWatch = { seen: new SetConstructor<Stream>(), unregister }
    const ctx = this.pollWakeContext()
    const wake = selectPollWake(ctx, subscriptions)
    const fsWord = validWakeWord((this.options.fs as NonblockingFileSystem).signal)
    const scanCallbacks = {
      checkFatal: () => this.checkFatal(),
      readiness: (sub: Subscription, waitMs: number) => this.readiness(sub, waitMs),
      pollFilesystemWait: (sub: Subscription) => this.pollFilesystemWait(sub),
    }
    try {
      const fullyNotified = registerPollWakes(ctx, subscriptions, wake, unregister, armWatchKicks)
      for (;;) {
        for (let i = 0; i < armWatchKicks.length; i++) armWatchKicks[i]!()
        // Observe sequence before state; publication racing scan makes Atomics.wait return immediately.
        const word = wake ?? this.signalView.physicalInterrupt
        const sequence = controlLoad(word, 0)
        const fsSequence = fsWord ? controlLoad(fsWord, 0) : 0
        this.checkFatal()
        this.options.parkIfStopped?.()
        this.checkFatal()
        if (this.pending()) throw new RestartError(restartClass)
        const { ready, waitOnFs, sawFile, allFs } = scanPollSubscriptions(
          subscriptions,
          timeout,
          fsWord !== undefined,
          scanCallbacks,
        )
        if (ready.length) {
          this.checkFatal()
          // Waiting/host services can grow memory; never retain a DataView across them.
          writePollEvents(this.view(out, ready.length * 16), ready)
          return ready.length
        }
        this.checkFatal()
        if (this.pending()) throw new RestartError(restartClass)
        const remaining = deadline - this.now()
        if (remaining <= 0) return 0
        if (allFs && sawFile && fsWord && controlLoad(fsWord, 0) !== fsSequence) continue
        // Independent signals, early child startup, filesystem and legacy streams need a bounded
        // rescan. A fully notified wait set can park until its actual deadline.
        const useFsWake = allFs && waitOnFs && fsWord !== undefined
        const waitWord = useFsWake ? fsWord : word
        const expected = useFsWake ? fsSequence : sequence
        const milliseconds = fullyNotified && !useFsWake ? remaining : Math.min(remaining, 10)
        if (this.options.wait) this.options.wait(milliseconds, waitWord, expected)
        else controlWait(waitWord, 0, expected, milliseconds)
      }
    } finally {
      this.pollWatch = prevWatch
      for (let index = unregister.length - 1; index >= 0; index--) unregister[index]!()
    }
  }
}

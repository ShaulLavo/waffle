import { reopenDescriptor } from "../core/fd-reopen.js";
import {
  arrayAppend,
  atomicsAdd,
  atomicsNotify,
  ErrorConstructor,
  isInstance,
  isSharedArrayBuffer,
  DataViewConstructor,
  Uint8ArrayConstructor,
  dataViewGetBigUint64,
  dataViewGetUint32,
  dataViewSetBigUint64,
  dataViewSetInt32,
  dataViewSetUint32,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteLength,
  typedArrayByteOffset,
  typedArrayLength,
  typedArraySet,
  typedArraySubarray,
  reflectApply,
  SetConstructor,
  setHas,
  setAdd,
} from "./intrinsics.ts";
import { ExecutionUnwind } from "../core/unwind.js";
import { ProcessReplaced, readExecCompletion, waitForExecAccess } from "./exec.js";
import { type ControlCells, controlLoad, controlWait } from "./control.js";
import {
  MAX_DESCRIPTOR,
  describeResource,
  type Descriptor,
  type DescriptorTable,
  type Readiness,
  type Stream,
} from "../core/descriptors.js";
import { parseSpawnRequestJson } from "./owner/spawn-action-parse.js";
import { FilesystemError, type FileSystem } from "../core/filesystem.js";
import { PipeController, type PipeEndpoint } from "./pipes.js";
import { decodeTtyEndpointReply, TtyEndpoint } from "./tty/endpoint.js";
import {
  isTtyIntArgIoctl,
  TTY_OPEN_FLAGS_MASK,
  TtyIoctl,
  ttyIoctlInputLength,
  ttyIoctlOutputLength,
  TtyOpenFlag,
} from "./tty/table.js";
import { readOutcome, waitStatus } from "./outcome.js";
import { WasiExit } from "../core/wasi.js";
import { spawnError, startFailureErrno } from "./start-failure.js";
import { describeStartError, diagnosticBytes } from "./start-diagnostic.ts";
import {
  applySignalDisposition,
  blockedPendingSignals,
  changeSignalMask,
  checkedSignalNumber,
  defaultSignalTerminates,
  isJobControlSignal,
  isLocalSignalScopeFor,
  JOB_CONTROL_SIGNALS_MASK,
  requestSignal,
  setSignalDisposition,
  signalDisposition,
  signalMask,
  SignalMaskHow,
  signalPending,
  stopsByDefault,
  takeSignal,
  type SignalTransport,
  type SignalView,
} from "./signals.js";
import {
  ExitCompletionError,
  ProcessErrno,
  ProcessError,
  Signal,
  checkedKillSignal,
  checkedWaitFlags,
  snapshotLogicalProcessIdentity,
  type LogicalProcessIdentity,
  type ProcessExit,
  type ProcessWaitResult,
  type SpawnRequest,
  type ExecRequest,
} from "./types.js";

/** One outstanding owner spawn. */
export interface OwnerSpawnTicket {
  /** The child pid once the owner answered; throws its refusal, or EIO once the owner faulted. */
  poll(): number | undefined;
  /** Withdraw a request the owner has not claimed; returns true when cancellation won. */
  cancel(): boolean;
}

/** Synchronous control plane. Implementations reserve/retain before returning from spawn;
 * module loading and guest startup happen elsewhere, never on this import's stack. */
export interface ExecAccessTicket {
  /** Returns the signed WASI result once `DONE`, or `undefined` while still pending. */
  poll(): number | undefined;
  /**
   * Atomically cancels a pending query and detaches its unsettled cell.
   * If a result already raced to `DONE`, returns that result instead.
   */
  cancel(): number | undefined;
}

export interface ProcessService {
  /** Directory services notify signals and cleanup-confirmed child/job readiness here. */
  readonly wake?: Int32Array;
  cwd(pid: number): string;
  spawn(parentPid: number, request: SpawnRequest): number;
  /**
   * A spawn served by the process owner: publish the request and return its ticket. The
   * caller waits on its process wake, so a fatal signal stops the wait at once.
   */
  requestSpawn?(parentPid: number, request: SpawnRequest): OwnerSpawnTicket;
  exec?(pid: number, request: ExecRequest): SharedArrayBuffer;
  /** Consume one safely exited child (or, with flags, a pending stop/continue event); null if pending. */
  wait(parentPid: number, pid: number): ProcessExit | null;
  wait(parentPid: number, pid: number, flags: number): ProcessWaitResult | null;
  /** Observe child readiness without consuming its status or capacity. */
  childExited(parentPid: number, pid: number): boolean;
  childStopped?(parentPid: number, pid: number): boolean;
  childContinued?(parentPid: number, pid: number): boolean;
  /** Owner-serialized signal disposition and mask mutations for job-control signals. */
  signalDisposition?(pid: number, signal: number, mode: number): void;
  signalMask?(pid: number, how: number, set?: bigint): bigint;
  startStatus(parentPid: number, pid: number): number;
  spawnDiagnostic?(parentPid: number, pid: number): string | null;
  registerChildStartWake?(parentPid: number, pid: number, wake: Int32Array): () => void;
  waitJob(callerPid: number, job: number): ProcessExit | null;
  jobEmpty(callerPid: number, job: number): boolean;
  jobCleanupReady(callerPid: number, job: number): boolean;
  registerJobWake?(callerPid: number, job: number, wake: Int32Array): () => void;
  registerJobCleanupWake?(callerPid: number, job: number, wake: Int32Array): () => void;
  kill(pid: number, signal: number): void;
  killJob(job: number, signal: number): void;
  jobOf(pid: number): number;
  defaultSignal(pid: number, signal: number): void;
  /** Privileged local services check guest authority; broker clients are already caller-bound. */
  canSignal?(callerPid: number, targetPid: number): boolean;
  canProbe?(callerPid: number, targetPid: number): boolean;
  canSignalJob?(callerPid: number, job: number): boolean;
  canProbeJob?(callerPid: number, job: number): boolean;
  canSignalProcess?(callerPid: number, processId: number): boolean;
  /** POSIX groups and sessions; mutations are serialized on the process owner. */
  setpgid?(callerPid: number, pid: number, pgid: number): number;
  setsid?(callerPid: number): number;
  getpgid?(callerPid: number, pid: number): number;
  getsid?(callerPid: number, pid: number): number;
  killGroup?(callerPid: number, pgid: number, signal: number): number;
  /** Owner-backed TTY open operations. */
  ttyOpenpt?(callerPid: number, flags: number): TtyEndpoint;
  ttyOpenPeer?(callerPid: number, masterEndpointId: number, flags: number): TtyEndpoint;
  /** Worker-transport synchronous executable admission query. */
  requestExecAccess?(pid: number, path: string, cwd: string): ExecAccessTicket;
  /** In-process synchronous executable admission query (non-VFS standalone registries). */
  execAccessSync?(pid: number, path: string, cwd: string): number;
  filesystemReady?(pid: number, request: number): boolean;
  registerRevocation?(pid: number, hook: () => void): () => void;
}

interface NonblockingFileSystem extends FileSystem {
  readonly signal?: Int32Array;
  readonly directDisabled?: boolean;
  tryRead?(handle: number, chunks: readonly Uint8Array[], offset?: number): number;
  tryWrite?(handle: number, chunks: readonly Uint8Array[], offset?: number): number;
  tryAppend?(
    handle: number,
    chunks: readonly Uint8Array[],
  ): { written: number; offset: number } | number;
  ioReadiness?(handle: number, writing: boolean): Readiness;
  ioPending?(handle: number, writing: boolean): boolean;
  readiness?(request: number): { ready: boolean } | undefined;
}
interface NonblockingStream extends Stream {
  readonly notification?: Int32Array;
  tryRead?(chunks: readonly Uint8Array[]): number;
  tryWrite?(chunks: readonly Uint8Array[]): number;
  registerWake?(wake: Int32Array): (() => void) | void;
}
type FileResource = Extract<Descriptor["resource"], { kind: "file" }>;

export interface ProcessChildMode {
  readonly childPid: number;
  readonly parentLogicalPid: number;
  readonly exec: (request: ExecRequest) => number;
}

export interface ProcessABIOptions {
  processIdentity: LogicalProcessIdentity;
  memory: WebAssembly.Memory | (() => WebAssembly.Memory);
  descriptors: DescriptorTable;
  fs: FileSystem;
  pid: number;
  service: ProcessService;
  signals: SignalTransport;
  /** Optional mutable per-image signal view; defaults to wrapping `signals`. */
  signalView?: SignalView;
  pipeCapacity?: number;
  /** Workers inject broker-owned endpoints; the default is an in-process controller. */
  createPipe?(): readonly [Stream, Stream];
  /** Optional direct TTY open overrides (e.g. for in-process unit tests). */
  ttyOpenpt?(flags: number): TtyEndpoint;
  ttyOpenPeer?(master: TtyEndpoint, flags: number): TtyEndpoint;
  /** One shared readiness sequence. Publishers increment and notify after publishing state. */
  wake?: Int32Array;
  /** Synchronous wait hook, primarily for embedders and deterministic tests. poll and blocking wait_job call it. */
  wait?(milliseconds: number, word: ControlCells, expected: number): void;
  /** Fatal-only wait hook (never parks on job stop); used while waiting for committed exec replacement. */
  waitFatal?(milliseconds: number, word: ControlCells, expected: number): void;
  now?(): number;
  /** Poll kind 7: a memory group FUTEX watch by id. Undefined for an unknown watch. */
  futexReady?(id: number): boolean | undefined;
  /** Park while this logical process is job-stopped; never called while holding owner lanes. */
  parkIfStopped?(): void;
  /** A typed-thread member's row. Signal masks are per process and images that use them are
   * single-threaded, so `signal_mask` answers ENOSYS here rather than give one member a mask
   * of its own. */
  threadMember?: boolean;
}

/** Explicit default-action unwind; an unrelated WASM trap must never be treated as a signal. */
export class ProcessSignalExit extends ExecutionUnwind {
  readonly status: number;
  constructor(readonly signal: number) {
    super(`default action for signal ${signal}`);
    this.name = "ProcessSignalExit";
    this.status = 128 + signal;
  }
}

const READ = 1n << 1n,
  FDSTAT_SET_FLAGS = 1n << 3n,
  WRITE = 1n << 6n,
  FILESTAT_GET = 1n << 21n,
  POLL = 1n << 27n;
const PTY_RIGHTS = READ | WRITE | FILESTAT_GET | POLL | FDSTAT_SET_FLAGS;
/** runtime_proc descriptor flag bits: close-on-exec (pipe2, fd_dup) and exact target (fd_dup). */
const DESCRIPTOR_CLOEXEC = 1,
  DUP_EXACT = 2;
const FAULT = 21,
  ISDIR = 31,
  NOSYS = 52,
  NOTCAPABLE = 76;
// A leading BOM is a filename character, not a byte-order marker to strip.
const pathDecode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const clock = performance.now.bind(performance);
type Subscription = { kind: number; id: number; userdata: bigint };

export type PollSubscription = Readonly<Pick<Subscription, "kind" | "id">>;

export interface PollWakeRegistration {
  readonly wake: Int32Array | undefined;
  readonly covered: boolean;
  dispose(): void;
}

interface CleanupResult {
  readonly failed: boolean;
  readonly error: unknown;
}

function invokeCleanup(cleanup: () => void): CleanupResult {
  try {
    cleanup();
    return { failed: false, error: undefined };
  } catch (error) {
    return { failed: true, error };
  }
}

function releasePollWakes(unregister: (() => void)[]): CleanupResult {
  let failed = false;
  let firstError: unknown;
  for (let index = unregister.length - 1; index >= 0; index--) {
    const result = invokeCleanup(unregister[index]!);
    if (!result.failed || failed) continue;
    failed = true;
    firstError = result.error;
  }
  unregister.length = 0;
  return { failed, error: firstError };
}

function sameWord(first: Int32Array | undefined, second: Int32Array): boolean {
  return (
    first !== undefined &&
    typedArrayBuffer(first) === typedArrayBuffer(second) &&
    typedArrayByteOffset(first) === typedArrayByteOffset(second) &&
    typedArrayLength(first) === 1
  );
}

function validWakeWord(word: Int32Array | undefined): Int32Array | undefined {
  return word && isSharedArrayBuffer(typedArrayBuffer(word)) && typedArrayLength(word) === 1
    ? word
    : undefined;
}

/** Guest adapter for the runtime_proc WASM namespace. Only poll, blocking wait_job, and
 * bounded regular-file RPCs on direct-disabled backends wait. FileSystem supplies immediate
 * nonblocking I/O whenever direct shared-memory access is enabled; streams with potentially
 * blocking read/write must expose tryRead/tryWrite. */
export class ProcessABI {
  readonly imports: Readonly<Record<string, (...args: number[]) => number>>;
  readonly signalView: SignalView;
  private readonly now: () => number;
  private readonly processIdentity: LogicalProcessIdentity;
  private pollWatch: PollWatch | undefined;
  private childMode: ProcessChildMode | undefined;
  private landingPending = false;
  constructor(private readonly options: ProcessABIOptions) {
    if (
      options.wake &&
      (!isSharedArrayBuffer(typedArrayBuffer(options.wake)) || typedArrayLength(options.wake) !== 1)
    ) {
      throw new TypeError("poll wake must be one shared int32");
    }
    this.now = options.now ?? clock;
    this.signalView = options.signalView ?? {
      get physicalOutcome() {
        return options.signals.outcome;
      },
      get physicalInterrupt() {
        return options.signals.interrupt;
      },
      signals: options.signals,
      spawnDiagnostic: "",
    };
    const processIdentity = snapshotLogicalProcessIdentity(options.processIdentity);
    this.processIdentity = processIdentity;
    this.imports = objectFreeze({
      getpid: () => {
        this.assertNotLanding();
        return this.childMode ? this.childMode.childPid : options.pid;
      },
      process_id: () => {
        this.assertNotLanding();
        return this.childMode ? this.childMode.childPid : processIdentity.pid;
      },
      parent_process_id: () => {
        this.assertNotLanding();
        return this.childMode ? this.childMode.parentLogicalPid : processIdentity.parentPid;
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
      tty_ioctl: (fd, request, argPtr) => this.result(() => this.ttyIoctl(fd!, request!, argPtr!)),
      dup: (fd) => {
        this.assertNotLanding();
        return options.descriptors.dup(fd! >>> 0);
      },
      fd_dup: (fd, target, flags) => this.result(() => this.fdDup(fd!, target!, flags!)),
      fd_cloexec: (fd, mode) => this.result(() => this.fdCloexec(fd!, mode!)),
      fd_kind: (fd) => {
        this.assertNotLanding();
        return options.descriptors.kind(fd! >>> 0);
      },
      fd_reopen: (
        fd: number,
        oflags: number,
        fdflags: number,
        base: bigint | number,
        out: number,
      ) => {
        const result = this.result(() => this.reopen(fd, oflags, fdflags, BigInt(base), out));
        return result < 0 ? -result : 0;
      },
      read: (fd, ptr, length) => this.result(() => this.io(false, fd!, ptr!, length!)),
      write: (fd, ptr, length) => this.result(() => this.io(true, fd!, ptr!, length!)),
      wait: (pid, ptr) =>
        this.result(() => (this.childMode ? -ProcessErrno.CHILD : this.waitPid(pid!, 0, ptr!))),
      wait_pid: (pid, flags, ptr) =>
        this.result(() =>
          this.childMode ? -ProcessErrno.CHILD : this.waitPid(pid!, flags!, ptr!),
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
          if (this.childMode) return -ProcessErrno.PERM;
          if (!options.service.killGroup) return -NOSYS;
          const res = options.service.killGroup(options.pid, pgid!, checkedKillSignal(signal!));
          this.afterJobControlAction();
          return res;
        }),
      probe_process: (pid) =>
        this.result(() => {
          if (this.childMode) return -ProcessErrno.CHILD;
          if (!options.service.canSignalProcess) return -NOSYS;
          return options.service.canSignalProcess(options.pid, pid!) ? 0 : -ProcessErrno.PERM;
        }),
      start_status: (pid) =>
        this.result(() =>
          this.childMode ? -ProcessErrno.CHILD : options.service.startStatus(options.pid, pid!),
        ),
      poll: (ptr, count, timeout, out) =>
        this.result(() => this.poll(ptr!, count!, timeout!, out!)),
      interrupted: () => {
        this.assertNotLanding();
        return this.interrupted();
      },
      signal: (signal, mode) => {
        this.assertNotLanding();
        return this.signal(signal!, mode!);
      },
      default_signal: (signal) => this.result(() => this.defaultSignal(signal!)),
      signal_mask: (how, setPtr, oldPtr) =>
        this.result(() =>
          options.threadMember ? -NOSYS : this.signalMask(how!, setPtr!, oldPtr!),
        ),
      signal_pending: (ptr) =>
        this.result(() => {
          dataViewSetBigUint64(
            this.view(ptr!, 8),
            0,
            blockedPendingSignals(this.signalView.signals.signalState),
            true,
          );
          return 0;
        }),
    });
  }
  /** Enter Phase 1 fork child mode on this ABI instance. */
  enterChildMode(mode: ProcessChildMode): void {
    this.childMode = mode;
    this.landingPending = false;
  }
  /** Latch pending fork landing: only fork_restore and bounded __waffle_fatal checkpoints may run until `exitChildMode()`. */
  markLandingPending(): void {
    this.landingPending = true;
  }
  /** Exit Phase 1 fork child mode and clear any pending landing latch. */
  exitChildMode(): void {
    this.childMode = undefined;
    this.landingPending = false;
  }
  get inChildMode(): boolean {
    return this.childMode !== undefined;
  }
  get isLandingPending(): boolean {
    return this.landingPending;
  }
  private assertNotLanding(): void {
    if (this.landingPending) {
      throw new ErrorConstructor(
        "pending fork landing: only fork_restore and bounded __waffle_fatal checkpoints are permitted",
      );
    }
  }
  private killImport(pid: number, signal: number): number {
    if (this.childMode) {
      if (pid !== this.childMode.childPid) return -ProcessErrno.PERM;
      const sig = checkedKillSignal(signal);
      if (sig === 0) return 0;
      return this.signal(sig, 3);
    }
    const sig = checkedKillSignal(signal);
    const allowed =
      sig === 0 && this.options.service.canProbe
        ? this.options.service.canProbe(this.options.pid, pid)
        : this.options.service.canSignal?.(this.options.pid, pid);
    if (allowed === false) return -ProcessErrno.PERM;
    if (sig === 0 && allowed === true) return 0;
    this.options.service.kill(pid, sig);
    this.afterJobControlAction();
    return 0;
  }
  private killJobImport(job: number, signal: number): number {
    if (this.childMode) return -ProcessErrno.PERM;
    const sig = checkedKillSignal(signal);
    const allowed =
      sig === 0 && this.options.service.canProbeJob
        ? this.options.service.canProbeJob(this.options.pid, job)
        : this.options.service.canSignalJob?.(this.options.pid, job);
    if (allowed === false) return -ProcessErrno.PERM;
    if (sig === 0 && allowed === true) return 0;
    this.options.service.killJob(job, sig);
    this.afterJobControlAction();
    return 0;
  }
  private getpgidImport(pid: number): number {
    if (this.childMode) {
      if (pid !== 0 && pid !== this.childMode.childPid) return -ProcessErrno.PERM;
      return this.options.service.getpgid?.(this.options.pid, 0) ?? -NOSYS;
    }
    return this.options.service.getpgid?.(this.options.pid, pid) ?? -NOSYS;
  }
  private getsidImport(pid: number): number {
    if (this.childMode) {
      if (pid !== 0 && pid !== this.childMode.childPid) return -ProcessErrno.PERM;
      return this.options.service.getsid?.(this.options.pid, 0) ?? -NOSYS;
    }
    return this.options.service.getsid?.(this.options.pid, pid) ?? -NOSYS;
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
      return -ProcessErrno.INVAL;
    if (this.childMode && pid !== 0) return -ProcessErrno.CHILD;
    this.options.service.cwd(this.options.pid);
    const output = this.span(ptr, capacity);
    const text =
      pid === 0
        ? this.signalView.spawnDiagnostic
        : this.options.service.spawnDiagnostic?.(this.options.pid, pid);
    if (text === undefined) return -NOSYS;
    if (text === null) return -ProcessErrno.AGAIN;
    const bytes = diagnosticBytes(text),
      length = typedArrayLength(bytes);
    this.options.service.cwd(this.options.pid);
    if (pid !== 0) this.options.service.spawnDiagnostic?.(this.options.pid, pid);
    if (length <= capacity >>> 0) typedArraySet(output, bytes);
    return length;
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
      return -ProcessErrno.INVAL;
    const cwd = this.options.service.cwd(this.options.pid);
    const bytes = new TextEncoder().encode(cwd);
    const output = this.span(ptr, capacity);
    this.options.service.cwd(this.options.pid);
    if (bytes.length <= capacity >>> 0) output.set(bytes);
    return bytes.length;
  }
  private reopen(fd: number, oflags: number, fdflags: number, base: bigint, out: number): number {
    const view = this.view(out, 4);
    const result = reopenDescriptor(
      this.options.descriptors,
      this.options.fs,
      fd >>> 0,
      oflags,
      fdflags,
      base,
    );
    if (result < 0) return result;
    view.setUint32(0, result, true);
    return 0;
  }
  private result(operation: () => number): number {
    this.assertNotLanding();
    try {
      return operation();
    } catch (caught) {
      // When both exit completion callbacks fail, the guest sees the notice's errno.
      const error = caught instanceof ExitCompletionError ? caught.notice : caught;
      if (error instanceof ProcessError || error instanceof FilesystemError) return -error.errno;
      if (error instanceof RangeError) return -48; // ENOMEM, including host buffer allocation.
      throw caught;
    }
  }
  private memory(): WebAssembly.Memory {
    return typeof this.options.memory === "function" ? this.options.memory() : this.options.memory;
  }
  private span(ptr: number, length: number): Uint8Array {
    ptr >>>= 0;
    length >>>= 0;
    const memory = this.memory();
    if (length > memory.buffer.byteLength - ptr)
      throw new ProcessError(FAULT, "guest memory out of bounds");
    return new Uint8ArrayConstructor(memory.buffer, ptr, length);
  }
  private view(ptr: number, length: number): DataView {
    const bytes = this.span(ptr, length);
    return new DataViewConstructor(
      typedArrayBuffer(bytes),
      typedArrayByteOffset(bytes),
      typedArrayByteLength(bytes),
    );
  }
  private decodeAccessString(ptr: number, length: number, allowEmpty: boolean): string {
    const bytes = new Uint8ArrayConstructor(this.span(ptr, length));
    let text: string;
    try {
      text = pathDecode.decode(bytes);
    } catch {
      throw new ProcessError(ProcessErrno.INVAL, "invalid path encoding");
    }
    if ((!allowEmpty && !text) || text.includes("\0")) {
      throw new ProcessError(ProcessErrno.INVAL, "invalid path");
    }
    return text;
  }
  private execAccess(ptr: number, length: number, cwdPtr: number, cwdLength: number): number {
    const path = this.decodeAccessString(ptr, length, false);
    const cwd = this.decodeAccessString(cwdPtr, cwdLength, true);
    if (cwd !== "" && !cwd.startsWith("/")) return -ProcessErrno.INVAL;
    const service = this.options.service;
    if (service.execAccessSync) {
      return service.execAccessSync(this.options.pid, path, cwd);
    }
    if (!service.requestExecAccess) return -ProcessErrno.NOTSUP;
    const wake = this.options.wake;
    if (!wake) return -ProcessErrno.NOTSUP;
    return waitForExecAccess(wake, {
      submit: () => service.requestExecAccess!(this.options.pid, path, cwd),
      ...(service.registerRevocation
        ? { registerRevocation: (hook) => service.registerRevocation!(this.options.pid, hook) }
        : {}),
      checkFatal: () => this.checkFatal(),
      afterJobControlAction: () => this.afterJobControlAction(),
      pending: () => Boolean(this.pending()),
      wait: this.options.wait,
    });
  }
  private spawnRequest(ptr: number, length: number, replacing = false): SpawnRequest {
    // Guest memory may be resizable; TextDecoder's WebIDL input requires a fixed buffer.
    const bytes = new Uint8ArrayConstructor(this.span(ptr, length));
    return parseSpawnRequestJson(bytes, this.options.descriptors, replacing);
  }
  private exec(ptr: number, length: number): number {
    this.signalView.spawnDiagnostic = "";
    try {
      if (
        !Number.isInteger(ptr) ||
        !Number.isInteger(length) ||
        ptr < -0x80000000 ||
        ptr > 0xffffffff ||
        length < -0x80000000 ||
        length > 0xffffffff
      )
        throw new ProcessError(ProcessErrno.INVAL, "exec arguments must be i32 values");
      const parsed = this.spawnRequest(ptr, length, true);
      const request: ExecRequest = {
        executable: parsed.executable,
        argv: parsed.argv,
        env: parsed.env,
        cwd: parsed.cwd,
        fds: parsed.fds,
        ...(parsed.exactDescriptors === undefined
          ? {}
          : { exactDescriptors: parsed.exactDescriptors }),
      };
      if (this.childMode) return this.childMode.exec(request);
      if (!this.options.service.exec)
        throw new ProcessError(NOSYS, "process service has no exec capability");
      const wake = this.options.wake;
      if (!wake || !this.options.service.registerRevocation)
        throw new ProcessError(
          ProcessErrno.NOTSUP,
          "exec requires a process wake and revocation registration",
        );
      const unregister = this.options.service.registerRevocation(this.options.pid, () => {
        atomicsAdd(wake, 0, 1);
        atomicsNotify(wake, 0);
      });
      try {
        const completion = this.options.service.exec(this.options.pid, request);
        return this.waitExec(completion, wake);
      } finally {
        unregister();
      }
    } catch (error) {
      if (error instanceof ExecutionUnwind) throw error;
      this.checkFatal();
      this.signalView.spawnDiagnostic = describeStartError(error);
      throw spawnError(error);
    }
  }
  private spawn(ptr: number, length: number): number {
    this.signalView.spawnDiagnostic = "";
    try {
      const request = this.spawnRequest(ptr, length);
      if (!this.options.service.requestSpawn)
        return this.options.service.spawn(this.options.pid, request);
      return this.ownerSpawn(request);
    } catch (error) {
      // spawnError rethrows an unwind; it reads hostile throws without trapping.
      const normalized = spawnError(error);
      this.signalView.spawnDiagnostic = describeStartError(error);
      throw normalized;
    }
  }
  /** The guest has nothing to unwind: a fatal signal withdraws or abandons the request. */
  private ownerSpawn(request: SpawnRequest): number {
    const service = this.options.service;
    const wake = this.options.wake;
    if (!wake) throw new ProcessError(ProcessErrno.NOTSUP, "owner spawn requires a process wake");
    const unregister = service.registerRevocation?.(this.options.pid, () => {
      atomicsAdd(wake, 0, 1);
      atomicsNotify(wake, 0);
    });
    try {
      const ticket = service.requestSpawn!(this.options.pid, request);
      try {
        return this.waitSpawn(ticket, wake);
      } catch (error) {
        if (error instanceof ExecutionUnwind) ticket.cancel();
        throw error;
      }
    } finally {
      unregister?.();
    }
  }
  private waitSpawn(ticket: OwnerSpawnTicket, wake: Int32Array): number {
    for (;;) {
      const sequence = controlLoad(wake, 0);
      this.checkFatal();
      const result = ticket.poll();
      if (result !== undefined) return result;
      if (this.options.wait) this.options.wait(Infinity, wake, sequence);
      else controlWait(wake, 0, sequence);
    }
  }
  private waitExec(completion: SharedArrayBuffer, wake: Int32Array): number {
    for (;;) {
      const sequence = controlLoad(wake, 0);
      this.checkFatal();
      const result = readExecCompletion(completion);
      if (result) {
        this.signalView.spawnDiagnostic = result.diagnostic;
        if (result.result === 0) throw new ProcessReplaced("process image replaced");
        this.afterJobControlAction();
        return result.result;
      }
      const execWait = this.options.waitFatal ?? this.options.wait;
      if (execWait) execWait(Infinity, wake, sequence);
      else controlWait(wake, 0, sequence);
      this.checkFatal();
    }
  }
  private pipe(ptr: number, flags: number): number {
    if ((flags & ~DESCRIPTOR_CLOEXEC) !== 0) return -ProcessErrno.INVAL;
    // Validate before retaining endpoints or mutating the descriptor namespace.
    this.span(ptr, 8);
    const endpoints = this.options.createPipe?.() ?? this.localPipeEndpoints();
    const cloexec = (flags & DESCRIPTOR_CLOEXEC) !== 0;
    let read: number | undefined, write: number | undefined;
    try {
      read = this.options.descriptors.add(describeResource(endpoints[0]), {
        rightsBase: READ | FILESTAT_GET | POLL | FDSTAT_SET_FLAGS,
        rightsInheriting: 0n,
        cloexec,
      });
      write = this.options.descriptors.add(describeResource(endpoints[1]), {
        rightsBase: WRITE | FILESTAT_GET | POLL | FDSTAT_SET_FLAGS,
        rightsInheriting: 0n,
        cloexec,
      });
      const output = this.view(ptr, 8);
      dataViewSetUint32(output, 0, read, true);
      dataViewSetUint32(output, 4, write, true);
      return 0;
    } catch (error) {
      if (read !== undefined) this.options.descriptors.close(read);
      else endpoints[0].close?.();
      if (write !== undefined) this.options.descriptors.close(write);
      else endpoints[1].close?.();
      throw error;
    }
  }
  /** dup3 (EXACT) or F_DUPFD (lowest free at or above `target`), optionally close-on-exec. */
  private fdDup(fd: number, target: number, flags: number): number {
    if ((flags & ~(DESCRIPTOR_CLOEXEC | DUP_EXACT)) !== 0) return -ProcessErrno.INVAL;
    fd >>>= 0;
    target >>>= 0;
    const cloexec = (flags & DESCRIPTOR_CLOEXEC) !== 0;
    const descriptors = this.options.descriptors;
    if (!descriptors.get(fd)) return -ProcessErrno.BADF;
    if (!(flags & DUP_EXACT)) {
      if (target > MAX_DESCRIPTOR) return -ProcessErrno.INVAL;
      return descriptors.dupFrom(fd, target, cloexec);
    }
    if (target > MAX_DESCRIPTOR) return -ProcessErrno.BADF;
    if (target === fd) return -ProcessErrno.INVAL;
    return descriptors.dupTo(fd, target, cloexec);
  }
  /** Mode 0 clears, 1 sets, 2 queries (returns 0 or 1). */
  private fdCloexec(fd: number, mode: number): number {
    const descriptors = this.options.descriptors;
    const cloexec = descriptors.closeOnExec(fd >>> 0);
    if (cloexec === undefined) return -ProcessErrno.BADF;
    if (mode === 2) return cloexec ? 1 : 0;
    if (mode !== 0 && mode !== 1) return -ProcessErrno.INVAL;
    const err = descriptors.setCloexec(fd >>> 0, mode === 1);
    return err === 0 ? 0 : -err;
  }
  private installTtyDescriptor(endpoint: TtyEndpoint, flags: number): number {
    let rightsBase = PTY_RIGHTS;
    const rdonly = (flags & TtyOpenFlag.RDONLY) !== 0;
    const wronly = (flags & TtyOpenFlag.WRONLY) !== 0;
    if (rdonly && !wronly) rightsBase &= ~WRITE;
    else if (wronly && !rdonly) rightsBase &= ~READ;
    try {
      return this.options.descriptors.add(describeResource(endpoint), {
        rightsBase,
        rightsInheriting: 0n,
        cloexec: (flags & TtyOpenFlag.CLOEXEC) !== 0,
      });
    } catch (error) {
      endpoint.close();
      throw error;
    }
  }
  private ttyOpenpt(flags: number, outPtr: number): number {
    if ((flags & ~TTY_OPEN_FLAGS_MASK) !== 0) return -ProcessErrno.INVAL;
    this.span(outPtr, 4);
    const endpoint =
      this.options.ttyOpenpt?.(flags) ?? this.options.service.ttyOpenpt?.(this.options.pid, flags);
    if (!endpoint) return -NOSYS;
    let fd: number | undefined;
    try {
      fd = this.installTtyDescriptor(endpoint, flags);
      dataViewSetUint32(this.view(outPtr, 4), 0, fd, true);
      return 0;
    } catch (error) {
      if (fd !== undefined) this.options.descriptors.close(fd);
      throw error;
    }
  }
  private ttyOpenPeer(masterFd: number, flags: number, outPtr: number): number {
    if ((flags & ~TTY_OPEN_FLAGS_MASK) !== 0) return -ProcessErrno.INVAL;
    this.span(outPtr, 4);
    const master = this.ttyEndpoint(masterFd);
    // Defer controlling-terminal acquisition until descriptor installation succeeds.
    const openFlags = flags | TtyOpenFlag.NOCTTY;
    const peer =
      this.options.ttyOpenPeer?.(master, openFlags) ??
      this.options.service.ttyOpenPeer?.(this.options.pid, master.endpointId, openFlags);
    if (!peer) return -NOSYS;
    let fd: number | undefined;
    try {
      fd = this.installTtyDescriptor(peer, flags);
      dataViewSetUint32(this.view(outPtr, 4), 0, fd, true);
      if ((flags & TtyOpenFlag.NOCTTY) === 0) peer.ioctl(TtyIoctl.TIOCSCTTY, 0);
      return 0;
    } catch (error) {
      if (fd !== undefined) this.options.descriptors.close(fd);
      throw error;
    }
  }
  private ttyEndpoint(fd: number): TtyEndpoint {
    const entry = this.options.descriptors.get(fd >>> 0);
    if (!entry) throw new ProcessError(ProcessErrno.BADF, `missing descriptor ${fd}`);
    if (!isInstance(entry.resource, TtyEndpoint))
      throw new ProcessError(ProcessErrno.NOTTY, `descriptor ${fd} is not a tty`);
    return entry.resource;
  }
  private ttyIoctl(fd: number, request: number, argPtr: number): number {
    const endpoint = this.ttyEndpoint(fd);
    const req = request >>> 0;
    const outLen = ttyIoctlOutputLength(req);
    if (outLen !== 0) {
      this.span(argPtr, outLen);
      const reply = endpoint.ioctl(req, 0);
      if (reply.result < 0) return reply.result;
      if (typedArrayByteLength(reply.payload) < outLen) return -29;
      typedArraySet(this.span(argPtr, outLen), typedArraySubarray(reply.payload, 0, outLen));
      return 0;
    }
    const inLen = ttyIoctlInputLength(req);
    if (inLen !== 0) {
      const payload = new Uint8ArrayConstructor(this.span(argPtr, inLen));
      return endpoint.ioctl(req, 0, payload).result;
    }
    if (req === TtyIoctl.TIOCSPGRP || req === TtyIoctl.TIOCSPTLCK) {
      const value = dataViewGetUint32(this.view(argPtr, 4), 0, true) | 0;
      return endpoint.ioctl(req, value).result;
    }
    if (req === TtyIoctl.TIOCGPTPEER) {
      const flags = argPtr | 0;
      if ((flags & ~TTY_OPEN_FLAGS_MASK) !== 0) return -ProcessErrno.INVAL;
      const cell = endpoint.allocatePeerFdflags(flags);
      // Defer controlling-terminal acquisition until descriptor installation succeeds.
      const reply = endpoint.ioctl(req, flags | TtyOpenFlag.NOCTTY);
      if (reply.result < 0) return reply.result;
      const info = decodeTtyEndpointReply(reply.payload);
      let peer: TtyEndpoint;
      try {
        peer = endpoint.wrapPeer(info, flags, cell);
      } catch (error) {
        endpoint.closePeer(info.endpointId);
        throw error;
      }
      const fd = this.installTtyDescriptor(peer, flags);
      if ((flags & TtyOpenFlag.NOCTTY) === 0) peer.ioctl(TtyIoctl.TIOCSCTTY, 0);
      return fd;
    }
    if (isTtyIntArgIoctl(req)) return endpoint.ioctl(req, argPtr | 0).result;
    return -ProcessErrno.NOTTY;
  }
  private localPipeEndpoints(): readonly [PipeEndpoint, PipeEndpoint] {
    const controller = new PipeController({
      capacity: this.options.pipeCapacity,
      wake: this.options.wake,
    });
    const read = controller.retain(this.options.pid, "read");
    let write: PipeEndpoint;
    try {
      write = controller.retain(this.options.pid, "write");
    } catch (error) {
      read.close();
      throw error;
    }
    const unregister = this.options.service.registerRevocation?.(this.options.pid, () =>
      controller.revoke(this.options.pid),
    );
    if (unregister) {
      let remaining = 2;
      const endpoints = [read, write];
      for (let index = 0; index < endpoints.length; index++) {
        const endpoint = endpoints[index]!;
        const close = endpoint.close;
        let closed = false;
        endpoint.close = () => {
          if (closed) return;
          closed = true;
          try {
            reflectApply(close, endpoint, []);
          } finally {
            if (--remaining === 0) unregister();
          }
        };
      }
    }
    return [read, write];
  }
  private descriptor(fd: number, rights: bigint): Descriptor {
    const entry = this.options.descriptors.get(fd >>> 0);
    if (!entry) throw new ProcessError(ProcessErrno.BADF, `missing descriptor ${fd}`);
    if ((entry.rightsBase & rights) !== rights)
      throw new ProcessError(NOTCAPABLE, "descriptor rights denied");
    return entry;
  }
  private io(write: boolean, fd: number, ptr: number, length: number): number {
    const entry = this.descriptor(fd, write ? WRITE : READ),
      resource = entry.resource;
    if (resource.kind === "directory") return -ISDIR;
    const bytes = this.span(ptr, length);
    if (typedArrayLength(bytes) === 0) return 0;
    if (resource.kind === "file") return this.fileIO(write, resource, bytes);
    const stream: NonblockingStream = resource;
    if (write && stream.tryWrite) return stream.tryWrite([bytes]);
    if (!write && stream.tryRead) return stream.tryRead([bytes]);
    // readiness describes availability, not whether read/write may enter a blocking callback.
    // A terminal backed only by preview1 stdin must opt into the immediate I/O contract.
    return stream.kind === "terminal" ? -ProcessErrno.AGAIN : -NOSYS;
  }
  private fileIO(write: boolean, resource: FileResource, bytes: Uint8Array): number {
    const fs: NonblockingFileSystem = this.options.fs;
    if (!write) {
      return fs.tryRead ? fs.tryRead(resource.handle, [bytes]) : fs.read(resource.handle, [bytes]);
    }
    const liveFlags = fs.getFileFlags?.(resource.handle);
    const isAppend = liveFlags !== undefined ? (liveFlags & 1) !== 0 : resource.append;
    if (isAppend) {
      const result = fs.tryAppend
        ? fs.tryAppend(resource.handle, [bytes])
        : fs.append(resource.handle, [bytes]);
      return typeof result === "number" ? result : result.written;
    }
    return fs.tryWrite ? fs.tryWrite(resource.handle, [bytes]) : fs.write(resource.handle, [bytes]);
  }
  private waitPid(pid: number, flags: number, ptr: number): number {
    const checked = checkedWaitFlags(flags);
    this.span(ptr, 8);
    const result =
      checked === 0
        ? this.options.service.wait(this.options.pid, pid)
        : this.options.service.wait(this.options.pid, pid, checked);
    if (!result) return -ProcessErrno.AGAIN;
    this.writeWaitResult(ptr, result);
    return 0;
  }
  private writeWaitResult(ptr: number, result: ProcessWaitResult): void {
    const output = this.view(ptr, 8);
    let kind = 4;
    let value = 0;
    if (result.kind === "exited") [kind, value] = [0, result.code];
    else if (result.kind === "signaled") [kind, value] = [1, result.code];
    else if (result.kind === "start-failed") [kind, value] = [2, startFailureErrno(result.error)];
    else if (result.kind === "stopped") [kind, value] = [3, result.code];
    dataViewSetUint32(output, 0, kind, true);
    dataViewSetInt32(output, 4, value, true);
  }
  private afterJobControlAction(): void {
    this.options.parkIfStopped?.();
    this.checkFatal();
  }
  private notifyLocalWake(): void {
    const wake = this.options.wake;
    if (!wake) return;
    atomicsAdd(wake, 0, 1);
    atomicsNotify(wake, 0);
  }
  private waitJob(job: number, flags: number, ptr: number): number {
    if (flags !== 0 && flags !== 1 && flags !== 2) return -ProcessErrno.INVAL;
    if (flags === 2) return this.cleanupWait(job, ptr);
    this.span(ptr, 8); // Faults must not consume a completed job.
    const wake = this.options.wake;
    const release = wake
      ? this.options.service.registerJobWake?.(this.options.pid, job, wake)
      : undefined;
    try {
      for (;;) {
        this.checkFatal();
        const word = wake ?? this.signalView.physicalInterrupt;
        const sequence = controlLoad(word, 0);
        this.afterJobControlAction();
        const result = this.tryWaitJob(job, ptr);
        if (result) {
          this.writeWaitResult(ptr, result);
          return 0;
        }
        this.checkFatal();
        if (flags === 1) return -ProcessErrno.AGAIN;
        if (this.pending()) return -27; // EINTR; no signal consumed.
        if (this.options.wait) this.options.wait(10, word, sequence);
        else controlWait(word, 0, sequence, 10);
      }
    } finally {
      release?.();
    }
  }
  private tryWaitJob(job: number, ptr: number): ProcessExit | null {
    if (!this.options.service.jobEmpty(this.options.pid, job)) return null;
    this.checkFatal();
    // A host readiness callback may grow memory. Validate again before consuming the job.
    this.span(ptr, 8);
    this.checkFatal();
    return this.options.service.waitJob(this.options.pid, job);
  }
  private cleanupWait(job: number, ptr: number): number {
    this.span(ptr, 8);
    const wake = this.options.wake;
    if (this.options.service.jobOf(this.options.pid) === job) return -ProcessErrno.INVAL;
    if (!wake) return -58;
    const shared = sameWord(this.options.service.wake, wake);
    if (
      !shared &&
      (!this.options.service.registerJobCleanupWake || !this.options.service.registerRevocation)
    )
      return -58;
    const releaseJob = this.options.service.registerJobCleanupWake?.(this.options.pid, job, wake);
    let releaseOwner: (() => void) | undefined;
    try {
      releaseOwner = this.options.service.registerRevocation?.(this.options.pid, () => {
        atomicsAdd(wake, 0, 1);
        atomicsNotify(wake, 0);
      });
      return this.runCleanupWait(job, ptr, wake);
    } catch (error) {
      this.checkFatal();
      throw error;
    } finally {
      releaseOwner?.();
      releaseJob?.();
    }
  }
  private runCleanupWait(job: number, ptr: number, wake: Int32Array): number {
    const waitMs =
      !this.options.parkIfStopped || sameWord(this.options.service.wake, wake) ? Infinity : 10;
    for (;;) {
      const sequence = controlLoad(wake, 0);
      this.afterJobControlAction();
      if (this.collectCleanup(job, ptr)) return 0;
      if (this.options.wait) this.options.wait(waitMs, wake, sequence);
      else controlWait(wake, 0, sequence, waitMs);
      this.afterJobControlAction();
    }
  }
  private collectCleanup(job: number, ptr: number): boolean {
    if (!this.options.service.jobCleanupReady(this.options.pid, job)) return false;
    this.span(ptr, 8);
    this.checkFatal();
    const result = this.options.service.waitJob(this.options.pid, job);
    if (!result) return false;
    this.writeWaitResult(ptr, result);
    return true;
  }
  private checkFatal(): void {
    const outcome = readOutcome(this.signalView.physicalOutcome);
    if (outcome?.kind === "signaled") throw new ProcessSignalExit(outcome.code);
  }
  private pending(): boolean {
    return signalPending(this.signalView.signals);
  }
  private interrupted(): number {
    this.options.parkIfStopped?.();
    // Fatal outcomes are not handled deliveries. Stop before user code can run another handler.
    const fatal = readOutcome(this.signalView.physicalOutcome);
    if (fatal?.kind === "signaled") throw new ProcessSignalExit(fatal.code);
    const signal = takeSignal(
      this.signalView.signals.signalState,
      this.signalView.signals.interrupt,
    );
    const raced = readOutcome(this.signalView.physicalOutcome);
    if (raced?.kind === "signaled") throw new ProcessSignalExit(raced.code);
    return signal;
  }
  private signal(signal: number, mode: number): number {
    if (signal === 0 && mode === 0) return this.interrupted();
    if (signal === 0 && mode === 4) {
      this.options.parkIfStopped?.();
      const fatal = readOutcome(this.signalView.physicalOutcome);
      if (fatal?.kind === "signaled") throw new ProcessSignalExit(fatal.code);
      return 0;
    }
    try {
      checkedSignalNumber(signal);
      // Mode 5 reads the disposition, so libc reports what an earlier image left, such as an
      // ignore that exec kept.
      if (mode === 5) return signalDisposition(this.signalView.signals.signalState, signal);
      if (
        !Number.isInteger(mode) ||
        mode < 0 ||
        mode > 3 ||
        ((signal === Signal.SIGKILL || signal === Signal.SIGSTOP) && mode !== 3)
      )
        return -ProcessErrno.INVAL;
      if (!this.childMode && isJobControlSignal(signal)) return this.jobControlSignal(signal, mode);
      if (this.childMode && mode === 3 && signal === Signal.SIGSTOP) return -ProcessErrno.NOTSUP;
      if (mode === 3) {
        const localScope =
          this.signalView.onTerminalSignal === undefined &&
          isLocalSignalScopeFor(this.options.service, this.options.pid);
        const result = requestSignal(this.signalView.signals, signal, localScope);
        if (result.action === "default" && result.outcome?.kind === "signaled")
          return this.defaultSignal(result.outcome.code);
      } else if (
        setSignalDisposition(
          this.signalView.signals.signalState,
          signal,
          mode,
          this.signalView.signals.interrupt,
        )
      )
        return this.defaultSignal(signal);
      return 0;
    } catch (error) {
      if (error instanceof ProcessError || error instanceof FilesystemError) return -error.errno;
      if (error instanceof RangeError) return -48; // ENOMEM, including host buffer allocation.
      throw error;
    }
  }
  private jobControlSignal(signal: number, mode: number): number {
    if (mode === 3) {
      if (this.options.service.signalDisposition) {
        this.options.service.kill(this.options.pid, signal);
      } else {
        requestSignal(
          this.options.signals,
          signal,
          isLocalSignalScopeFor(this.options.service, this.options.pid),
        );
        this.notifyLocalWake();
      }
      this.afterJobControlAction();
      return 0;
    }
    if (this.options.service.signalDisposition) {
      this.options.service.signalDisposition(this.options.pid, signal, mode);
      this.afterJobControlAction();
      return 0;
    }
    const outcome = applySignalDisposition(
      this.options.signals.signalState,
      signal,
      mode,
      this.options.signals.interrupt,
    );
    if (outcome === "fatal") this.defaultSignal(signal);
    else if (outcome === "stop") {
      requestSignal(this.options.signals, signal, false);
      this.notifyLocalWake();
      this.afterJobControlAction();
    }
    return 0;
  }
  /** sigprocmask: a null `setPtr` (0) only reads the mask. Unblocking a pending terminating
   * signal applies its default action here; a handled one is left for the image to dequeue. */
  private signalMask(how: number, setPtr: number, oldPtr: number): number {
    this.checkFatal();
    const state = this.signalView.signals.signalState;
    // Check both buffers before the mask changes, so a fault leaves it as it was.
    const old = oldPtr === 0 ? undefined : this.view(oldPtr, 8);
    const set = setPtr === 0 ? undefined : dataViewGetBigUint64(this.view(setPtr, 8), 0, true);
    if (
      !this.childMode &&
      set !== undefined &&
      this.options.service.signalMask &&
      (how === SignalMaskHow.SETMASK || (set & JOB_CONTROL_SIGNALS_MASK) !== 0n)
    ) {
      const previous = this.options.service.signalMask(this.options.pid, how, set);
      if (oldPtr !== 0) dataViewSetBigUint64(this.view(oldPtr, 8), 0, previous, true);
      this.afterJobControlAction();
      return 0;
    }
    const change =
      set === undefined
        ? { previous: signalMask(state), fatal: 0, stop: 0 }
        : changeSignalMask(state, how, set, this.signalView.signals.interrupt);
    if (old) dataViewSetBigUint64(old, 0, change.previous, true);
    if (change.fatal) return this.defaultSignal(change.fatal);
    if (!this.childMode && change.stop) {
      requestSignal(this.signalView.signals, change.stop, false);
      this.notifyLocalWake();
      this.afterJobControlAction();
    }
    return 0;
  }
  private defaultSignal(signal: number): number {
    checkedSignalNumber(signal);
    if (this.signalView.onTerminalSignal !== undefined) {
      this.checkFatal();
      if (stopsByDefault(signal)) return -ProcessErrno.NOTSUP;
      if (signal !== Signal.SIGKILL && !defaultSignalTerminates(signal)) return 0;
      return this.signalView.onTerminalSignal(signal);
    }
    let winner = readOutcome(this.signalView.signals.outcome);
    const killed = controlLoad(this.signalView.signals.requestedSignal, 0) === Signal.SIGKILL;
    if (!winner && !killed && !defaultSignalTerminates(signal)) {
      if (stopsByDefault(signal)) {
        this.options.service.defaultSignal(this.options.pid, signal);
        this.afterJobControlAction();
      }
      return 0;
    }
    if (!winner || winner.kind === "signaled") {
      this.options.service.defaultSignal(
        this.options.pid,
        winner?.code ?? (killed ? Signal.SIGKILL : signal),
      );
      winner = readOutcome(this.signalView.signals.outcome);
    }
    if (!winner) throw new Error("default signal action did not publish a terminal outcome");
    if (winner.kind !== "signaled") throw new WasiExit(waitStatus(winner));
    throw new ProcessSignalExit(winner.code);
  }
  private validPollKind(kind: number): boolean {
    if (!Number.isInteger(kind) || kind < 0 || kind > 9 || kind === 5) return false;
    if (kind === 7) return Boolean(this.options.futexReady);
    if (kind === 8) return Boolean(this.options.service.childStopped);
    if (kind === 9) return Boolean(this.options.service.childContinued);
    return true;
  }
  registerPoll(
    subscriptions: readonly PollSubscription[],
    ownership: "local" | "shared" = "local",
  ): PollWakeRegistration {
    for (const subscription of subscriptions) {
      if (!this.validPollKind(subscription.kind))
        throw new ProcessError(ProcessErrno.INVAL, "invalid poll subscription kind");
      if (!Number.isInteger(subscription.id) || subscription.id < 0 || subscription.id > 0xffffffff)
        throw new ProcessError(ProcessErrno.INVAL, "invalid poll subscription id");
    }
    if (ownership === "shared") return this.sharedPollRegistration(subscriptions);
    const unregister: (() => void)[] = [];
    let disposed = false;
    try {
      const covered = this.registerPollWakes(
        subscriptions.map((subscription) => ({ ...subscription, userdata: 0n })),
        this.options.wake,
        unregister,
      );
      return {
        wake: this.options.wake,
        covered,
        dispose: () => {
          if (disposed) return;
          disposed = true;
          const cleanup = releasePollWakes(unregister);
          if (cleanup.failed) throw cleanup.error;
        },
      };
    } catch (error) {
      releasePollWakes(unregister);
      throw error;
    }
  }

  private sharedPollRegistration(subscriptions: readonly PollSubscription[]): PollWakeRegistration {
    const wake = this.options.wake;
    let covered = !!wake && sameWord(this.options.service.wake, wake);
    for (let index = 0; index < subscriptions.length; index++) {
      if (!this.sharedPollSource(subscriptions[index]!, wake)) covered = false;
    }
    return { wake, covered, dispose() {} };
  }
  private sharedPollSource(sub: PollSubscription, wake: Int32Array | undefined): boolean {
    if (!wake || sub.kind === 3 || sub.kind === 6) return false;
    // A wake that hits a watch increments the group's process directory word.
    if (sub.kind === 2 || sub.kind === 4 || sub.kind === 7 || sub.kind === 8 || sub.kind === 9)
      return sameWord(this.options.service.wake, wake);
    const stream = this.descriptor(sub.id, POLL).resource;
    if (stream.kind === "file" || stream.kind === "directory") return false;
    return sameWord(stream.notification, wake);
  }
  private readiness(sub: Subscription, timeout: number): Readiness | null {
    if (sub.kind === 8 || sub.kind === 9) return this.childStateReadiness(sub);
    if (sub.kind === 7) return this.futexReadiness(sub.id);
    if (sub.kind === 6)
      return this.options.service.startStatus(this.options.pid, sub.id) !== -ProcessErrno.AGAIN
        ? READ_READY
        : null;
    if (sub.kind === 4)
      return this.options.service.jobEmpty(this.options.pid, sub.id) ? READ_READY : null;
    if (sub.kind === 2)
      return this.options.service.childExited(this.options.pid, sub.id) ? READ_READY : null;
    if (sub.kind === 3) return this.filesystemCompletionReadiness(sub.id);
    return this.descriptorReadiness(sub, timeout);
  }
  private childStateReadiness(sub: Subscription): Readiness | null {
    const ready =
      sub.kind === 8
        ? this.options.service.childStopped?.(this.options.pid, sub.id)
        : this.options.service.childContinued?.(this.options.pid, sub.id);
    return ready ? READ_READY : null;
  }
  private futexReadiness(id: number): Readiness | null {
    const ready = this.options.futexReady?.(id);
    if (ready === undefined) throw new ProcessError(ProcessErrno.BADF, "unknown futex watch");
    return ready ? READ_READY : null;
  }
  private filesystemCompletionReadiness(id: number): Readiness | null {
    const fs: NonblockingFileSystem = this.options.fs;
    const ready = this.options.service.filesystemReady
      ? this.options.service.filesystemReady(this.options.pid, id)
      : fs.readiness?.(id)?.ready;
    if (ready === undefined)
      throw new ProcessError(NOSYS, "filesystem completion service is unavailable");
    return ready ? READ_READY : null;
  }
  private descriptorReadiness(sub: Subscription, timeout: number): Readiness {
    const fs: NonblockingFileSystem = this.options.fs;
    const resource = this.descriptor(sub.id, POLL).resource;
    if (resource.kind === "file") {
      // Zero-time read observation reports regular-file readiness, not whether
      // a previous asynchronous I/O has completed.
      // Waiting polls still follow those completions before retrying the I/O.
      if (sub.kind === 0 && timeout === 0) return READ_READY;
      return fs.ioReadiness?.(resource.handle, sub.kind === 1) ?? RW_READY;
    }
    if (resource.kind === "directory") return RW_READY;
    // Preview1 terminal callbacks may block. Availability there is not immediate ABI I/O:
    // an unsupported direction must not report ready (including hangup) forever after EAGAIN.
    if (resource.kind === "terminal" && !(sub.kind === 1 ? resource.tryWrite : resource.tryRead)) {
      return NOT_READY;
    }
    if (this.pollWatch && resource.unwatchReadiness && !setHas(this.pollWatch.seen, resource)) {
      setAdd(this.pollWatch.seen, resource);
      arrayAppend(this.pollWatch.unregister, () => resource.unwatchReadiness!());
    }
    return resource.readiness();
  }
  private registerPollWake(
    sub: PollSubscription,
    wake: Int32Array,
    directory: boolean,
    unregister: (() => void)[],
    resources: Set<Stream>,
    notified: Set<Stream>,
  ): boolean {
    if (sub.kind === 2 || sub.kind === 7 || sub.kind === 8 || sub.kind === 9) return directory;
    if (sub.kind === 3) return false;
    if (sub.kind === 4 || sub.kind === 6) {
      // Early directory startup failures can publish before the cleanup fence wakes this word.
      if (directory) return sub.kind === 4;
      const release =
        sub.kind === 4
          ? this.options.service.registerJobWake?.(this.options.pid, sub.id, wake)
          : this.options.service.registerChildStartWake?.(this.options.pid, sub.id, wake);
      if (!release) return false;
      arrayAppend(unregister, release);
      return true;
    }
    const resource = this.descriptor(sub.id, POLL).resource;
    if (resource.kind === "file" || resource.kind === "directory") return false;
    if (setHas(notified, resource)) return true;
    if (setHas(resources, resource)) return false;
    setAdd(resources, resource);
    const stream: NonblockingStream = resource;
    const shared = sameWord(stream.notification, wake);
    const release = stream.registerWake?.(wake);
    if (release) arrayAppend(unregister, release);
    if (!shared && !release) return false;
    setAdd(notified, resource);
    return true;
  }
  private registerPollWakes(
    subscriptions: readonly PollSubscription[],
    wake: Int32Array | undefined,
    unregister: (() => void)[],
  ): boolean {
    if (!wake) return false;
    const directory = sameWord(this.options.service.wake, wake);
    let fullyNotified = directory;
    const resources = new SetConstructor<Stream>();
    const notified = new SetConstructor<Stream>();
    for (const sub of subscriptions) {
      const covered = this.registerPollWake(sub, wake, directory, unregister, resources, notified);
      if (!covered) fullyNotified = false;
    }
    return fullyNotified;
  }
  private pollFilesystemWait(sub: Subscription): "pending" | "file" | "none" {
    if (sub.kind === 3) return this.options.service.filesystemReady ? "none" : "pending";
    if (sub.kind !== 0 && sub.kind !== 1) return "none";
    const resource = this.descriptor(sub.id, POLL).resource;
    if (resource.kind !== "file") return "none";
    const fs: NonblockingFileSystem = this.options.fs;
    return fs.ioPending?.(resource.handle, sub.kind === 1) ? "pending" : "file";
  }
  private scanPollSubscriptions(
    subscriptions: readonly Subscription[],
    timeout: number,
    hasFsSignal: boolean,
  ): {
    ready: { sub: Subscription; flags: number }[];
    waitOnFs: boolean;
    sawFile: boolean;
    allFs: boolean;
  } {
    const ready: { sub: Subscription; flags: number }[] = [];
    let waitOnFs = false;
    let sawFile = false;
    let allFs = subscriptions.length > 0;
    for (const sub of subscriptions) {
      this.checkFatal();
      const state = this.readiness(sub, timeout);
      this.checkFatal();
      if (
        state &&
        ((sub.kind === 1 ? state.writable : state.readable) || state.hangup || state.error)
      ) {
        ready.push({ sub, flags: state.hangup ? 1 : 0 });
        continue;
      }
      if (!hasFsSignal) continue;
      const fsWait = this.pollFilesystemWait(sub);
      if (fsWait === "none") allFs = false;
      else if (fsWait === "pending") {
        waitOnFs = true;
        sawFile = true;
      } else sawFile = true;
    }
    return { ready, waitOnFs, sawFile, allFs };
  }
  private parsePollSubscriptions(ptr: number, count: number): Subscription[] | number {
    if (count > Math.floor(this.memory().buffer.byteLength / 16)) return -FAULT;
    const input = this.view(ptr, count * 16);
    const subscriptions: Subscription[] = [];
    for (let index = 0; index < count; index++) {
      const at = index * 16;
      const sub = {
        kind: dataViewGetUint32(input, at, true),
        id: dataViewGetUint32(input, at + 4, true),
        userdata: dataViewGetBigUint64(input, at + 8, true),
      };
      if (this.childMode) {
        if (sub.kind === 2 || sub.kind === 4 || sub.kind === 6 || sub.kind === 8 || sub.kind === 9)
          return -ProcessErrno.CHILD;
        if (sub.kind === 3 || sub.kind === 7) return -NOSYS;
      }
      if (!this.validPollKind(sub.kind)) return -ProcessErrno.INVAL;
      subscriptions.push(sub);
    }
    return subscriptions;
  }
  private poll(ptr: number, count: number, timeout: number, out: number): number {
    count >>>= 0;
    if (!Number.isInteger(timeout) || timeout < -1) return -ProcessErrno.INVAL;
    const parsed = this.parsePollSubscriptions(ptr, count);
    if (typeof parsed === "number") return parsed;
    this.span(out, count * 16);
    const subscriptions = parsed;
    this.checkFatal();
    this.options.parkIfStopped?.();
    this.checkFatal();
    if (this.pending()) return 0;
    const unregister: (() => void)[] = [];
    const prevWatch = this.pollWatch;
    this.pollWatch = { seen: new SetConstructor<Stream>(), unregister };
    const wake = this.options.wake;
    const fsWord = validWakeWord((this.options.fs as NonblockingFileSystem).signal);
    try {
      const fullyNotified = this.registerPollWakes(subscriptions, wake, unregister);
      const deadline = timeout === -1 ? Infinity : this.now() + timeout;
      for (;;) {
        // Observe sequence before state; publication racing scan makes Atomics.wait return immediately.
        const word = wake ?? this.signalView.physicalInterrupt;
        const sequence = controlLoad(word, 0);
        const fsSequence = fsWord ? controlLoad(fsWord, 0) : 0;
        this.checkFatal();
        this.options.parkIfStopped?.();
        this.checkFatal();
        if (this.pending()) return 0;
        const { ready, waitOnFs, sawFile, allFs } = this.scanPollSubscriptions(
          subscriptions,
          timeout,
          fsWord !== undefined,
        );
        if (ready.length) {
          this.checkFatal();
          // Waiting/host services can grow memory; never retain a DataView across them.
          const output = this.view(out, ready.length * 16);
          ready.forEach(({ sub, flags }, index) => {
            const at = index * 16;
            dataViewSetBigUint64(output, at, sub.userdata, true);
            dataViewSetUint32(output, at + 8, sub.kind, true);
            dataViewSetUint32(output, at + 12, flags, true);
          });
          return ready.length;
        }
        this.checkFatal();
        if (this.pending()) return 0;
        const remaining = deadline - this.now();
        if (remaining <= 0) return 0;
        if (allFs && sawFile && fsWord && controlLoad(fsWord, 0) !== fsSequence) continue;
        // Independent signals, early child startup, filesystem and legacy streams need a bounded
        // rescan. A fully notified wait set can park until its actual deadline.
        const useFsWake = allFs && waitOnFs && fsWord !== undefined;
        const waitWord = useFsWake ? fsWord : word;
        const expected = useFsWake ? fsSequence : sequence;
        const milliseconds = fullyNotified && !useFsWake ? remaining : Math.min(remaining, 10);
        if (this.options.wait) this.options.wait(milliseconds, waitWord, expected);
        else controlWait(waitWord, 0, expected, milliseconds);
      }
    } finally {
      this.pollWatch = prevWatch;
      for (let index = unregister.length - 1; index >= 0; index--) unregister[index]!();
    }
  }
}

type PollWatch = { readonly seen: Set<Stream>; readonly unregister: (() => void)[] };
const READ_READY: Readiness = { readable: true, writable: false, hangup: false };
const RW_READY: Readiness = { readable: true, writable: true, hangup: false };
const NOT_READY: Readiness = { readable: false, writable: false, hangup: false };

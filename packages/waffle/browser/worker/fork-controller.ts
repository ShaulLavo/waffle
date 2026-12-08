import type { Wasi } from "../../core/index.js";
import { ExecutionUnwind } from "../../core/unwind.js";
import type { ProcessABI } from "../../proc/abi.js";
import {
  ArrayBufferConstructor,
  BigIntConstructor,
  ErrorConstructor,
  Uint8ArrayConstructor,
  isSharedArrayBuffer,
  objectKeys,
  typedArrayFill,
  typedArraySet,
  typedArraySubarray,
  wasmMemoryBuffer,
  wasmMemoryByteLength,
  wasmModuleImports,
} from "../../proc/intrinsics.ts";
import {
  copyForkChildSignals,
  createLocalSignalTransport,
  snapshotForkExecSignals,
  type SignalTransport,
  type SignalView,
} from "../../proc/signals.js";
import { ProcessErrno, ProcessError, type ExecRequest } from "../../proc/types.js";
import type { WorkerProcessClient } from "../../proc/worker-client.js";

const WASI_EAGAIN = ProcessErrno.AGAIN;
const WASI_ENOMEM = 48;
const WASI_ENOSYS = 52;
// Straight-line C wasi-libc fork landings cross a fixed handful of defined Wasm
// function prologues (`__waffle_fork_longjmp` -> `longjmp` -> `__wasm_longjmp` ->
// `__wasm_setjmp_test` -> `__waffle_fork`) before reaching `fork_restore`. Each
// prologue carries a `rewriteInterrupts` countdown tick; granting a small finite
// checkpoint budget lets legitimate landings finish (even under `interval: 1`)
// while physical kills still unwind immediately and post-landing loops still trap.
const MAX_LANDING_FATAL_CHECKS = 16;

function isAllowedForkModule(name: string): boolean {
  return (
    name === "wasi_snapshot_preview1" ||
    name === "runtime_proc" ||
    name === "runtime_fs" ||
    name === "runtime_net" ||
    name === "runtime_tty"
  );
}

function hasOnlyStaticForkImports(module: WebAssembly.Module): boolean {
  const entries = wasmModuleImports(module);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.kind !== "function") return false;
    if (!isAllowedForkModule(entry.module)) return false;
  }
  return true;
}

export function createWorkerSignalView(
  signals: SignalTransport | undefined,
): SignalView | undefined {
  if (!signals) return undefined;
  return {
    physicalOutcome: signals.outcome,
    physicalInterrupt: signals.interrupt,
    signals,
    spawnDiagnostic: "",
  };
}

export function hasNonEmptyRecord(record: Record<string, unknown> | undefined): boolean {
  return record !== undefined && objectKeys(record).length > 0;
}

export interface ForkControllerOptions {
  readonly module: WebAssembly.Module;
  readonly hasProcessOwner: boolean;
  readonly hasMemoryGroup: boolean;
  readonly hasLinkPlan: boolean;
  readonly hasGraphics: boolean;
  readonly hasCustomInstantiate: boolean;
  readonly hasExecutorNamespaces: boolean;
  readonly isThreadMember: () => boolean;
  readonly hasSpawnedThread: () => boolean;
  readonly memory: () => WebAssembly.Memory | undefined;
  readonly wasi: () => Wasi | undefined;
  readonly rebindMemory: (memory: WebAssembly.Memory) => void;
  readonly process: () => ProcessABI | undefined;
  readonly runtimeProcess: () => WorkerProcessClient | undefined;
  readonly forkExec: (
    reservationPid: number,
    signals: ReturnType<typeof snapshotForkExecSignals>,
    request: ExecRequest,
    onDiagnostic: (text: string) => void,
  ) => number;
  readonly signalView: () => SignalView | undefined;
  readonly checkActive: () => void;
  readonly setSnapshotBytes: (bytes: number) => void;
}

interface ActiveForkChild {
  readonly childPid: number;
  readonly snapshot: ArrayBuffer;
  readonly snapshotLength: number;
  readonly parentSignals: SignalTransport;
  readonly parentDiagnostic: string;
  readonly childSignals: SignalTransport;
}

/**
 * Worker-local Phase 1 fork state machine: profile qualification, linear memory snapshot/restore,
 * per-image SignalView swap, child descriptor layer transitions, and post-landing guard.
 */
export class WorkerForkController {
  private readonly staticProfileAllowed: boolean;
  private active?: ActiveForkChild;
  private pendingLanding?: number;
  private landingFatalChecksRemaining = 0;

  constructor(private readonly options: ForkControllerOptions) {
    this.staticProfileAllowed =
      options.hasProcessOwner &&
      !options.hasMemoryGroup &&
      !options.hasLinkPlan &&
      !options.hasGraphics &&
      !options.hasCustomInstantiate &&
      !options.hasExecutorNamespaces &&
      hasOnlyStaticForkImports(options.module);
  }

  get inChildMode(): boolean {
    return this.active !== undefined;
  }

  get hasPendingLanding(): boolean {
    return this.pendingLanding !== undefined;
  }

  assertNotLanding(): void {
    if (this.pendingLanding !== undefined) {
      throw new ErrorConstructor(
        "pending fork landing: only fork_restore and bounded __waffle_fatal checkpoints are permitted",
      );
    }
  }

  forkBegin(): number {
    this.assertNotLanding();
    this.options.checkActive();
    if (this.active !== undefined) return -WASI_EAGAIN;
    const context = this.checkProfile();
    if (!context) return -WASI_ENOSYS;
    let childPid: number;
    try {
      childPid = context.runtimeProcess.forkReserve();
    } catch (error) {
      if (error instanceof ExecutionUnwind) throw error;
      this.options.checkActive();
      return error instanceof ProcessError ? -error.errno : -WASI_EAGAIN;
    }
    return this.enterChild(context, childPid);
  }

  forkExit(code: number): number {
    this.assertNotLanding();
    this.options.checkActive();
    if (!this.active) return -WASI_ENOSYS;
    return this.commitForkExit("exited", code & 0xff);
  }

  forkRestore(): number {
    this.options.checkActive();
    const childPid = this.pendingLanding;
    const active = this.active;
    if (childPid === undefined || !active) {
      throw new ErrorConstructor("fork_restore called with no pending landing");
    }
    const memory = this.options.memory();
    const wasi = this.options.wasi();
    const process = this.options.process();
    const signalView = this.options.signalView();
    if (!memory || !wasi || !process || !signalView) {
      throw new ErrorConstructor("fork_restore missing worker runtime bindings");
    }
    const currentBuffer = wasmMemoryBuffer(memory);
    const currentLength = wasmMemoryByteLength(memory);
    const dst = new Uint8ArrayConstructor(currentBuffer);
    typedArraySet(dst, new Uint8ArrayConstructor(active.snapshot));
    if (currentLength > active.snapshotLength) {
      typedArrayFill(typedArraySubarray(dst, active.snapshotLength, currentLength), 0);
    }
    this.options.rebindMemory(memory);
    this.active = undefined;
    this.pendingLanding = undefined;
    this.landingFatalChecksRemaining = 0;
    this.options.setSnapshotBytes(0);
    wasi.descriptors.exitForkChild();
    signalView.signals = active.parentSignals;
    signalView.spawnDiagnostic = active.parentDiagnostic;
    signalView.onTerminalSignal = undefined;
    process.exitChildMode();
    return childPid;
  }

  dispose(): void {
    if (!this.active) return;
    this.active = undefined;
    this.pendingLanding = undefined;
    this.landingFatalChecksRemaining = 0;
    this.options.setSnapshotBytes(0);
  }

  /** Build the standalone `runtime_proc` import object wired to this fork controller. */
  buildProcessImports(host: {
    readonly wasi: () => Wasi | undefined;
    readonly inherited: () => readonly number[];
    readonly signal?: (signal: number, mode: number) => number;
    readonly fatal: () => number;
    readonly defaultSignal: (signal: number) => void;
    readonly checkActive: () => void;
  }): Record<string, (...args: number[]) => number | void> {
    return {
      fd_reopen: (
        fd: number,
        oflags: number,
        fdflags: number,
        base: number | bigint,
        out: number,
      ) => {
        this.assertNotLanding();
        host.checkActive();
        return host.wasi()!.fdReopen(fd, oflags, fdflags, BigIntConstructor(base), out);
      },
      fd_kind: (fd) => {
        this.assertNotLanding();
        host.checkActive();
        return host.wasi()!.descriptors.kind(fd! >>> 0);
      },
      inherited_fd: (index) => {
        this.assertNotLanding();
        host.checkActive();
        if (this.inChildMode) return -WASI_ENOSYS;
        return host.inherited()[index! >>> 0] ?? -44;
      },
      fork_begin: () => this.forkBegin(),
      fork_exit: (code) => this.forkExit(code!),
      fork_restore: () => this.forkRestore(),
      signal: (signal, mode) => {
        this.assertNotLanding();
        return host.signal?.(signal!, mode!) ?? -WASI_ENOSYS;
      },
      signal_mask: () => {
        this.assertNotLanding();
        return -WASI_ENOSYS;
      },
      signal_pending: () => {
        this.assertNotLanding();
        return -WASI_ENOSYS;
      },
      interrupted: () => {
        this.assertNotLanding();
        return host.signal?.(0, 0) ?? 0;
      },
      __waffle_fatal: () => {
        if (this.pendingLanding !== undefined) {
          if (this.landingFatalChecksRemaining <= 0) this.assertNotLanding();
          this.landingFatalChecksRemaining--;
        }
        return host.fatal();
      },
      default_signal: (signal) => {
        this.assertNotLanding();
        try {
          host.defaultSignal(signal!);
          return 0;
        } catch (error) {
          if (error instanceof ProcessError) return -error.errno;
          throw error;
        }
      },
    };
  }

  private checkProfile():
    | {
        readonly memory: WebAssembly.Memory;
        readonly wasi: Wasi;
        readonly process: ProcessABI;
        readonly runtimeProcess: WorkerProcessClient;
        readonly signalView: SignalView;
      }
    | undefined {
    if (!this.staticProfileAllowed) return undefined;
    if (this.options.isThreadMember() || this.options.hasSpawnedThread()) return undefined;
    const memory = this.options.memory();
    const wasi = this.options.wasi();
    const process = this.options.process();
    const runtimeProcess = this.options.runtimeProcess();
    const signalView = this.options.signalView();
    if (!memory || !wasi || !process || !runtimeProcess || !signalView) return undefined;
    if (runtimeProcess.hasLiveSibling()) return undefined;
    if (isSharedArrayBuffer(wasmMemoryBuffer(memory))) return undefined;
    return { memory, wasi, process, runtimeProcess, signalView };
  }

  private enterChild(
    context: {
      readonly memory: WebAssembly.Memory;
      readonly wasi: Wasi;
      readonly process: ProcessABI;
      readonly runtimeProcess: WorkerProcessClient;
      readonly signalView: SignalView;
    },
    childPid: number,
  ): number {
    const { memory, wasi, process, runtimeProcess, signalView } = context;
    const parentSignals = signalView.signals;
    const parentDiagnostic = signalView.spawnDiagnostic;
    let charged = false;
    let enteredDescriptors = false;
    let swappedSignals = false;
    let enteredProcess = false;
    try {
      const length = wasmMemoryByteLength(memory);
      const snapshot = new ArrayBufferConstructor(length);
      typedArraySet(
        new Uint8ArrayConstructor(snapshot),
        new Uint8ArrayConstructor(wasmMemoryBuffer(memory)),
      );
      this.options.setSnapshotBytes(length);
      charged = true;
      const childSignals = createLocalSignalTransport();
      copyForkChildSignals(parentSignals.signalState, childSignals.signalState);
      wasi.descriptors.enterForkChild();
      enteredDescriptors = true;
      signalView.signals = childSignals;
      signalView.spawnDiagnostic = "";
      signalView.onTerminalSignal = (sig) => this.commitForkExit("signaled", sig);
      swappedSignals = true;
      process.enterChildMode({
        childPid,
        parentLogicalPid: runtimeProcess.processIdentity.pid,
        exec: (request) => this.commitForkExec(request),
      });
      enteredProcess = true;
      this.active = {
        childPid,
        snapshot,
        snapshotLength: length,
        parentSignals,
        parentDiagnostic,
        childSignals,
      };
      return 0;
    } catch (error) {
      if (enteredProcess) process.exitChildMode();
      if (swappedSignals) {
        signalView.signals = parentSignals;
        signalView.spawnDiagnostic = parentDiagnostic;
        signalView.onTerminalSignal = undefined;
      }
      if (enteredDescriptors) wasi.descriptors.exitForkChild();
      if (charged) this.options.setSnapshotBytes(0);
      this.active = undefined;
      this.rollbackReservation(runtimeProcess, childPid);
      if (error instanceof ExecutionUnwind) throw error;
      this.options.checkActive();
      return error instanceof ProcessError ? -error.errno : -WASI_ENOMEM;
    }
  }

  private rollbackReservation(runtimeProcess: WorkerProcessClient, childPid: number): void {
    try {
      runtimeProcess.forkCancel(childPid);
    } catch {
      // Physical death or owner fault handles remaining cleanup; caller rechecks checkActive.
    }
  }

  private commitForkExit(kind: "exited" | "signaled", code: number): number {
    const active = this.active;
    const runtimeProcess = this.options.runtimeProcess();
    const process = this.options.process();
    if (!active || !runtimeProcess || !process) return -WASI_ENOSYS;
    try {
      const committedPid = runtimeProcess.forkExit(active.childPid, kind, code);
      this.options.checkActive();
      this.pendingLanding = committedPid;
      this.landingFatalChecksRemaining = MAX_LANDING_FATAL_CHECKS;
      process.markLandingPending();
      return 1;
    } catch (error) {
      if (error instanceof ExecutionUnwind) throw error;
      // Physical cancellation (e.g. closing parent job SIGKILL + -ESRCH): recheck checkActive
      // so the parent Worker unwinds physically instead of returning into a retired child context.
      this.options.checkActive();
      throw error;
    }
  }

  private commitForkExec(request: ExecRequest): number {
    const active = this.active;
    const runtimeProcess = this.options.runtimeProcess();
    const process = this.options.process();
    const signalView = this.options.signalView();
    if (!active || !runtimeProcess || !process || !signalView) return -WASI_ENOSYS;
    const signals = snapshotForkExecSignals(active.childSignals.signalState);
    const result = this.options.forkExec(active.childPid, signals, request, (text) => {
      signalView.spawnDiagnostic = text;
    });
    if (result < 0) return result;
    this.options.checkActive();
    this.pendingLanding = result;
    this.landingFatalChecksRemaining = MAX_LANDING_FATAL_CHECKS;
    process.markLandingPending();
    return 1;
  }
}

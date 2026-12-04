import { type AuthorityServer, serveAuthorityFrame } from "./authority-lane.js";
import { atomicsWaitAsync, atomicsWaitAsyncFor } from "../../proc/intrinsics/host.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js";
import { validateRenameTrailingSlash } from "../engine-helpers.js";
import type { VfsEngine } from "../engine.js";

import {
  CanonicalOfd,
  FD_RIGHT_LOCK,
  FD_RIGHT_READ,
  FD_RIGHT_SEEK,
  FD_RIGHT_STAT,
  FD_RIGHT_SYNC,
  FD_RIGHT_WRITE,
  KernelProcessTable,
  KernelPtyEndpoint,
  type ProcessFdEntry,
} from "../kernel/index.js";
import type { VfsOpenFile } from "../ofd.js";
import {
  ROOT_CALLER,
  type CallerContext,
  type DirectoryEntry,
  type OpenOptions,
  type PathStat,
} from "../types.js";
import { encodeDirectoryEntries, encodeEntryVersion, encodePathStat } from "./codec.js";
import { createPhase2HostAdapter, dispatchPhase2Op } from "./kernel-ops-p2.js";
import { dispatchPhase3Op, openRightsFor } from "./kernel-ops-p3.js";
import { dispatchWasiOp } from "./kernel-ops-wasi.js";
import { WasiExtRegistry, dispatchWasiExtOp } from "./kernel-ops-wasi-ext.js";
import {
  DoorbellState,
  ERRNO_OWNER_LOST,
  LANE_PAYLOAD_BYTES,
  LaneState,
  MAX_FRAMED_WRITE_BYTES,
  MAX_FUSED_READ_BYTES,
  NAMESPACE_EPOCH_DISABLED,
  OpenFlagBit,
  RenameFlagBit,
  ReplyFlagBit,
  StatFlagBit,
  VfsOpcode,
  WORD_ARG0_HI,
  WORD_ARG0_LO,
  WORD_ARG1_HI,
  WORD_ARG1_LO,
  WORD_ARG2_HI,
  WORD_ARG2_LO,
  WORD_AUX_LEN,
  WORD_CANCEL,
  WORD_DOORBELL_STATE,
  WORD_ERRNO,
  WORD_FLAGS,
  WORD_FRAME_EOF,
  WORD_FRAME_LEN,
  WORD_FRAME_SEQ,
  WORD_GUEST_FRAME_SEQ,
  WORD_NAMESPACE_EPOCH,
  WORD_OPCODE,
  WORD_OWNER_EPOCH,
  WORD_REPLY_EPOCH,
  WORD_REPLY_FLAGS,
  WORD_REPLY_INCARNATION,
  WORD_REQUEST_INCARNATION,
  WORD_RES_HI,
  WORD_RES_LO,
  WORD_STATE,
  loadI64,
  loadU64,
  storeI64,
  wakeLaneWaiters,
  type LaneView,
} from "./lane-layout.js";
import type { LaneSupervisor } from "./supervisor.js";

export interface KernelDispatcherOptions {
  readonly maxFusedReadBytes?: number;
  readonly maxFramedWriteBytes?: number;
  readonly processTable?: KernelProcessTable;
  /** Use Atomics.waitAsync on WORD_DOORBELL_STATE for low-latency Worker wakeups (with MessagePort fallback). */
  readonly useWaitAsyncDoorbell?: boolean;
}

export interface AttachLaneOptions {
  /** Kernel-owned authenticated caller credentials (including supplementary groups). */
  readonly caller?: CallerContext;
}

/** No process record has this pid, so a process exit never retires an authority lane. */
const AUTHORITY_PID = -1;

const EMPTY_PAYLOAD = new Uint8Array(0);
/** Longest idle doorbell park before the kernel rechecks a lane, should a wake be lost. */
const DOORBELL_RECHECK_MS = 250;

interface RequestSnapshot {
  readonly incarnation: number;
  readonly opcode: number;
  readonly flags: number;
  readonly arg0: bigint;
  readonly arg1: bigint;
  readonly arg2: bigint;
  readonly frameLen: number;
  readonly auxLen: number;
  readonly payload: Uint8Array;
  readonly caller: CallerContext;
}

interface AttachedLaneState {
  readonly view: LaneView;
  /** A guest's doorbell port. An authority lane has none: it is woken only through waitAsync. */
  readonly port: MessagePort | undefined;
  /** Set on an authority lane: it has no process binding and may only spawn and exit. */
  readonly authority: AuthorityServer | undefined;
  readonly pid: number;
  readonly processGeneration: bigint;
  lastIncarnation: number;
  activeIncarnation: number;
  active: boolean;
  detached: boolean;
  waitAsyncArmed: boolean;
  frameWaiter: (() => void) | undefined;
  frameExpectedState: number;
  cancelController: AbortController | undefined;
  unsubCancel: (() => void) | undefined;
  /** The request this lane is executing, joined before its detach is acknowledged. */
  activeTask: Promise<void> | undefined;
}

type FrameSendOutcome = "acked_continue" | "acked_stop" | "retracted";

/** Shared aggregate scratch byte budget across all lanes in one owner (Spec §10.3: 4 MiB). */
class ScratchByteBudget {
  private used = 0;

  constructor(readonly limitBytes: number) {}

  get usedBytes(): number {
    return this.used;
  }

  available(): number {
    return Math.max(0, this.limitBytes - this.used);
  }

  reserve(bytes: number): void {
    if (bytes <= 0) return;
    if (this.used + bytes > this.limitBytes) {
      throw new VfsErrnoError(
        Errno.ENOMEM,
        `Aggregate owner write scratch limit (${this.limitBytes} B) exceeded`,
      );
    }
    this.used += bytes;
  }

  release(bytes: number): void {
    if (bytes <= 0) return;
    this.used = Math.max(0, this.used - bytes);
  }
}

function cloneCaller(caller: CallerContext): CallerContext {
  return { ...caller, groups: Array.from(caller.groups ?? []) };
}

function callersEqual(a: CallerContext, b: CallerContext): boolean {
  if (a.uid !== b.uid || a.gid !== b.gid || a.umask !== b.umask) return false;
  const ag = a.groups ?? [];
  const bg = b.groups ?? [];
  if (ag.length !== bg.length) return false;
  for (let i = 0; i < ag.length; i++) {
    if (ag[i] !== bg[i]) return false;
  }
  return true;
}

function decodeOpenAccess(flags: number): OpenOptions["access"] {
  if ((flags & OpenFlagBit.SEARCH) !== 0) return "search";
  const r = (flags & OpenFlagBit.READ) !== 0;
  const w = (flags & OpenFlagBit.WRITE) !== 0;
  if (r && w) return "readwrite";
  if (w) return "write";
  return "read";
}

function snapshotArgs(view: LaneView, caller: CallerContext): RequestSnapshot {
  const ctrl = view.ctrl;
  const incarnation = Atomics.load(ctrl, WORD_REQUEST_INCARNATION);
  const opcode = Atomics.load(ctrl, WORD_OPCODE);
  const flags = Atomics.load(ctrl, WORD_FLAGS);
  const frameLen = Math.max(0, Math.min(LANE_PAYLOAD_BYTES, Atomics.load(ctrl, WORD_FRAME_LEN)));
  const auxLen = Math.max(0, Math.min(LANE_PAYLOAD_BYTES, Atomics.load(ctrl, WORD_AUX_LEN)));
  const copyLen = Math.min(LANE_PAYLOAD_BYTES, Math.max(frameLen, frameLen + auxLen));
  const isWriteOp =
    opcode === VfsOpcode.WRITE || opcode === VfsOpcode.PWRITE || opcode === VfsOpcode.APPEND_FD;
  return {
    incarnation,
    opcode,
    flags,
    arg0: loadI64(ctrl, WORD_ARG0_LO, WORD_ARG0_HI),
    arg1: loadI64(ctrl, WORD_ARG1_LO, WORD_ARG1_HI),
    arg2: loadU64(ctrl, WORD_ARG2_LO, WORD_ARG2_HI),
    frameLen,
    auxLen,
    // Write/pwrite synchronously snapshot frame 1 into their reserved scratch buffer before any await!
    payload: isWriteOp ? EMPTY_PAYLOAD : view.payload.slice(0, copyLen),
    caller,
  };
}

/** Abort the lane's admitted request and wake it if it waits on a guest frame. */
function idleLane(
  view: LaneView,
  port: MessagePort | undefined,
  authority: AuthorityServer | undefined,
  pid: number,
  processGeneration: bigint,
): AttachedLaneState {
  return {
    view,
    port,
    authority,
    pid,
    processGeneration,
    lastIncarnation: 0,
    activeIncarnation: 0,
    active: false,
    detached: false,
    waitAsyncArmed: false,
    frameWaiter: undefined,
    frameExpectedState: LaneState.IDLE,
    cancelController: undefined,
    unsubCancel: undefined,
    activeTask: undefined,
  };
}

function interruptRequest(state: AttachedLaneState): void {
  state.cancelController?.abort();
  const waiter = state.frameWaiter;
  state.frameWaiter = undefined;
  waiter?.();
}

/**
 * Event-driven kernel-side syscall dispatcher (Spec Section 10).
 * Binds each admitted lane to a kernel-owned process record (never trusting SAB identity),
 * validates request incarnations & frame sequences on every continuation, preserves single-syscall
 * read/write/append/O_SYNC semantics across frames, streams fused readFile from one pinned revision,
 * and wires termination + lane detachment into one fenced lifecycle.
 */
export class VfsKernelDispatcher {
  readonly processTable: KernelProcessTable;
  private readonly attached = new Map<number, AttachedLaneState>();
  private readonly detaching = new Map<number, Promise<void>>();
  /** Requests still running on lanes a process exit retired, by pid; each leaves as it settles. */
  private readonly exitingTasks = new Map<number, Set<Promise<void>>>();
  private readonly inFlightPromises = new Set<Promise<void>>();
  private readonly maxFusedReadBytes: number;
  private readonly scratchBudget: ScratchByteBudget;
  private readonly unsubNamespace: () => void;
  private readonly unsubTerminate: () => void;
  private readonly unsubLaneRelease: () => void;
  private readonly unsubProcessExit: () => void;
  private readonly wasiExt = new WasiExtRegistry();
  private readonly useWaitAsyncDoorbell: boolean;
  private closed = false;
  private terminated = false;
  private admissionSealed = false;

  constructor(
    private readonly engine: VfsEngine,
    private readonly supervisor: LaneSupervisor,
    options: KernelDispatcherOptions = {},
  ) {
    this.processTable = options.processTable ?? new KernelProcessTable(engine);
    this.useWaitAsyncDoorbell =
      Boolean(options.useWaitAsyncDoorbell) && atomicsWaitAsync !== undefined;
    this.maxFusedReadBytes = Math.max(
      LANE_PAYLOAD_BYTES,
      options.maxFusedReadBytes ?? MAX_FUSED_READ_BYTES,
    );
    this.scratchBudget = new ScratchByteBudget(
      Math.max(LANE_PAYLOAD_BYTES, options.maxFramedWriteBytes ?? MAX_FRAMED_WRITE_BYTES),
    );
    this.unsubNamespace = this.engine.onNamespaceChange(() => {
      this.supervisor.bumpNamespaceEpoch();
    });
    this.unsubTerminate = this.supervisor.onTerminate(() => {
      void this.handleOwnerTermination();
    });
    this.unsubLaneRelease = this.supervisor.onLaneReleased((laneId) => {
      this.detachLane(laneId);
    });
    this.unsubProcessExit = this.processTable.onProcessExit((pid, generation) => {
      this.wasiExt.closeProcessWatches(pid);
      for (const state of Array.from(this.attached.values())) {
        if (state.pid !== pid || state.processGeneration !== generation) continue;
        this.retireLaneState(state, true);
        // An exited process keeps no lane registration: its budget slot returns at once.
        this.supervisor.releaseLane(state.view.laneId);
      }
    });
  }

  /** Attach an admitted lane bound to a kernel-owned process incarnation and doorbell port. */
  attachLane(view: LaneView, port: MessagePort, options: AttachLaneOptions = {}): void {
    if (this.closed || this.terminated || this.supervisor.isTerminated) {
      throw new VfsErrnoError(Errno.EIO, "Kernel dispatcher is closed");
    }
    const caller = cloneCaller(options.caller ?? ROOT_CALLER);
    const proc = this.ensureProcess(caller);
    const state = idleLane(view, port, undefined, caller.pid, proc.incarnation);
    state.unsubCancel = this.processTable.registerThreadCancel(caller.pid, view.laneId, () => {
      if (!state.active || state.cancelController === undefined) return;
      if (Atomics.load(view.ctrl, WORD_REQUEST_INCARNATION) !== state.activeIncarnation) return;
      Atomics.store(view.ctrl, WORD_CANCEL, 1);
      interruptRequest(state);
    });
    this.attached.set(view.laneId, state);
    port.onmessage = () => {
      this.onDoorbell(state);
    };
    this.startDoorbell(state);
  }

  /**
   * Attach the process owner's authority lane. It is bound to no process and registers no
   * thread cancel; the page owns its lifecycle. It may make only the two requests `serve`
   * answers, and it is woken only through its waitAsync doorbell.
   */
  attachAuthorityLane(view: LaneView, serve: AuthorityServer): void {
    if (this.closed || this.terminated || this.supervisor.isTerminated) {
      throw new VfsErrnoError(Errno.EIO, "Kernel dispatcher is closed");
    }
    if (!atomicsWaitAsync) throw new VfsErrnoError(Errno.ENOTSUP, "Atomics.waitAsync is missing");
    const state = idleLane(view, undefined, serve, AUTHORITY_PID, -1n);
    this.attached.set(view.laneId, state);
    this.startDoorbell(state);
  }

  /**
   * A request published before the attach is served now; otherwise the doorbell is armed. An
   * arm that finds the doorbell already rung (a publication between the state read and the arm)
   * drains instead, as a re-arm does.
   */
  private startDoorbell(state: AttachedLaneState): void {
    const published = Atomics.load(state.view.ctrl, WORD_STATE) === LaneState.REQUEST_READY;
    if (published || (this.waitsAsync(state) && !this.armWaitAsyncDoorbell(state))) {
      queueMicrotask(() => this.onDoorbell(state));
    }
  }

  private waitsAsync(state: AttachedLaneState): boolean {
    return state.authority !== undefined || this.useWaitAsyncDoorbell;
  }

  /** Detach a single lane, retiring its port and waking any blocked guest waiter. */
  detachLane(laneId: number): void {
    const state = this.attached.get(laneId);
    if (state) this.retireLaneState(state, true);
  }

  /**
   * Release `laneId` and wait for the request it was executing, so an acknowledged detach
   * proves the lane can no longer mutate kernel state. A repeated detach joins the first one.
   */
  async detachLaneSettled(laneId: number): Promise<void> {
    const task = this.attached.get(laneId)?.activeTask ?? this.detaching.get(laneId);
    this.supervisor.releaseLane(laneId);
    this.detachLane(laneId);
    const joined = task?.finally(() => this.detaching.delete(laneId));
    if (joined) this.detaching.set(laneId, joined);
    await task;
  }

  /**
   * Wait for every request still running on a lane `pid`'s exit retired. The exit interrupts
   * them, but one may still be writing its lane, so an exit acknowledgement waits for this.
   */
  async processExitSettled(pid: number): Promise<void> {
    const tasks = this.exitingTasks.get(pid);
    if (tasks) await Promise.allSettled(Array.from(tasks));
  }

  private joinOnExit(pid: number, task: Promise<void>): void {
    const tasks = this.exitingTasks.get(pid) ?? new Set<Promise<void>>();
    this.exitingTasks.set(pid, tasks);
    tasks.add(task);
    const settled = () => {
      tasks.delete(task);
      if (!tasks.size && this.exitingTasks.get(pid) === tasks) this.exitingTasks.delete(pid);
    };
    void task.then(settled, settled);
  }

  /** Takeover: claim no new guest request (in-flight ones finish, so `drain` settles), or resume. */
  sealAdmission(sealed: boolean): void {
    this.admissionSealed = sealed;
    if (!sealed) for (const state of Array.from(this.attached.values())) this.onDoorbell(state);
  }

  /**
   * Takeover: interrupt every admitted guest request, so one blocked on another lane (a
   * contended `flock`, a pipe read, a wait) unwinds with EINTR and `drain` settles. Lanes stay
   * attached until the owner loss is reported.
   */
  interruptActiveRequests(): void {
    for (const state of Array.from(this.attached.values())) interruptRequest(state);
  }

  /** Wait until every admitted guest request, including ones admitted while waiting, settles. */
  async drain(): Promise<void> {
    while (this.inFlightPromises.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightPromises));
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.terminated = true;
    this.unsubNamespace();
    this.unsubTerminate();
    this.unsubLaneRelease();
    this.unsubProcessExit();
    // Always fence and wake every attached guest lane, then close FDs (including PTYs) BEFORE
    // waiting for in-flight requests so parked PTY reads wake and settle cleanly!
    this.retireAllLanes(true);
    await this.wasiExt.closeAll().catch(() => {});
    await this.processTable.exitAll();
    await Promise.allSettled(Array.from(this.inFlightPromises));
  }

  private async handleOwnerTermination(): Promise<void> {
    if (this.terminated) return;
    this.terminated = true;
    this.retireAllLanes(false);
    await this.wasiExt.closeAll().catch(() => {});
    await this.processTable.exitAll();
    await Promise.allSettled(Array.from(this.inFlightPromises));
  }

  private retireAllLanes(wakeGuest: boolean): void {
    for (const state of Array.from(this.attached.values())) {
      this.retireLaneState(state, wakeGuest);
    }
  }

  private retireLaneState(state: AttachedLaneState, wakeGuest: boolean): void {
    // However the lane left, a revoke or the exit itself, its pid's exit waits for its request.
    if (state.activeTask) this.joinOnExit(state.pid, state.activeTask);
    state.detached = true;
    this.attached.delete(state.view.laneId);
    state.unsubCancel?.();
    state.unsubCancel = undefined;
    interruptRequest(state);
    if (state.port) {
      state.port.onmessage = null;
      state.port.close();
    }
    const ctrl = state.view.ctrl;
    if (state.waitAsyncArmed) {
      Atomics.store(ctrl, WORD_DOORBELL_STATE, DoorbellState.SCHEDULED);
      Atomics.notify(ctrl, WORD_DOORBELL_STATE, 1);
    }
    if (!wakeGuest) return;
    Atomics.store(ctrl, WORD_NAMESPACE_EPOCH, NAMESPACE_EPOCH_DISABLED);
    Atomics.store(ctrl, WORD_OWNER_EPOCH, 0);
    Atomics.store(ctrl, WORD_ERRNO, ERRNO_OWNER_LOST);
    Atomics.store(ctrl, WORD_STATE, LaneState.OWNER_LOST);
    wakeLaneWaiters(ctrl);
  }

  private canAdmit(state: AttachedLaneState): boolean {
    return (
      !this.closed &&
      !this.terminated &&
      !this.supervisor.isTerminated &&
      !state.detached &&
      (state.authority !== undefined ||
        this.processTable.isIncarnationAlive(state.pid, state.processGeneration))
    );
  }

  private onDoorbell(state: AttachedLaneState): void {
    if (!this.canAdmit(state)) return;
    const ctrl = state.view.ctrl;
    while (true) {
      Atomics.store(ctrl, WORD_DOORBELL_STATE, DoorbellState.DRAINING);
      this.serviceLaneWake(state);
      const prev = Atomics.compareExchange(
        ctrl,
        WORD_DOORBELL_STATE,
        DoorbellState.DRAINING,
        DoorbellState.IDLE,
      );
      if (prev !== DoorbellState.DRAINING) continue;
      if (this.laneNeedsAnotherPass(state)) continue;
      if (this.waitsAsync(state) && !this.armWaitAsyncDoorbell(state)) continue;
      return;
    }
  }

  /**
   * Arms one bounded waiter on IDLE; returns false if the doorbell already changed. WebKit can
   * lose a waitAsync wake (plans/browser-workarounds.md), so each expiry runs a recheck pass.
   */
  private armWaitAsyncDoorbell(state: AttachedLaneState): boolean {
    if (state.waitAsyncArmed || !this.canAdmit(state)) return true;
    const res = atomicsWaitAsyncFor(
      state.view.ctrl,
      WORD_DOORBELL_STATE,
      DoorbellState.IDLE,
      DOORBELL_RECHECK_MS,
    );
    if (!res.async) return false;
    state.waitAsyncArmed = true;
    void res.value.then(() => {
      state.waitAsyncArmed = false;
      if (!state.detached) this.onDoorbell(state);
    });
    return true;
  }

  private laneNeedsAnotherPass(state: AttachedLaneState): boolean {
    if (!this.canAdmit(state)) return false;
    const ctrl = state.view.ctrl;
    const laneState = Atomics.load(ctrl, WORD_STATE);
    const cancelPending = Atomics.load(ctrl, WORD_CANCEL) !== 0;
    if (!state.active && !this.admissionSealed && laneState === LaneState.REQUEST_READY) {
      return true;
    }
    if (
      state.frameWaiter !== undefined &&
      (laneState === state.frameExpectedState ||
        laneState === LaneState.OWNER_LOST ||
        cancelPending)
    ) {
      return true;
    }
    return (
      state.cancelController !== undefined &&
      cancelPending &&
      !state.cancelController.signal.aborted
    );
  }

  private serviceLaneWake(state: AttachedLaneState): void {
    const ctrl = state.view.ctrl;
    const cancelRequested = Atomics.load(ctrl, WORD_CANCEL) !== 0;
    if (cancelRequested && state.cancelController) {
      state.cancelController.abort();
    }
    if (state.frameWaiter) {
      const st = Atomics.load(ctrl, WORD_STATE);
      if (cancelRequested || st === state.frameExpectedState || st === LaneState.OWNER_LOST) {
        const wake = state.frameWaiter;
        state.frameWaiter = undefined;
        wake();
      }
      return;
    }
    if (state.active || this.admissionSealed) return;
    const claimed = Atomics.compareExchange(
      ctrl,
      WORD_STATE,
      LaneState.REQUEST_READY,
      LaneState.IN_PROGRESS,
    );
    if (claimed !== LaneState.REQUEST_READY) return;
    state.active = true;
    const task = this.runRequest(state);
    state.activeTask = task;
    this.inFlightPromises.add(task);
    void task.finally(() => {
      this.inFlightPromises.delete(task);
      if (state.activeTask === task) state.activeTask = undefined;
    });
  }

  private async runRequest(state: AttachedLaneState): Promise<void> {
    const ctrl = state.view.ctrl;
    try {
      const caller = state.authority
        ? ROOT_CALLER
        : this.getProcessCaller(state.pid, state.processGeneration);
      const req = snapshotArgs(state.view, caller);
      state.activeIncarnation = req.incarnation;
      if (req.incarnation <= state.lastIncarnation) {
        this.finishError(state, Errno.EINVAL);
        return;
      }
      state.lastIncarnation = req.incarnation;
      const ac = new AbortController();
      state.cancelController = ac;
      if (Atomics.load(ctrl, WORD_CANCEL) !== 0) ac.abort();
      await this.dispatchOp(state, req, ac.signal);
    } catch (err) {
      if (this.canAdmit(state)) {
        const errno = isVfsErrnoError(err) ? err.errno : Errno.EIO;
        this.finishError(state, errno);
      } else if (!state.detached) {
        this.retireLaneState(state, true);
      }
    } finally {
      this.cleanupAfterRequest(state);
    }
  }

  private cleanupAfterRequest(state: AttachedLaneState): void {
    state.cancelController = undefined;
    state.frameWaiter = undefined;
    state.active = false;
    if (!this.canAdmit(state)) return;
    if (Atomics.load(state.view.ctrl, WORD_STATE) === LaneState.REQUEST_READY) {
      queueMicrotask(() => this.onDoorbell(state));
    }
  }

  private async dispatchOp(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    if (state.authority) return this.handleAuthority(state, state.authority, req);
    switch (req.opcode) {
      case VfsOpcode.SPAWN_FDS:
      case VfsOpcode.EXIT_PROCESS:
        throw new VfsErrnoError(Errno.EBADF, "Only an authority lane may spawn or exit");
      case VfsOpcode.STAT:
        return this.handleStat(state, req);
      case VfsOpcode.FSTAT:
        return this.handleFstat(state, req);
      case VfsOpcode.OPEN:
        return this.handleOpen(state, req);
      case VfsOpcode.CLOSE:
        return this.handleClose(state, req);
      case VfsOpcode.DUP:
        return this.handleDup(state, req);
      case VfsOpcode.READ:
      case VfsOpcode.PREAD:
        return this.handleRead(state, req, signal);
      case VfsOpcode.WRITE:
      case VfsOpcode.PWRITE:
      case VfsOpcode.APPEND_FD:
        return this.handleWrite(state, req, signal);
      case VfsOpcode.SEEK:
        return this.handleSeek(state, req);
      case VfsOpcode.TRUNCATE:
        return this.handleTruncatePath(state, req);
      case VfsOpcode.FTRUNCATE:
        return this.handleFtruncate(state, req);
      case VfsOpcode.MKDIR:
        return this.handleMkdir(state, req);
      case VfsOpcode.UNLINK:
        return this.handleUnlink(state, req);
      case VfsOpcode.RMDIR:
        return this.handleRmdir(state, req);
      case VfsOpcode.RENAME:
        return this.handleRename(state, req);
      case VfsOpcode.LINK:
        return this.handleLink(state, req);
      case VfsOpcode.SYMLINK:
        return this.handleSymlink(state, req);
      case VfsOpcode.READLINK:
        return this.handleReadlink(state, req);
      case VfsOpcode.CHMOD:
        return this.handleChmod(state, req);
      case VfsOpcode.SET_TIMES:
        return this.handleSetTimes(state, req);
      case VfsOpcode.SYNC:
        return this.handleSync(state, req);
      case VfsOpcode.FLOCK:
        return this.handleFlock(state, req, signal);
      case VfsOpcode.READDIR:
        return this.handleReaddir(state, req);
      case VfsOpcode.READ_FILE_FUSED:
        return this.handleReadFileFused(state, req, signal);
      default: {
        const host = createPhase2HostAdapter(
          state.view,
          this.engine,
          this.processTable,
          () => this.canAdmit(state),
          (res, len, replyFlags, replyEpoch) =>
            this.finishOk(state, res, len, replyFlags, replyEpoch),
          (errno, replyFlags, replyEpoch) => this.finishError(state, errno, replyFlags, replyEpoch),
          () => this.supervisor.currentNamespaceEpoch,
          () => this.supervisor.bumpNamespaceEpoch(),
        );
        const handled =
          (await dispatchPhase2Op(host, state.pid, req, signal)) ||
          (await dispatchPhase3Op(host, state.pid, req)) ||
          (await dispatchWasiOp(host, state.pid, req)) ||
          (await dispatchWasiExtOp(host, this.wasiExt, state.view.ctrl, state.pid, req));
        if (!handled) {
          throw new VfsErrnoError(Errno.ENOTSUP, `Unknown VFS opcode ${req.opcode}`);
        }
      }
    }
  }

  /** The authority lane's two requests; anything else is refused with EBADF. */
  private async handleAuthority(
    state: AttachedLaneState,
    serve: AuthorityServer,
    req: RequestSnapshot,
  ): Promise<void> {
    const reply = new Int32Array(state.view.sab, state.view.payload.byteOffset);
    const count = await serveAuthorityFrame(serve, req, reply);
    this.finishOk(state, BigInt(count), count * 4);
  }

  private async handleStat(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const epochBefore = this.supervisor.currentNamespaceEpoch;
    const res = await this.processTable.withCwdRef(state.pid, (cwd) =>
      this.engine.statPathWithCacheability(req.payload, {
        follow: (req.flags & StatFlagBit.FOLLOW) !== 0,
        caller: req.caller,
        ...(cwd ? { cwd } : {}),
      }),
    );
    const epochAfter = this.supervisor.currentNamespaceEpoch;
    const cacheable =
      res.cacheable && epochBefore === epochAfter && epochAfter !== NAMESPACE_EPOCH_DISABLED;
    const replyFlags = cacheable ? ReplyFlagBit.CACHEABLE : 0;
    if (res.kind === "enoent") {
      this.finishError(state, Errno.ENOENT, replyFlags, cacheable ? epochAfter : 0);
      return;
    }
    const len = encodePathStat(res.stat, state.view.payload);
    this.finishOk(state, 0n, len, replyFlags, cacheable ? epochAfter : 0);
  }

  private async handleFstat(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const entry = this.requireFdEntry(state.pid, Number(req.arg0), FD_RIGHT_STAT);
    if (entry.ofd.resource.kind !== "vfs") {
      const kind: PathStat["kind"] = entry.ofd.resource.kind === "socket" ? "socket" : "fifo";
      const mode = 0o600;
      const now = BigInt(Date.now()) * 1_000_000n;
      const synth: PathStat = {
        ino: entry.ofd.id,
        dev: 0n,
        kind,
        mode,
        uid: req.caller.uid,
        gid: req.caller.gid,
        nlink: 1n,
        size: 0n,
        blocks: 0n,
        atimeNs: now,
        mtimeNs: now,
        ctimeNs: now,
        version: { file: entry.ofd.label, entry: "", content: "0", metadata: "0" },
      };
      this.finishOk(state, 0n, encodePathStat(synth, state.view.payload));
      return;
    }
    entry.ofd.pinIo();
    try {
      const istat = await entry.ofd.resource.file.stat();
      const stat: PathStat = { ...istat, version: { ...istat.version, entry: "" } };
      this.finishOk(state, 0n, encodePathStat(stat, state.view.payload));
    } finally {
      await entry.ofd.unpinIo();
    }
  }

  private async handleOpen(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const access = decodeOpenAccess(req.flags);
    const file = await this.processTable.withCwdRef(state.pid, (cwd) =>
      this.engine.openPath(
        req.payload,
        {
          access,
          create: (req.flags & OpenFlagBit.CREATE) !== 0,
          exclusive: (req.flags & OpenFlagBit.EXCLUSIVE) !== 0,
          truncate: (req.flags & OpenFlagBit.TRUNCATE) !== 0,
          append: (req.flags & OpenFlagBit.APPEND) !== 0,
          noFollow: (req.flags & OpenFlagBit.NOFOLLOW) !== 0,
          directory: (req.flags & OpenFlagBit.DIRECTORY) !== 0,
          sync: (req.flags & OpenFlagBit.SYNC) !== 0,
          mode: Number(req.arg0) & 0o7777,
        },
        req.caller,
        cwd,
      ),
    );
    if (!this.canAdmit(state)) {
      await file.close().catch(() => {});
      return;
    }
    const cloexec = (req.flags & OpenFlagBit.CLOEXEC) !== 0;
    const nonBlock = (req.flags & OpenFlagBit.NONBLOCK) !== 0;
    const noctty = (req.flags & OpenFlagBit.NOCTTY) !== 0;
    let fd: number;
    try {
      fd = this.installVfsFile(state.pid, file, {
        cloexec,
        nonBlock,
        ...(access === "search" ? { rights: openRightsFor(access) } : {}),
      });
    } catch (err) {
      await file.close().catch(() => {});
      throw err;
    }
    // POSIX ctty acquisition: opening an unowned slave PTY without O_NOCTTY when session leader has no ctty
    if (!noctty && file.ptyHandle instanceof KernelPtyEndpoint && file.ptyHandle.role === "slave") {
      const proc = this.processTable.getProcess(state.pid);
      if (
        proc &&
        proc.cttyPtyId === undefined &&
        proc.pid === proc.sid &&
        file.ptyHandle.pair.sessionId === 0
      ) {
        this.processTable.setControllingTerminal(state.pid, file.ptyHandle.id);
      }
    }
    this.finishOk(state, BigInt(fd), 0);
  }

  private async handleClose(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const fd = Number(req.arg0);
    const proc = this.processTable.requireProcess(state.pid);
    await proc.fds.close(fd);
    this.finishOk(state, 0n, 0);
  }

  private async handleDup(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const proc = this.processTable.requireProcess(state.pid);
    const newFd = proc.fds.dup(Number(req.arg0), { minFd: 0, cloexec: false });
    this.finishOk(state, BigInt(newFd), 0);
  }

  /**
   * Multi-frame regular read / pread holding one OFD cursor lock and one captured revision
   * across all frames (no interleaved offsets or torn revisions across lanes), plus unified
   * pipe, PTY, and Unix socket reads with OFD retention across concurrent close(fd).
   */
  private async handleRead(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    const entry = this.requireFdEntry(state.pid, Number(req.arg0), FD_RIGHT_READ);
    const totalRequested = Number(req.arg2);
    if (!Number.isSafeInteger(totalRequested) || totalRequested < 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid read byte count");
    }
    if (totalRequested === 0) {
      this.finishOk(state, 0n, 0);
      return;
    }
    if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "Read interrupted before admission");

    const ofd = entry.ofd;
    ofd.pinIo();
    try {
      if (ofd.resource.kind !== "vfs") {
        await this.readStreamOfd(state, req, ofd, totalRequested, signal);
        return;
      }

      const file = ofd.resource.file;
      let frameSeq = 1;
      let totalSent = 0;
      let finished = false;
      const isPread = req.opcode === VfsOpcode.PREAD;
      const onChunk = async (chunk: Uint8Array, isFinal: boolean): Promise<boolean> => {
        state.view.payload.set(chunk, 0);
        if (isFinal) {
          totalSent += chunk.byteLength;
          finished = true;
          this.finishOk(state, BigInt(totalSent), chunk.byteLength);
          return false;
        }
        const outcome = await this.sendFrameToGuest(
          state,
          frameSeq++,
          chunk.byteLength,
          false,
          signal,
        );
        if (outcome === "retracted") return false;
        totalSent += chunk.byteLength;
        return true;
      };

      try {
        await file.readFramed(
          totalRequested,
          LANE_PAYLOAD_BYTES,
          onChunk,
          isPread
            ? { offset: req.arg1, nonBlock: ofd.nonBlock, signal }
            : { nonBlock: ofd.nonBlock, signal },
        );
      } catch (err) {
        if (totalSent > 0 && !finished) {
          this.finishOk(state, BigInt(totalSent), 0);
          return;
        }
        throw err;
      }
      if (totalSent === 0 && !finished && signal.aborted) {
        throw new VfsErrnoError(Errno.EINTR, "Read cancelled before any bytes accepted");
      }
      if (!finished && this.canAdmit(state)) {
        this.finishOk(state, BigInt(totalSent), 0);
      }
    } finally {
      await ofd.unpinIo();
    }
  }

  private async readStreamOfd(
    state: AttachedLaneState,
    req: RequestSnapshot,
    ofd: CanonicalOfd,
    totalRequested: number,
    signal: AbortSignal,
  ): Promise<void> {
    const buf = new Uint8Array(Math.min(totalRequested, LANE_PAYLOAD_BYTES));
    if (req.opcode === VfsOpcode.PREAD) {
      throw new VfsErrnoError(Errno.EINVAL, "pread is not supported on stream descriptors");
    }
    const ioOpts = { nonBlock: ofd.nonBlock, signal };
    let n = 0;
    if (ofd.resource.kind === "pipe") n = await ofd.resource.end.read(buf, ioOpts);
    else if (ofd.resource.kind === "socket") n = await ofd.resource.socket.read(buf, ioOpts);
    if (n > 0) state.view.payload.set(buf.subarray(0, n), 0);
    if (this.canAdmit(state)) this.finishOk(state, BigInt(n), n);
  }

  private createWriteFramePuller(
    state: AttachedLaneState,
    firstSlice: Uint8Array,
    fallbackScratch: Uint8Array,
    totalExpected: number,
    signal: AbortSignal,
  ): {
    readonly pull: (dst?: Uint8Array) => Promise<Uint8Array | undefined>;
    readonly acceptedCount: () => number;
  } {
    let remaining = totalExpected;
    let firstChunk: Uint8Array | undefined = firstSlice;
    let frameSeq = 2;
    let acceptedFrames = 0;

    const pull = async (dst?: Uint8Array): Promise<Uint8Array | undefined> => {
      if (remaining <= 0) return undefined;
      if (firstChunk !== undefined) {
        const chunk = firstChunk;
        firstChunk = undefined;
        if (signal.aborted) return undefined;
        remaining -= chunk.byteLength;
        acceptedFrames++;
        return chunk;
      }
      if (signal.aborted) return undefined;
      const target = dst && dst.byteLength > 0 ? dst : fallbackScratch;
      const next = await this.requestNextFrameFromGuest(state, frameSeq++, signal, target);
      if (!next || next.byteLength === 0) return undefined;
      const take = Math.min(next.byteLength, remaining);
      remaining -= take;
      acceptedFrames++;
      return take === next.byteLength ? next : next.subarray(0, take);
    };

    return { pull, acceptedCount: () => acceptedFrames };
  }

  /**
   * Multi-frame regular write / pwrite (Spec §10.2–§10.3):
   * - Synchronously snapshots frame 1 directly into one reserved scratch buffer before any `await`,
   *   and copies continuation frames directly into the destination slice (zero duplicate 64 KiB
   *   copies, so a full 4 MiB write fits cleanly inside the 4 MiB budget and publishes ONCE!).
   * - Enters `file.writeFramed(...)` BEFORE pulling continuation frames so the OFD in-flight pin
   *   preserves accepted prefixes even if another lane closes the FD mid-write, while PTY/device
   *   writes stay on their direct streaming paths.
   */
  private async handleWrite(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    const entry = this.requireFdEntry(state.pid, Number(req.arg0), FD_RIGHT_WRITE);
    const totalExpected = Number(req.arg2);
    if (!Number.isSafeInteger(totalExpected) || totalExpected < 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid write byte count");
    }
    const ofd = entry.ofd;
    const append = req.opcode === VfsOpcode.APPEND_FD;
    if (append && ofd.resource.kind !== "vfs") {
      throw new VfsErrnoError(Errno.EINVAL, "append requires a VFS file descriptor");
    }
    if (totalExpected === 0 && !append) {
      this.finishOk(state, 0n, 0);
      return;
    }
    if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "Write interrupted before admission");

    ofd.pinIo();
    try {
      if (ofd.resource.kind !== "vfs") {
        await this.writeStreamOfd(state, req, ofd, totalExpected, signal);
        return;
      }
      await this.writeVfsOfd(state, req, ofd.resource.file, ofd.nonBlock, totalExpected, signal);
    } finally {
      await ofd.unpinIo();
    }
  }

  private async writeStreamOfd(
    state: AttachedLaneState,
    req: RequestSnapshot,
    ofd: CanonicalOfd,
    totalExpected: number,
    signal: AbortSignal,
  ): Promise<void> {
    const len = Math.min(totalExpected, req.frameLen, LANE_PAYLOAD_BYTES);
    const bytes = state.view.payload.slice(0, len);
    if (req.opcode === VfsOpcode.PWRITE) {
      throw new VfsErrnoError(Errno.EINVAL, "pwrite is not supported on stream descriptors");
    }
    const ioOpts = { nonBlock: ofd.nonBlock, signal };
    let written = 0;
    if (ofd.resource.kind === "pipe") written = await ofd.resource.end.write(bytes, ioOpts);
    else if (ofd.resource.kind === "socket") {
      written = await ofd.resource.socket.write(bytes, ioOpts);
    }
    if (this.canAdmit(state)) this.finishOk(state, BigInt(written), 0);
  }

  private async writeVfsOfd(
    state: AttachedLaneState,
    req: RequestSnapshot,
    file: VfsOpenFile,
    nonBlock: boolean,
    totalExpected: number,
    signal: AbortSignal,
  ): Promise<void> {
    const isPwrite = req.opcode === VfsOpcode.PWRITE;
    const append = req.opcode === VfsOpcode.APPEND_FD;
    if (append && totalExpected === 0) {
      this.finishAppend(state, 0, (await file.stat()).size);
      return;
    }
    const canStage = totalExpected <= this.scratchBudget.available();
    const scratchCharge = canStage ? totalExpected : Math.min(totalExpected, LANE_PAYLOAD_BYTES);

    this.scratchBudget.reserve(scratchCharge);
    try {
      const buf = new Uint8Array(scratchCharge);
      const firstLen = Math.min(totalExpected, req.frameLen, buf.byteLength);
      if (firstLen > 0) buf.set(state.view.payload.subarray(0, firstLen), 0);
      const puller = this.createWriteFramePuller(
        state,
        buf.subarray(0, firstLen),
        buf,
        totalExpected,
        signal,
      );
      let end = 0n;
      const writeOpts = {
        ...(isPwrite ? { offset: req.arg1 } : {}),
        ...(canStage ? { stageBuffer: buf } : {}),
        // O_APPEND-style append: EOF placement and the resulting offset chosen under one lock.
        ...(append ? { append, placed: (offset: bigint) => (end = offset) } : {}),
        nonBlock,
        signal,
      };
      const written = await file.writeFramed(puller.pull, writeOpts);
      if (written === 0 && puller.acceptedCount() === 0 && signal.aborted) {
        throw new VfsErrnoError(Errno.EINTR, "Write cancelled before accepting any bytes");
      }
      if (append) this.finishAppend(state, written, end);
      else if (this.canAdmit(state)) this.finishOk(state, BigInt(written), 0);
    } finally {
      this.scratchBudget.release(scratchCharge);
    }
  }

  /** Reply to an append with its byte count and the end offset in the first 8 payload bytes. */
  private finishAppend(state: AttachedLaneState, written: number, end: bigint): void {
    if (!this.canAdmit(state)) return;
    new DataView(state.view.payload.buffer, state.view.payload.byteOffset, 8).setBigUint64(
      0,
      end,
      true,
    );
    this.finishOk(state, BigInt(written), 8);
  }

  private async handleSeek(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const entry = this.requireFdEntry(state.pid, Number(req.arg0), FD_RIGHT_SEEK);
    const whence = (["start", "current", "end"] as const)[req.flags];
    if (!whence) throw new VfsErrnoError(Errno.EINVAL, "Invalid seek whence");
    if (entry.ofd.resource.kind !== "vfs") {
      throw new VfsErrnoError(Errno.EINVAL, "Descriptor does not support seek");
    }
    const ofd = entry.ofd;
    const file = entry.ofd.resource.file;
    ofd.pinIo();
    try {
      this.finishOk(state, await file.seek(req.arg1, whence), 0);
    } finally {
      await ofd.unpinIo();
    }
  }

  private async handleTruncatePath(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const file = await this.processTable.withCwdRef(state.pid, (cwd) =>
      this.engine.openPath(req.payload, { access: "write" }, req.caller, cwd),
    );
    try {
      await file.truncate(req.arg0);
    } finally {
      await file.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleFtruncate(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const entry = this.requireFdEntry(state.pid, Number(req.arg0), FD_RIGHT_WRITE);
    if (entry.ofd.resource.kind !== "vfs") {
      throw new VfsErrnoError(Errno.EINVAL, "Descriptor does not support ftruncate");
    }
    const ofd = entry.ofd;
    const file = entry.ofd.resource.file;
    ofd.pinIo();
    try {
      await file.truncate(req.arg1);
      this.finishOk(state, 0n, 0);
    } finally {
      await ofd.unpinIo();
    }
  }

  private async handleMkdir(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const res = await this.processTable.withCwdRef(state.pid, (cwd) =>
      this.engine.openParentRootForPath(req.payload, req.caller, cwd),
    );
    try {
      await res.parentRoot.mkdir(res.leaf, { mode: Number(req.arg0) & 0o7777 });
    } finally {
      await res.parentRoot.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleUnlink(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const res = await this.processTable.withCwdRef(state.pid, (cwd) =>
      this.engine.openParentRootForPath(req.payload, req.caller, cwd),
    );
    try {
      if (res.trailingSlash) throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash on unlink");
      if (!(await res.parentRoot.unlink(res.leaf))) {
        throw new VfsErrnoError(Errno.ENOENT, "Entry does not exist");
      }
    } finally {
      await res.parentRoot.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleRmdir(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const res = await this.processTable.withCwdRef(state.pid, (cwd) =>
      this.engine.openParentRootForPath(req.payload, req.caller, cwd),
    );
    try {
      await res.parentRoot.rmdir(res.leaf);
    } finally {
      await res.parentRoot.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async withDualParentRoots(
    pid: number,
    caller: CallerContext,
    fromBytes: Uint8Array,
    toBytes: Uint8Array,
    fn: (
      fromRes: Awaited<ReturnType<VfsEngine["openParentRootForPath"]>>,
      toRes: Awaited<ReturnType<VfsEngine["openParentRootForPath"]>>,
    ) => Promise<void>,
  ): Promise<void> {
    let fromRes: Awaited<ReturnType<VfsEngine["openParentRootForPath"]>> | undefined;
    let toRes: Awaited<ReturnType<VfsEngine["openParentRootForPath"]>> | undefined;
    let bodyErr: unknown;
    let hasBodyErr = false;
    try {
      await this.processTable.withCwdRef(pid, async (cwd) => {
        fromRes = await this.engine.openParentRootForPath(fromBytes, caller, cwd);
        toRes = await this.engine.openParentRootForPath(toBytes, caller, cwd);
      });
      if (fromRes!.mountId !== toRes!.mountId) {
        throw new VfsErrnoError(Errno.EXDEV, "Cross-mount");
      }
      await fn(fromRes!, toRes!);
    } catch (err) {
      hasBodyErr = true;
      bodyErr = err;
    }
    const closeResults = await Promise.allSettled([
      toRes ? toRes.parentRoot.close() : Promise.resolve(),
      fromRes ? fromRes.parentRoot.close() : Promise.resolve(),
    ]);
    if (hasBodyErr) throw bodyErr;
    const failedClose = closeResults.find((r) => r.status === "rejected");
    if (failedClose?.status === "rejected") throw failedClose.reason;
  }

  private async handleRename(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const split = req.payload.byteLength - req.auxLen;
    await this.withDualParentRoots(
      state.pid,
      req.caller,
      req.payload.subarray(0, split),
      req.payload.subarray(split),
      async (fromRes, toRes) => {
        await validateRenameTrailingSlash(fromRes, toRes);
        await toRes.parentRoot.renameFrom(fromRes.parentRoot, fromRes.leaf, toRes.leaf, {
          noReplace: (req.flags & RenameFlagBit.NOREPLACE) !== 0,
          exchange: (req.flags & RenameFlagBit.EXCHANGE) !== 0,
        });
      },
    );
    this.finishOk(state, 0n, 0);
  }

  private async handleLink(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const split = req.payload.byteLength - req.auxLen;
    await this.withDualParentRoots(
      state.pid,
      req.caller,
      req.payload.subarray(0, split),
      req.payload.subarray(split),
      async (srcRes, dstRes) => {
        if (srcRes.trailingSlash || dstRes.trailingSlash) {
          throw new VfsErrnoError(Errno.ENOTDIR, "Link path cannot end with slash");
        }
        await dstRes.parentRoot.linkFrom(srcRes.parentRoot, srcRes.leaf, dstRes.leaf);
      },
    );
    this.finishOk(state, 0n, 0);
  }

  private async handleSymlink(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const split = req.payload.byteLength - req.auxLen;
    const dstRes = await this.processTable.withCwdRef(state.pid, (cwd) =>
      this.engine.openParentRootForPath(req.payload.subarray(split), req.caller, cwd),
    );
    try {
      if (dstRes.trailingSlash) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Symlink path cannot end with slash");
      }
      await dstRes.parentRoot.symlink(req.payload.subarray(0, split), dstRes.leaf);
    } finally {
      await dstRes.parentRoot.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleReadlink(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const target = await this.processTable.withCwdRef(state.pid, (cwd) =>
      this.engine.readlinkPath(req.payload, req.caller, cwd),
    );
    if (target.byteLength > LANE_PAYLOAD_BYTES) {
      throw new VfsErrnoError(Errno.ERANGE, "Symlink target exceeds lane payload");
    }
    state.view.payload.set(target, 0);
    this.finishOk(state, BigInt(target.byteLength), target.byteLength);
  }

  private async handleChmod(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const res = await this.processTable.withCwdRef(state.pid, (cwd) =>
      this.engine.openParentRootForPath(req.payload, req.caller, cwd),
    );
    try {
      await res.parentRoot.chmod(res.leaf, Number(req.arg0) & 0o7777);
    } finally {
      await res.parentRoot.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleSetTimes(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const res = await this.processTable.withCwdRef(state.pid, (cwd) =>
      this.engine.openParentRootForPath(req.payload, req.caller, cwd),
    );
    try {
      await res.parentRoot.setTimes(
        res.leaf,
        { atimeNs: req.arg0, mtimeNs: req.arg1 },
        { follow: (req.flags & StatFlagBit.FOLLOW) !== 0 },
      );
    } finally {
      await res.parentRoot.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleSync(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const fd = Number(req.arg0);
    if (fd >= 0) {
      const { ofd, file } = this.requireVfsEntry(state.pid, fd, FD_RIGHT_SYNC);
      ofd.pinIo();
      try {
        await file.sync();
      } finally {
        await ofd.unpinIo();
      }
    } else {
      await this.engine.syncAll();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleFlock(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    const entry = this.requireFdEntry(state.pid, Number(req.arg0), FD_RIGHT_LOCK);
    if (entry.ofd.resource.kind !== "vfs") {
      throw new VfsErrnoError(Errno.EINVAL, "flock requires a VFS file descriptor");
    }
    const type = (["unlock", "shared", "exclusive"] as const)[Number(req.arg1)];
    if (!type) throw new VfsErrnoError(Errno.EINVAL, "Invalid flock mode");
    entry.ofd.pinIo();
    try {
      await entry.ofd.resource.file.lock(
        {
          style: "flock",
          type,
          wait: (req.flags & 1) === 0,
          signal,
        },
        { pid: state.pid, fdId: entry.slotId },
      );
      this.finishOk(state, 0n, 0);
    } finally {
      await entry.ofd.unpinIo();
    }
  }

  private async handleReaddir(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const root = await this.processTable.withCwdRef(state.pid, (cwd) =>
      this.engine.openRoot(req.payload, {}, req.caller, cwd),
    );
    try {
      const limit = Math.max(1, Math.min(256, Number(req.arg0) || 128));
      const all: DirectoryEntry[] = [];
      for await (const page of root.readdir(".", { pageEntries: limit })) {
        const room = limit - all.length;
        if (room <= 0) break;
        all.push(...(page.length > room ? page.slice(0, room) : page));
        if (all.length >= limit) break;
      }
      this.finishOk(state, BigInt(all.length), encodeDirectoryEntries(all, state.view.payload));
    } finally {
      await root.close();
    }
  }

  /**
   * Explicit fused readFile RPC (Spec §10.2 & frozen Phase 0 decision):
   * Validates explicit bounded `maxBytes` against transport ceiling and streams header + chunks
   * directly from ONE pinned revision into the 64 KiB lane payload (zero whole-file buffers).
   */
  private async handleReadFileFused(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "readFile interrupted");
    const maxBytes = Number(req.arg0);
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Fused readFile requires positive maxBytes");
    }
    if (maxBytes > this.maxFusedReadBytes) {
      throw new VfsErrnoError(
        Errno.ERANGE,
        `Fused readFile maxBytes (${maxBytes}) exceeds ceiling (${this.maxFusedReadBytes})`,
      );
    }

    // Account for BOTH the <= 64 KiB fallback snapshot AND the <= 64 KiB reply scratch buffer!
    const scratchCharge = 2 * Math.min(maxBytes, LANE_PAYLOAD_BYTES);
    this.scratchBudget.reserve(scratchCharge);
    try {
      const stream = await this.processTable.withCwdRef(state.pid, (cwd) =>
        this.engine.openFusedReadStream(req.payload, maxBytes, req.caller, cwd),
      );
      try {
        await this.streamFusedReply(state, stream, signal);
      } finally {
        await stream.close();
      }
    } finally {
      this.scratchBudget.release(scratchCharge);
    }
  }

  private async streamFusedReply(
    state: AttachedLaneState,
    stream: Awaited<ReturnType<VfsEngine["openFusedReadStream"]>>,
    signal: AbortSignal,
  ): Promise<void> {
    const headerBuf = new Uint8Array(1024);
    const headerLen = encodeEntryVersion(stream.version, headerBuf, 0);
    const fileTotal = Number(stream.size);
    const firstTake = Math.min(LANE_PAYLOAD_BYTES - headerLen, fileTotal);
    state.view.payload.set(headerBuf.subarray(0, headerLen), 0);
    let fileOff = 0;
    if (firstTake > 0) {
      const chunkBuf = new Uint8Array(firstTake);
      const n = await stream.readChunk(chunkBuf, 0n);
      state.view.payload.set(chunkBuf.subarray(0, n), headerLen);
      fileOff += n;
    }
    if (fileOff >= fileTotal) {
      this.finishOk(state, BigInt(fileOff), headerLen + fileOff);
      return;
    }
    let frameSeq = 1;
    const firstOutcome = await this.sendFrameToGuest(
      state,
      frameSeq++,
      headerLen + fileOff,
      false,
      signal,
    );
    if (firstOutcome !== "acked_continue") {
      if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "readFile interrupted");
      return;
    }
    const scratch = new Uint8Array(Math.min(LANE_PAYLOAD_BYTES, fileTotal - fileOff));
    while (fileOff < fileTotal) {
      if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "readFile interrupted");
      const want = Math.min(scratch.byteLength, fileTotal - fileOff);
      const n = await stream.readChunk(scratch.subarray(0, want), BigInt(fileOff));
      if (n === 0) break;
      state.view.payload.set(scratch.subarray(0, n), 0);
      fileOff += n;
      if (fileOff >= fileTotal) {
        this.finishOk(state, BigInt(fileOff), n);
        return;
      }
      const outcome = await this.sendFrameToGuest(state, frameSeq++, n, false, signal);
      if (outcome !== "acked_continue") {
        if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "readFile interrupted");
        return;
      }
    }
    this.finishOk(state, BigInt(fileOff), 0);
  }

  private async sendFrameToGuest(
    state: AttachedLaneState,
    frameSeq: number,
    frameLen: number,
    eof: boolean,
    signal?: AbortSignal,
  ): Promise<FrameSendOutcome> {
    if (!this.canAdmit(state)) return "retracted";
    const ctrl = state.view.ctrl;
    Atomics.store(ctrl, WORD_REPLY_INCARNATION, state.activeIncarnation);
    Atomics.store(ctrl, WORD_FRAME_SEQ, frameSeq);
    Atomics.store(ctrl, WORD_FRAME_LEN, frameLen);
    Atomics.store(ctrl, WORD_FRAME_EOF, eof ? 1 : 0);
    Atomics.store(ctrl, WORD_STATE, LaneState.FRAME_TO_GUEST);
    wakeLaneWaiters(ctrl);
    await this.waitForLaneTransition(state, LaneState.IN_PROGRESS, signal);
    if (!this.canAdmit(state) || Atomics.load(ctrl, WORD_OWNER_EPOCH) === 0) return "retracted";
    const cancelled = Boolean(signal?.aborted) || Atomics.load(ctrl, WORD_CANCEL) !== 0;
    if (cancelled) {
      state.cancelController?.abort();
      // Mutually exclusive arbitration against guest's ackReadFrame CAS(FRAME_TO_GUEST -> IN_PROGRESS):
      // If kernel wins CAS, guest never accepted this frame -> retracted (0 bytes counted).
      // If guest already moved state to IN_PROGRESS, guest accepted this frame -> acked_stop!
      const prev = Atomics.compareExchange(
        ctrl,
        WORD_STATE,
        LaneState.FRAME_TO_GUEST,
        LaneState.IN_PROGRESS,
      );
      if (prev === LaneState.FRAME_TO_GUEST || prev === LaneState.OWNER_LOST) return "retracted";
      this.assertGuestContinuationMatch(state, frameSeq);
      return "acked_stop";
    }
    this.assertGuestContinuationMatch(state, frameSeq);
    return "acked_continue";
  }

  private async requestNextFrameFromGuest(
    state: AttachedLaneState,
    frameSeq: number,
    signal: AbortSignal,
    dst: Uint8Array,
  ): Promise<Uint8Array | undefined> {
    if (!this.canAdmit(state) || signal.aborted) return undefined;
    const ctrl = state.view.ctrl;
    Atomics.store(ctrl, WORD_REPLY_INCARNATION, state.activeIncarnation);
    Atomics.store(ctrl, WORD_FRAME_SEQ, frameSeq);
    Atomics.store(ctrl, WORD_FRAME_LEN, 0);
    Atomics.store(ctrl, WORD_STATE, LaneState.FRAME_TO_GUEST);
    wakeLaneWaiters(ctrl);
    await this.waitForLaneTransition(state, LaneState.FRAME_FROM_GUEST, signal);
    if (!this.canAdmit(state) || Atomics.load(ctrl, WORD_OWNER_EPOCH) === 0) return undefined;
    // Mutually exclusive cancellation arbitration against guest's CAS(FRAME_TO_GUEST -> FRAME_FROM_GUEST):
    if (signal.aborted || Atomics.load(ctrl, WORD_CANCEL) !== 0) {
      state.cancelController?.abort();
      const prev = Atomics.compareExchange(
        ctrl,
        WORD_STATE,
        LaneState.FRAME_TO_GUEST,
        LaneState.IN_PROGRESS,
      );
      // Whether kernel won CAS (guest hasn't posted frame yet) or guest already posted frame,
      // do not accept further frames once cancelled; guest CAS cannot overwrite terminal DONE!
      if (prev === LaneState.FRAME_TO_GUEST || prev === LaneState.FRAME_FROM_GUEST) {
        Atomics.store(ctrl, WORD_STATE, LaneState.IN_PROGRESS);
      }
      return undefined;
    }
    this.assertGuestContinuationMatch(state, frameSeq);
    const len = Math.max(
      0,
      Math.min(LANE_PAYLOAD_BYTES, dst.byteLength, Atomics.load(ctrl, WORD_FRAME_LEN)),
    );
    if (len > 0) dst.set(state.view.payload.subarray(0, len), 0);
    Atomics.store(ctrl, WORD_STATE, LaneState.IN_PROGRESS);
    return dst.subarray(0, len);
  }

  private waitForLaneTransition(
    state: AttachedLaneState,
    expectedState: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const ctrl = state.view.ctrl;
    return new Promise<void>((resolve) => {
      state.frameExpectedState = expectedState;
      state.frameWaiter = resolve;
      const cur = Atomics.load(ctrl, WORD_STATE);
      if (
        cur === expectedState ||
        cur === LaneState.OWNER_LOST ||
        !this.canAdmit(state) ||
        signal?.aborted
      ) {
        state.frameWaiter = undefined;
        resolve();
      }
    });
  }

  private assertGuestContinuationMatch(state: AttachedLaneState, expectedFrameSeq: number): void {
    const ctrl = state.view.ctrl;
    const reqInc = Atomics.load(ctrl, WORD_REQUEST_INCARNATION);
    const guestSeq = Atomics.load(ctrl, WORD_GUEST_FRAME_SEQ);
    if (reqInc !== state.activeIncarnation || guestSeq !== expectedFrameSeq) {
      throw new VfsErrnoError(Errno.EINVAL, "Guest continuation incarnation or sequence mismatch");
    }
  }

  private finishOk(
    state: AttachedLaneState,
    resultVal: bigint,
    frameLen: number,
    replyFlags = 0,
    replyEpoch = 0,
  ): void {
    if (!this.canAdmit(state)) return;
    const ctrl = state.view.ctrl;
    const inc = state.activeIncarnation;
    // Clear cancelController BEFORE publishing DONE so a late signal cannot cancel the next request.
    state.cancelController = undefined;
    state.frameWaiter = undefined;
    Atomics.store(ctrl, WORD_REPLY_INCARNATION, inc);
    storeI64(ctrl, WORD_RES_LO, WORD_RES_HI, resultVal);
    Atomics.store(ctrl, WORD_FRAME_LEN, frameLen);
    Atomics.store(ctrl, WORD_FRAME_EOF, 1);
    Atomics.store(ctrl, WORD_REPLY_FLAGS, replyFlags);
    Atomics.store(ctrl, WORD_REPLY_EPOCH, replyEpoch);
    Atomics.store(ctrl, WORD_ERRNO, 0);
    Atomics.store(ctrl, WORD_STATE, LaneState.DONE);
    wakeLaneWaiters(ctrl);
  }

  private finishError(
    state: AttachedLaneState,
    errno: number,
    replyFlags = 0,
    replyEpoch = 0,
  ): void {
    if (!this.canAdmit(state)) return;
    const ctrl = state.view.ctrl;
    const inc = state.activeIncarnation;
    state.cancelController = undefined;
    state.frameWaiter = undefined;
    Atomics.store(ctrl, WORD_REPLY_INCARNATION, inc);
    Atomics.store(ctrl, WORD_FRAME_LEN, 0);
    Atomics.store(ctrl, WORD_FRAME_EOF, 1);
    Atomics.store(ctrl, WORD_REPLY_FLAGS, replyFlags);
    Atomics.store(ctrl, WORD_REPLY_EPOCH, replyEpoch);
    Atomics.store(ctrl, WORD_ERRNO, errno === ERRNO_OWNER_LOST ? ERRNO_OWNER_LOST : errno);
    Atomics.store(ctrl, WORD_STATE, LaneState.DONE);
    wakeLaneWaiters(ctrl);
  }

  private ensureProcess(caller: CallerContext): ReturnType<KernelProcessTable["ensureProcess"]> {
    const existing = this.processTable.getProcess(caller.pid);
    if (existing) {
      const next = cloneCaller(caller);
      if (!callersEqual(existing.caller, next)) {
        this.processTable.setCaller(caller.pid, next);
        this.supervisor.bumpNamespaceEpoch();
      }
      return existing;
    }
    return this.processTable.ensureProcess(cloneCaller(caller));
  }

  private getProcessCaller(pid: number, expectedGeneration: bigint): CallerContext {
    const proc = this.processTable.requireProcess(pid, expectedGeneration);
    return cloneCaller(proc.caller);
  }

  private installVfsFile(
    pid: number,
    file: VfsOpenFile,
    opts?: { readonly cloexec?: boolean; readonly nonBlock?: boolean; readonly rights?: bigint },
  ): number {
    if (this.closed || this.terminated) {
      throw new VfsErrnoError(Errno.EIO, "Kernel dispatcher terminated");
    }
    const proc = this.processTable.getProcess(pid);
    if (!proc) throw new VfsErrnoError(Errno.EBADF, `Process ${pid} is not active`);
    const ofd = new CanonicalOfd(
      { kind: "vfs", file },
      { label: `vfs:${file.mountId}:${file.inode}`, nonBlock: Boolean(opts?.nonBlock) },
    );
    return proc.fds.install(ofd, {
      minFd: 0,
      cloexec: Boolean(opts?.cloexec),
      ...(opts?.rights !== undefined ? { rights: opts.rights } : {}),
    });
  }

  private requireFdEntry(pid: number, fd: number, requiredRight?: bigint): ProcessFdEntry {
    const proc = this.processTable.getProcess(pid);
    if (!proc) throw new VfsErrnoError(Errno.EBADF, "Process has exited");
    return proc.fds.require(fd, requiredRight);
  }

  private requireVfsEntry(
    pid: number,
    fd: number,
    requiredRight?: bigint,
  ): { readonly ofd: CanonicalOfd; readonly file: VfsOpenFile } {
    const entry = this.requireFdEntry(pid, fd, requiredRight);
    if (entry.ofd.resource.kind !== "vfs") {
      throw new VfsErrnoError(Errno.EINVAL, `Descriptor ${fd} is not a VFS file`);
    }
    return { ofd: entry.ofd, file: entry.ofd.resource.file };
  }
}

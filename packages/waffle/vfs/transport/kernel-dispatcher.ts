import { type AuthorityServer, serveAuthorityFrame } from "./authority-lane.js";
import { KickFlag, atomicsWaitAsync } from "../../proc/intrinsics/host.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js";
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
  type EnterForkChildResult,
  type ProcessFdEntry,
  type ProcessFdTable,
} from "../kernel/index.js";
import { SharedSlotTableWriter, type PinWordRegistry } from "../kernel/slot-table.js";
import type { VfsOpenFile } from "../ofd.js";
import { LockStyle } from "../locks.js";
import { ROOT_CALLER, type CallerContext, type PathStat } from "../types.js";
import { encodeEntryVersion, encodePathStat } from "./codec.js";
import {
  ScratchByteBudget,
  callersEqual,
  cloneCaller,
  idleLane,
  interruptRequest,
  isValidRequestIncarnation,
  resetLaneControlForAttach,
  snapshotArgs,
  type AttachedLaneState,
  type RequestSnapshot,
} from "./dispatcher-state.js";
import { createPhase2HostAdapter, dispatchPhase2Op } from "./kernel-ops-p2.js";
import { serveEndpointIo, type EndpointRelayServer } from "./kernel-ops-relay.js";
import { encodeSlotDescription } from "./slot-description.js";
import { dispatchPhase3Op } from "./kernel-ops-p3.js";
import { dispatchWasiOp } from "./kernel-ops-wasi.js";
import { WasiExtRegistry, dispatchWasiExtOp } from "./kernel-ops-wasi-ext.js";
import {
  AuthorityOpcode,
  CloseFlag,
  DoorbellState,
  ERRNO_NONE,
  ERRNO_OWNER_LOST,
  FRAME_LEN_NONE,
  FrameEof,
  FtruncateFlagBit,
  LANE_PAYLOAD_BYTES,
  LaneCancel,
  LaneState,
  MAX_FRAMED_WRITE_BYTES,
  MAX_FUSED_READ_BYTES,
  NAMESPACE_EPOCH_DISABLED,
  OWNER_EPOCH_NONE,
  ReplyFlagBit,
  VfsOpcode,
  WORD_ATTACH_GENERATION,
  WORD_CANCEL,
  WORD_DOORBELL_SEQ,
  WORD_DOORBELL_STATE,
  WORD_ERRNO,
  WORD_FRAME_EOF,
  WORD_FRAME_LEN,
  WORD_FRAME_SEQ,
  WORD_GUEST_FRAME_SEQ,
  WORD_KICK_ARMED,
  WORD_NAMESPACE_EPOCH,
  WORD_OWNER_EPOCH,
  WORD_PIN_DESC_ID,
  WORD_REPLY_EPOCH,
  WORD_REPLY_FLAGS,
  WORD_REPLY_INCARNATION,
  WORD_REQUEST_INCARNATION,
  WORD_RES_HI,
  WORD_RES_LO,
  WORD_STATE,
  WORD_WATCH_KICK_ARMED,
  compareAttachGeneration,
  maxAttachGeneration,
  nextAttachGeneration,
  storeI64,
  wakeLaneWaiters,
  wakeWatchWaiters,
  nativeLaneWordWait,
  type LaneView,
  type LaneWordWait,
} from "./lane-layout.js";
import type { LaneSupervisor } from "./supervisor.js";
import { NodeKinds } from "../../core/node-kinds.js";
import { OfdResourceKind, type CanonicalOfdResource } from "../kernel/ofd.js";
import type { PipeRingRelease } from "../kernel/pipe-ring-holds.js";
import { ReleaseHandover } from "./release-handover.js";

export interface KernelDispatcherOptions {
  readonly maxFusedReadBytes?: number;
  readonly maxFramedWriteBytes?: number;
  readonly processTable?: KernelProcessTable;
  readonly pinRegistry?: PinWordRegistry;
  /** Use Atomics.waitAsync on WORD_DOORBELL_STATE for low-latency Worker wakeups (with MessagePort fallback). */
  readonly useWaitAsyncDoorbell?: boolean;
  /** Backstop recheck interval for waitAsync doorbells; `null` disables the timer for tests. */
  readonly doorbellRecheckMs?: number | null;
  /**
   * Arms a waiter on `WORD_DOORBELL_STATE` while it is IDLE. The default is native
   * `Atomics.waitAsync` with the `doorbellRecheckMs` backstop.
   */
  readonly doorbellWait?: LaneWordWait;
  /** Called when a watch fires on a lane with `WORD_WATCH_KICK_ARMED` set (mixed-poll wake bridge). */
  readonly onWatchWake?: (laneId: number) => void;
  /** The endpoint relay `ENDPOINT_IO` uses, loaded on first use; without it the opcode is refused. */
  readonly relayEndpoints?: () => Promise<EndpointRelayServer>;
}

export interface AttachLaneOptions {
  /** Kernel-owned authenticated caller credentials (including supplementary groups). */
  readonly caller?: CallerContext;
  /** Monotonic attachment generation acknowledged in `WORD_ATTACH_GENERATION` once active. */
  readonly generation?: number | undefined;
  /** Context shared descriptor slot table to attach and hydrate before acknowledging attach. */
  readonly slotTable?: SharedArrayBuffer | undefined;
  /** Per-Worker 4-byte park word woken on replies, frames, watches, and owner loss. */
  readonly park?: SharedArrayBuffer | undefined;
}

/** No kernel record has this context, so a context exit never retires an authority lane. */
const AUTHORITY_CONTEXT = -1;
/** Longest idle doorbell park before the kernel rechecks a lane, should a wake be lost. */
export const DOORBELL_RECHECK_MS = 250;

type FrameSendOutcome = "acked_continue" | "acked_stop" | "retracted";

/** The inode a description stats as: its file, or a FIFO end's FIFO, which its node retains. */
function statedFile(resource: CanonicalOfdResource): VfsOpenFile | undefined {
  if (resource.kind === OfdResourceKind.VFS) return resource.file;
  if (resource.kind === OfdResourceKind.PIPE_END) return resource.fifo?.node.inode;
  return undefined;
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
  /** Replacement attachments waiting for an earlier attachment's task on the same lane to settle. */
  private readonly pendingAttach = new Map<number, AttachedLaneState>();
  /** Settling barrier for retired in-flight tasks per lane id; joined by re-attach and detach. */
  private readonly retiring = new Map<number, Promise<void>>();
  private readonly handover = new ReleaseHandover();
  /** Requests still running on lanes a context's exit retired, by context; each leaves as it settles. */
  private readonly exitingTasks = new Map<number, Set<Promise<void>>>();
  /** Pin-word registrations kept alive across logical revocation until stop/quiescence/exit (I1). */
  private readonly retainedPins = new Map<
    number,
    { readonly context: number; readonly processGeneration: bigint; readonly unsub: () => void }
  >();
  private readonly inFlightPromises = new Set<Promise<void>>();
  private readonly maxFusedReadBytes: number;
  private readonly scratchBudget: ScratchByteBudget;
  private readonly unsubNamespace: () => void;
  private readonly unsubTerminate: () => void;
  private readonly unsubLaneRelease: () => void;
  private readonly unsubProcessExit: () => void;
  private readonly wasiExt: WasiExtRegistry;
  private readonly pinRegistry: PinWordRegistry | undefined;
  private readonly useWaitAsyncDoorbell: boolean;
  private readonly doorbellWait: LaneWordWait;
  private readonly onWatchWake: ((laneId: number) => void) | undefined;
  private readonly relayEndpoints: (() => Promise<EndpointRelayServer>) | undefined;
  private closed = false;
  private terminated = false;
  private admissionSealed = false;

  constructor(
    private readonly engine: VfsEngine,
    private readonly supervisor: LaneSupervisor,
    options: KernelDispatcherOptions = {},
  ) {
    this.pinRegistry = options.pinRegistry;
    this.onWatchWake = options.onWatchWake;
    this.relayEndpoints = options.relayEndpoints;
    this.doorbellWait =
      options.doorbellWait ??
      nativeLaneWordWait(
        options.doorbellRecheckMs === undefined ? DOORBELL_RECHECK_MS : options.doorbellRecheckMs,
      );
    this.wasiExt = new WasiExtRegistry((ctrl) => this.handleWatchNotify(ctrl));
    this.processTable =
      options.processTable ??
      new KernelProcessTable(
        engine,
        this.pinRegistry ? { pinRegistry: this.pinRegistry } : undefined,
      );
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
    this.unsubLaneRelease = this.supervisor.onLaneReleased((laneId, clearPin) => {
      this.detachLane(laneId, { releasePin: clearPin });
    });
    this.unsubProcessExit = this.processTable.onProcessExit((context, generation) => {
      this.wasiExt.closeProcessWatches(context);
      this.releaseRetainedPinsForProcess(context, generation);
      const lanes = Array.from(this.attached.values()).concat(
        Array.from(this.pendingAttach.values()),
      );
      for (const state of lanes) {
        const matchesActive = state.context === context && state.processGeneration === generation;
        const matchesBase = state.baseContext === context && state.baseGeneration === generation;
        if (!matchesActive && !matchesBase) continue;
        this.retireLaneState(state, true, true);
        // An exited process keeps no lane registration: its budget slot returns at once.
        this.supervisor.releaseLane(state.view.laneId, { clearPin: true });
      }
    });
  }

  /**
   * Attach an admitted lane bound to a kernel-owned process incarnation and doorbell port.
   * Attaching a lane id again retires the previous attachment, interrupts and joins any
   * in-flight request on that lane, and only then activates the replacement and acknowledges
   * `WORD_ATTACH_GENERATION`. A lane carries one guest client at a time, and old and new
   * clients share its memory, so the previous client must be gone before re-attaching.
   */
  hasAttachedLaneForContext(context: number): boolean {
    for (const state of this.attached.values()) {
      if (state.context === context || state.baseContext === context) return true;
    }
    for (const state of this.pendingAttach.values()) {
      if (state.context === context || state.baseContext === context) return true;
    }
    return false;
  }

  private hasOtherLaneForContext(context: number, laneId: number): boolean {
    for (const state of this.attached.values()) {
      if (state.context === context && state.view.laneId !== laneId && !state.detached) return true;
    }
    for (const state of this.pendingAttach.values()) {
      if (state.context === context && state.view.laneId !== laneId) return true;
    }
    return false;
  }

  attachLane(view: LaneView, port: MessagePort, options: AttachLaneOptions = {}): void {
    void this.beginAttachLane(view, port, options);
  }

  /**
   * Attach `view`, retiring and joining any earlier attachment's in-flight request before
   * activating `port` and acknowledging `WORD_ATTACH_GENERATION`. Returns `false` if this
   * handoff was superseded, detached or closed before activation.
   */
  attachLaneSettled(
    view: LaneView,
    port: MessagePort,
    options: AttachLaneOptions = {},
  ): Promise<boolean> {
    return this.beginAttachLane(view, port, options);
  }

  private beginAttachLane(
    view: LaneView,
    port: MessagePort,
    options: AttachLaneOptions,
  ): Promise<boolean> {
    if (this.closed || this.terminated || this.supervisor.isTerminated) {
      throw new VfsErrnoError(Errno.EIO, "Kernel dispatcher is closed");
    }
    const slotWriter = options.slotTable ? new SharedSlotTableWriter(options.slotTable) : undefined;
    const caller = cloneCaller(options.caller ?? ROOT_CALLER);
    const proc = this.ensureProcess(caller, view.laneId);
    if (slotWriter) proc.fds.attachSlotTable(slotWriter);
    const previous = this.attached.get(view.laneId);
    const pending = this.pendingAttach.get(view.laneId);
    const hadPrevious = previous !== undefined || pending !== undefined;
    // The guest keeps the lane: retire only the old port, waiter and thread-cancel hook.
    if (previous) this.retireLaneState(previous, false, true);
    if (pending) this.retireLaneState(pending, false, true);
    this.releaseRetainedPin(view.laneId);
    const attachGeneration =
      options.generation !== undefined && (options.generation | 0) !== 0
        ? options.generation | 0
        : nextAttachGeneration(
            maxAttachGeneration(
              maxAttachGeneration(
                Atomics.load(view.ctrl, WORD_ATTACH_GENERATION),
                previous?.attachGeneration ?? 0,
              ),
              pending?.attachGeneration ?? 0,
            ),
          );
    const park = options.park ? new Int32Array(options.park) : undefined;
    const state = idleLane(
      view,
      port,
      undefined,
      caller.contextKey,
      proc.incarnation,
      proc.contextKey,
      attachGeneration,
      park,
    );
    const retiring = this.retiring.get(view.laneId);
    if (!retiring) {
      this.activateLane(state, hadPrevious || options.generation !== undefined);
      return Promise.resolve(true);
    }
    this.pendingAttach.set(view.laneId, state);
    return this.finishPendingAttach(state, retiring);
  }

  private async finishPendingAttach(
    state: AttachedLaneState,
    retiring: Promise<void>,
  ): Promise<boolean> {
    await retiring;
    if (state.detached || this.pendingAttach.get(state.view.laneId) !== state) return false;
    this.pendingAttach.delete(state.view.laneId);
    if (!this.canAdmit(state)) {
      this.retireLaneState(state, true);
      return false;
    }
    try {
      this.activateLane(state, true);
    } catch (err) {
      state.detached = true;
      if (state.port) {
        state.port.onmessage = null;
        state.port.close();
      }
      throw err;
    }
    return true;
  }

  private activateLane(state: AttachedLaneState, resetLane: boolean): void {
    const ctrl = state.view.ctrl;
    if (resetLane) resetLaneControlForAttach(ctrl);
    let unsubPin: (() => void) | undefined;
    if (state.authority === undefined && this.pinRegistry) {
      unsubPin = this.pinRegistry.register(state.view.laneId, ctrl, WORD_PIN_DESC_ID);
    }
    try {
      state.unsubCancel = this.processTable.registerThreadCancel(
        state.context,
        state.view.laneId,
        () => {
          if (!state.active || state.cancelController === undefined) return;
          if (Atomics.load(ctrl, WORD_REQUEST_INCARNATION) !== state.activeIncarnation) return;
          Atomics.store(ctrl, WORD_CANCEL, LaneCancel.REQUESTED);
          interruptRequest(state);
        },
      );
    } catch (err) {
      unsubPin?.();
      throw err;
    }
    state.unsubPin = unsubPin;
    this.attached.set(state.view.laneId, state);
    if (state.port) {
      state.port.onmessage = () => {
        this.onDoorbell(state);
      };
    }
    let needsDrain = Atomics.load(ctrl, WORD_STATE) === LaneState.REQUEST_READY;
    if (!needsDrain) {
      if (state.port) Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.ARMED);
      if (Atomics.load(ctrl, WORD_STATE) === LaneState.REQUEST_READY) {
        Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.DISARMED);
        needsDrain = true;
      } else if (this.waitsAsync(state) && !this.armWaitAsyncDoorbell(state)) {
        // A retired waiter or concurrent ring left the doorbell non-IDLE; drain it once.
        Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.DISARMED);
        needsDrain = true;
      }
    }
    if (
      state.attachGeneration !== 0 &&
      compareAttachGeneration(Atomics.load(ctrl, WORD_ATTACH_GENERATION), state.attachGeneration) <
        0
    ) {
      Atomics.store(ctrl, WORD_ATTACH_GENERATION, state.attachGeneration);
      wakeLaneWaiters(ctrl, state.park, state.port);
    }
    if (needsDrain) queueMicrotask(() => this.onDoorbell(state));
  }

  /**
   * Attach the process owner's authority lane. It is bound to no process and registers no
   * thread cancel; the page owns its lifecycle. It may make only the authority requests `serve`
   * answers, woken via its waitAsync doorbell and coalesced port kick.
   */
  attachAuthorityLane(view: LaneView, serve: AuthorityServer, port?: MessagePort): void {
    if (this.closed || this.terminated || this.supervisor.isTerminated) {
      throw new VfsErrnoError(Errno.EIO, "Kernel dispatcher is closed");
    }
    if (!atomicsWaitAsync && !port) {
      throw new VfsErrnoError(Errno.ENOTSUP, "Atomics.waitAsync is missing");
    }
    const state = idleLane(view, port, serve, AUTHORITY_CONTEXT, -1n, 0n);
    this.attached.set(view.laneId, state);
    if (port) {
      port.onmessage = () => {
        this.onDoorbell(state);
      };
    }
    this.startDoorbell(state);
  }

  /**
   * Validate single-threaded Phase 1 fork preconditions for `parentLaneId` before creating the
   * child context so a refusal leaves both process table and lane untouched (I7).
   */
  prepareForkEnter(parentLaneId: number): {
    readonly parentContext: number;
    readonly parentIncarnation: bigint;
  } {
    const state = this.attached.get(parentLaneId);
    if (!state || state.authority !== undefined || state.detached) {
      throw new VfsErrnoError(Errno.ESRCH, `Guest lane ${parentLaneId} is not active`);
    }
    if (state.active) {
      throw new VfsErrnoError(Errno.EBUSY, `Guest lane ${parentLaneId} has an active request`);
    }
    if (state.activeContextKey !== state.baseContextKey) {
      throw new VfsErrnoError(Errno.EAGAIN, `Guest lane ${parentLaneId} is already in child mode`);
    }
    let laneCount = 0;
    for (const candidate of this.attached.values()) {
      if (
        candidate.authority === undefined &&
        !candidate.detached &&
        candidate.context === state.context
      ) {
        laneCount++;
      }
    }
    if (laneCount > 1) {
      throw new VfsErrnoError(Errno.ENOSYS, "Phase 1 fork requires a single-threaded process");
    }
    return { parentContext: state.context, parentIncarnation: state.processGeneration };
  }

  /** Bind `parentLaneId` onto a newly created Phase 1 fork child context (I7). */
  bindLaneToForkChild(parentLaneId: number, child: EnterForkChildResult): void {
    const state = this.attached.get(parentLaneId);
    if (!state || state.authority !== undefined || state.detached) {
      throw new VfsErrnoError(Errno.ESRCH, `Guest lane ${parentLaneId} is not active`);
    }
    const ctrl = state.view.ctrl;
    const nextUnsub = this.processTable.registerThreadCancel(
      child.childContext,
      state.view.laneId,
      () => {
        if (!state.active || state.cancelController === undefined) return;
        if (Atomics.load(ctrl, WORD_REQUEST_INCARNATION) !== state.activeIncarnation) return;
        Atomics.store(ctrl, WORD_CANCEL, LaneCancel.REQUESTED);
        interruptRequest(state);
      },
    );
    state.unsubCancel?.();
    state.unsubCancel = nextUnsub;
    state.context = child.childContext;
    state.processGeneration = child.childIncarnation;
    state.activeContextKey = child.childContextKey;
  }

  /**
   * Rebind any active guest lane currently bound to `childContextKey` back to its parent context.
   * Guarded strictly by `activeContextKey === childContextKey` so a detached or rebound lane is
   * never clobbered.
   */
  rebindLaneFromForkChild(childContextKey: bigint, parentContextKey: bigint): void {
    for (const state of this.attached.values()) {
      if (
        state.authority !== undefined ||
        state.detached ||
        state.activeContextKey !== childContextKey
      ) {
        continue;
      }
      state.unsubCancel?.();
      state.unsubCancel = undefined;
      state.context = state.baseContext;
      state.processGeneration = state.baseGeneration;
      state.activeContextKey = parentContextKey;
      if (this.processTable.isIncarnationAlive(state.baseContext, state.baseGeneration)) {
        const ctrl = state.view.ctrl;
        state.unsubCancel = this.processTable.registerThreadCancel(
          state.baseContext,
          state.view.laneId,
          () => {
            if (!state.active || state.cancelController === undefined) return;
            if (Atomics.load(ctrl, WORD_REQUEST_INCARNATION) !== state.activeIncarnation) return;
            Atomics.store(ctrl, WORD_CANCEL, LaneCancel.REQUESTED);
            interruptRequest(state);
          },
        );
      }
    }
  }

  /**
   * A request published before the attach is served now; otherwise the doorbell is armed. An
   * arm that finds the doorbell already rung (a publication between the state read and the arm)
   * drains instead, as a re-arm does.
   */
  private startDoorbell(state: AttachedLaneState): void {
    const ctrl = state.view.ctrl;
    if (state.port) Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.ARMED);
    const published = Atomics.load(ctrl, WORD_STATE) === LaneState.REQUEST_READY;
    if (published || (this.waitsAsync(state) && !this.armWaitAsyncDoorbell(state))) {
      Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.DISARMED);
      queueMicrotask(() => this.onDoorbell(state));
    }
  }

  private waitsAsync(state: AttachedLaneState): boolean {
    return (
      atomicsWaitAsync !== undefined && (state.authority !== undefined || this.useWaitAsyncDoorbell)
    );
  }

  private handleWatchNotify(ctrl: Int32Array): void {
    let matched: AttachedLaneState | undefined;
    for (const candidate of this.attached.values()) {
      if (candidate.view.ctrl === ctrl) {
        matched = candidate;
        break;
      }
    }
    if (matched?.park) {
      Atomics.add(matched.park, 0, 1);
      Atomics.notify(matched.park, 0);
    }
    if (
      matched &&
      this.onWatchWake &&
      Atomics.compareExchange(ctrl, WORD_WATCH_KICK_ARMED, KickFlag.ARMED, KickFlag.DISARMED) ===
        KickFlag.ARMED
    ) {
      this.onWatchWake(matched.view.laneId);
    }
  }

  /** Detach a single lane, retiring its port and waking any blocked guest waiter. */
  detachLane(laneId: number, options?: { readonly releasePin?: boolean }): void {
    const releasePin = options?.releasePin ?? true;
    const state = this.attached.get(laneId);
    if (state) this.retireLaneState(state, true, releasePin);
    const pending = this.pendingAttach.get(laneId);
    if (pending) this.retireLaneState(pending, true, releasePin);
    if (releasePin) this.releaseRetainedPin(laneId);
  }

  /**
   * Release `laneId` and wait for every retired request on it, so an acknowledged detach
   * proves no earlier attachment can still write the lane or mutate kernel state.
   */
  async detachLaneSettled(
    laneId: number,
    options?: { readonly releasePin?: boolean },
  ): Promise<void> {
    const releasePin = options?.releasePin ?? true;
    this.supervisor.releaseLane(laneId, { clearPin: releasePin });
    this.detachLane(laneId, { releasePin });
    const retiring = this.retiring.get(laneId);
    if (retiring) await retiring;
  }

  /**
   * Wait for every request still running on a lane `context`'s exit retired. The exit interrupts
   * them, but one may still be writing its lane, so an exit acknowledgement waits for this.
   */
  async processExitSettled(context: number): Promise<void> {
    const tasks = this.exitingTasks.get(context);
    if (tasks) await Promise.allSettled(Array.from(tasks));
  }

  private joinOnExit(context: number, task: Promise<void>): void {
    const tasks = this.exitingTasks.get(context) ?? new Set<Promise<void>>();
    this.exitingTasks.set(context, tasks);
    tasks.add(task);
    const settled = () => {
      tasks.delete(task);
      if (!tasks.size && this.exitingTasks.get(context) === tasks)
        this.exitingTasks.delete(context);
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
    this.retireAllLanes(true);
    await this.wasiExt.closeAll().catch(() => {});
    await this.processTable.exitAll();
    await Promise.allSettled(Array.from(this.inFlightPromises));
  }

  private trackRetiringTask(laneId: number, task: Promise<void>): void {
    const clear = () => {
      if (this.retiring.get(laneId) === settled) this.retiring.delete(laneId);
    };
    const settled: Promise<void> = task.then(clear, clear);
    this.retiring.set(laneId, settled);
  }

  private retireAllLanes(wakeGuest: boolean): void {
    for (const state of Array.from(this.attached.values())) {
      this.retireLaneState(state, wakeGuest, true);
    }
    for (const state of Array.from(this.pendingAttach.values())) {
      this.retireLaneState(state, wakeGuest, true);
    }
    for (const laneId of Array.from(this.retainedPins.keys())) {
      this.releaseRetainedPin(laneId);
    }
  }

  private releaseRetainedPin(laneId: number): void {
    const entry = this.retainedPins.get(laneId);
    if (!entry) return;
    this.retainedPins.delete(laneId);
    entry.unsub();
  }

  private releaseRetainedPinsForProcess(context: number, processGeneration: bigint): void {
    for (const [laneId, entry] of Array.from(this.retainedPins.entries())) {
      if (entry.context !== context || entry.processGeneration !== processGeneration) continue;
      this.retainedPins.delete(laneId);
      entry.unsub();
    }
  }

  private retireLaneState(state: AttachedLaneState, wakeGuest: boolean, releasePin = true): void {
    // However the lane left, its context's exit, lane re-attach and detach wait for its active request.
    if (state.activeTask) {
      this.joinOnExit(state.context, state.activeTask);
      if (state.baseContext !== state.context) this.joinOnExit(state.baseContext, state.activeTask);
      this.trackRetiringTask(state.view.laneId, state.activeTask);
    }
    state.detached = true;
    if (this.attached.get(state.view.laneId) === state) this.attached.delete(state.view.laneId);
    if (this.pendingAttach.get(state.view.laneId) === state) {
      this.pendingAttach.delete(state.view.laneId);
    }
    if (state.unsubPin) {
      const unsubPin = state.unsubPin;
      state.unsubPin = undefined;
      if (releasePin) {
        unsubPin();
      } else {
        this.retainedPins.set(state.view.laneId, {
          context: state.context,
          processGeneration: state.processGeneration,
          unsub: unsubPin,
        });
      }
    }
    state.unsubCancel?.();
    state.unsubCancel = undefined;
    interruptRequest(state);
    const ctrl = state.view.ctrl;
    Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.DISARMED);
    if (state.waitAsyncArmed) {
      Atomics.store(ctrl, WORD_DOORBELL_STATE, DoorbellState.SCHEDULED);
      Atomics.notify(ctrl, WORD_DOORBELL_STATE, 1);
    }
    if (state.port) state.port.onmessage = null;
    // A detach or a re-attach both end this attachment, whose client never collects its last
    // reply again: take back the releases it did not claim.
    this.handover.reclaim(state.view.laneId);
    if (wakeGuest) {
      Atomics.store(ctrl, WORD_NAMESPACE_EPOCH, NAMESPACE_EPOCH_DISABLED);
      Atomics.store(ctrl, WORD_OWNER_EPOCH, OWNER_EPOCH_NONE);
      Atomics.store(ctrl, WORD_ERRNO, ERRNO_OWNER_LOST);
      Atomics.store(ctrl, WORD_STATE, LaneState.OWNER_LOST);
      wakeLaneWaiters(ctrl, state.park, state.port);
      wakeWatchWaiters(ctrl, state.park);
      if (
        this.onWatchWake &&
        Atomics.compareExchange(ctrl, WORD_WATCH_KICK_ARMED, KickFlag.ARMED, KickFlag.DISARMED) ===
          KickFlag.ARMED
      ) {
        this.onWatchWake(state.view.laneId);
      }
    }
    state.port?.close();
  }

  private canAdmit(state: AttachedLaneState): boolean {
    return (
      !this.closed &&
      !this.terminated &&
      !this.supervisor.isTerminated &&
      !state.detached &&
      (state.authority !== undefined ||
        this.processTable.isIncarnationAlive(state.context, state.processGeneration))
    );
  }

  private onDoorbell(state: AttachedLaneState): void {
    if (!this.canAdmit(state)) return;
    const ctrl = state.view.ctrl;
    while (true) {
      Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.DISARMED);
      Atomics.store(ctrl, WORD_DOORBELL_STATE, DoorbellState.DRAINING);
      const seqBefore = Atomics.load(ctrl, WORD_DOORBELL_SEQ);
      this.serviceLaneWake(state);
      const prev = Atomics.compareExchange(
        ctrl,
        WORD_DOORBELL_STATE,
        DoorbellState.DRAINING,
        DoorbellState.IDLE,
      );
      if (prev !== DoorbellState.DRAINING) continue;
      if (this.laneNeedsAnotherPass(state)) continue;
      if (state.port) {
        Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.ARMED);
        if (
          Atomics.load(ctrl, WORD_DOORBELL_SEQ) !== seqBefore ||
          Atomics.load(ctrl, WORD_DOORBELL_STATE) !== DoorbellState.IDLE ||
          this.laneNeedsAnotherPass(state)
        ) {
          Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.DISARMED);
          continue;
        }
      }
      if (this.waitsAsync(state) && !this.armWaitAsyncDoorbell(state)) {
        Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.DISARMED);
        continue;
      }
      return;
    }
  }

  /**
   * Arms one waiter on IDLE; returns false if the doorbell already changed. Coalesced port kicks
   * (`WORD_KICK_ARMED`) carry wakeups even if WebKit drops a waitAsync notification; the optional
   * recheck timer stays as a defense-in-depth backstop when non-null.
   */
  private armWaitAsyncDoorbell(state: AttachedLaneState): boolean {
    if (state.waitAsyncArmed || !this.canAdmit(state)) return true;
    const res = this.doorbellWait(state.view.ctrl, WORD_DOORBELL_STATE, DoorbellState.IDLE);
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
    const cancelPending = Atomics.load(ctrl, WORD_CANCEL) !== LaneCancel.NONE;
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
    const cancelRequested = Atomics.load(ctrl, WORD_CANCEL) !== LaneCancel.NONE;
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
    // The lane releases what its last reply handed it before it publishes another request.
    this.handover.collected(state.view.laneId);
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
        : this.getProcessCaller(state.context, state.processGeneration);
      const req = snapshotArgs(state.view, caller);
      state.activeIncarnation = req.incarnation;
      if (!isValidRequestIncarnation(state, req.incarnation)) {
        this.finishError(state, Errno.EINVAL);
        return;
      }
      state.lastIncarnation = req.incarnation;
      const ac = new AbortController();
      state.cancelController = ac;
      if (Atomics.load(ctrl, WORD_CANCEL) !== LaneCancel.NONE) ac.abort();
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
    if (req.opcode >= AuthorityOpcode.SPAWN_FDS) {
      throw new VfsErrnoError(Errno.EBADF, "Only an authority lane may run authority opcodes");
    }
    if (req.grantRequirements.length > 0) {
      const fds = this.processTable.requireProcess(state.context).fds;
      for (const { fd, incarnation, right, anyOf } of req.grantRequirements) {
        fds.requireWasiRight(fd, incarnation, right, anyOf);
      }
    }
    switch (req.opcode) {
      case VfsOpcode.FSTAT:
        return this.handleFstat(state, req);
      case VfsOpcode.CLOSE:
        return this.handleClose(state, req);
      case VfsOpcode.DUP:
        return this.handleDup(state, req);
      // I/O binds its slot at entry, as `fdget` does: a sibling that closes and reuses the number
      // while the operation runs leaves it on the file it started with.
      case VfsOpcode.READ:
      case VfsOpcode.PREAD:
        return this.handleRead(state, req, signal, this.requireIoEntry(state, req, FD_RIGHT_READ));
      case VfsOpcode.WRITE:
      case VfsOpcode.PWRITE:
      case VfsOpcode.APPEND_FD:
        return this.handleWrite(
          state,
          req,
          signal,
          this.requireIoEntry(state, req, FD_RIGHT_WRITE),
        );
      case VfsOpcode.SEEK:
        return this.handleSeek(state, req);
      case VfsOpcode.FTRUNCATE:
        return this.handleFtruncate(state, req);
      case VfsOpcode.SYNC:
        return this.handleSync(state, req);
      case VfsOpcode.FLOCK:
        return this.handleFlock(state, req, signal);
      case VfsOpcode.READ_FILE_FUSED:
        return this.handleReadFileFused(state, req, signal);
      case VfsOpcode.ENDPOINT_IO:
        return this.handleEndpointIo(state, req);
      default: {
        const host = createPhase2HostAdapter(
          state.view,
          this.engine,
          this.processTable,
          () => this.canAdmit(state),
          (res, len, replyFlags, replyEpoch) =>
            this.finishOk(state, res, len, replyFlags, replyEpoch),
          (res, len, releases) => this.finishReleasing(state, res, len, releases),
          (errno, replyFlags, replyEpoch) => this.finishError(state, errno, replyFlags, replyEpoch),
          () => this.supervisor.currentNamespaceEpoch,
          () => this.supervisor.bumpNamespaceEpoch(),
        );
        const handled =
          (await dispatchPhase2Op(host, state.context, req, signal)) ||
          (await dispatchPhase3Op(host, state.context, req, signal)) ||
          (await dispatchWasiOp(host, state.context, req)) ||
          (await dispatchWasiExtOp(host, this.wasiExt, state.view.ctrl, state.context, req));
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
    const { res, replyBytes } = await serveAuthorityFrame(serve, req, reply, state.view.payload);
    this.finishOk(state, res, replyBytes);
  }

  private async handleFstat(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const entry = this.requireFdEntry(state.context, Number(req.arg0), FD_RIGHT_STAT);
    const file = statedFile(entry.ofd.resource);
    if (file === undefined) {
      const kind: PathStat["kind"] =
        entry.ofd.resource.kind === OfdResourceKind.SOCKET_END ? NodeKinds.SOCKET : NodeKinds.FIFO;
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
      const istat = await file.stat();
      if (!this.canAdmit(state)) return;
      const stat: PathStat = { ...istat, version: { ...istat.version, entry: "" } };
      this.finishOk(state, 0n, encodePathStat(stat, state.view.payload));
    } finally {
      await entry.ofd.unpinIo();
    }
  }

  private handleClose(state: AttachedLaneState, req: RequestSnapshot): void {
    const fd = Number(req.arg0);
    const expectedIncarnation = req.arg1 !== 0n ? Number(req.arg1) : undefined;
    const proc = this.processTable.requireProcess(state.context);
    const release = proc.fds.releasing((req.flags & CloseFlag.HELD) !== 0, () =>
      proc.fds.close(fd, expectedIncarnation),
    );
    this.finishReleasing(state, 0n, 0, release ? [release] : []);
  }

  private async handleEndpointIo(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const fds = this.processTable.requireProcess(state.context).fds;
    const reply = await serveEndpointIo(
      fds,
      this.relayEndpoints,
      req,
      req.payload,
      state.view.payload,
    );
    this.finishOk(state, reply.res, reply.replyBytes);
  }

  private async handleDup(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const proc = this.processTable.requireProcess(state.context);
    const cloexec = (req.flags & 1) !== 0;
    const hasAttenuate = (req.flags & 2) !== 0;
    const expectedSrcIncarnation = req.arg1 !== 0n ? Number(req.arg1) : undefined;
    const attenuateWasiBase = hasAttenuate ? req.arg2 : undefined;
    const newFd = proc.fds.dup(Number(BigInt.asUintN(32, req.arg0)), {
      minFd: Number(BigInt.asUintN(32, req.arg0 >> 32n)),
      cloexec,
      expectedSrcIncarnation,
      attenuateWasiBase,
    });
    // The reply carries the new slot's exact grant, so the guest binds it without a second call.
    this.finishOk(
      state,
      BigInt(newFd),
      encodeSlotDescription(proc.fds.describe(newFd), state.view.payload),
    );
  }

  /**
   * Multi-frame regular read / pread holding one OFD cursor lock and one captured revision
   * across all frames (no interleaved offsets or torn revisions across lanes).
   */
  private async handleRead(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
    entry: ProcessFdEntry,
  ): Promise<void> {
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
    if (ofd.resource.kind !== OfdResourceKind.VFS) {
      if (req.opcode === VfsOpcode.PREAD) {
        throw new VfsErrnoError(Errno.EINVAL, "pread is not supported on stream descriptors");
      }
      if (this.canAdmit(state)) this.finishOk(state, 0n, 0);
      return;
    }

    ofd.pinIo();
    try {
      const file = ofd.resource.file;
      let frameSeq = 1;
      let totalSent = 0;
      let finished = false;
      const isPread = req.opcode === VfsOpcode.PREAD;
      const onChunk = async (chunk: Uint8Array, isFinal: boolean): Promise<boolean> => {
        if (!this.canAdmit(state)) return false;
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
    entry: ProcessFdEntry,
  ): Promise<void> {
    const totalExpected = Number(req.arg2);
    if (!Number.isSafeInteger(totalExpected) || totalExpected < 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid write byte count");
    }
    const ofd = entry.ofd;
    const append = req.opcode === VfsOpcode.APPEND_FD;
    if (append && ofd.resource.kind !== OfdResourceKind.VFS) {
      throw new VfsErrnoError(Errno.EINVAL, "append requires a VFS file descriptor");
    }
    if (totalExpected === 0 && !append) {
      this.finishOk(state, 0n, 0);
      return;
    }
    if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "Write interrupted before admission");

    if (ofd.resource.kind !== OfdResourceKind.VFS) {
      if (req.opcode === VfsOpcode.PWRITE) {
        throw new VfsErrnoError(Errno.EINVAL, "pwrite is not supported on stream descriptors");
      }
      if (this.canAdmit(state)) this.finishOk(state, 0n, 0);
      return;
    }

    ofd.pinIo();
    try {
      await this.writeVfsOfd(state, req, ofd.resource.file, ofd.nonBlock, totalExpected, signal);
    } finally {
      await ofd.unpinIo();
    }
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
    const entry = this.requireFdEntry(state.context, Number(req.arg0), FD_RIGHT_SEEK);
    const whence = (["start", "current", "end"] as const)[req.flags];
    if (!whence) throw new VfsErrnoError(Errno.EINVAL, "Invalid seek whence");
    if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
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

  private async handleFtruncate(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const entry = this.requireFdEntry(state.context, Number(req.arg0), FD_RIGHT_WRITE);
    if ((req.flags & ~FtruncateFlagBit.GROW_ONLY) !== 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid ftruncate flags");
    }
    if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
      throw new VfsErrnoError(Errno.EINVAL, "Descriptor does not support ftruncate");
    }
    const ofd = entry.ofd;
    const file = entry.ofd.resource.file;
    const growOnly = (req.flags & FtruncateFlagBit.GROW_ONLY) !== 0;
    ofd.pinIo();
    try {
      await file.truncate(req.arg1, growOnly ? { growOnly: true } : undefined);
      this.finishOk(state, 0n, 0);
    } finally {
      await ofd.unpinIo();
    }
  }

  private async handleSync(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const fd = Number(req.arg0);
    if (fd >= 0) {
      const { ofd, file } = this.requireVfsEntry(state.context, fd, FD_RIGHT_SYNC);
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
    const fds = this.requireFds(state.context);
    const entry = fds.require(Number(req.arg0), FD_RIGHT_LOCK);
    if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
      throw new VfsErrnoError(Errno.EINVAL, "flock requires a VFS file descriptor");
    }
    const type = (["unlock", "shared", "exclusive"] as const)[Number(req.arg1)];
    if (!type) throw new VfsErrnoError(Errno.EINVAL, "Invalid flock mode");
    entry.ofd.pinIo();
    try {
      await entry.ofd.resource.file.lock(
        {
          style: LockStyle.FLOCK,
          type,
          wait: (req.flags & 1) === 0,
          signal,
        },
        // A flock belongs to its open file description; its waiter belongs to the context's
        // lock owner, so that owner's exit cancels it and no other task's does.
        { pid: fds.lockOwnerPid, fdId: entry.slotId },
      );
      this.finishOk(state, 0n, 0);
    } finally {
      await entry.ofd.unpinIo();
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
      const stream = await this.processTable.withCwdRef(state.context, (cwd) =>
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
    if (!this.canAdmit(state)) return;
    state.view.payload.set(headerBuf.subarray(0, headerLen), 0);
    let fileOff = 0;
    if (firstTake > 0) {
      const chunkBuf = new Uint8Array(firstTake);
      const n = await stream.readChunk(chunkBuf, 0n);
      if (!this.canAdmit(state)) return;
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
      if (n === 0 || !this.canAdmit(state)) break;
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
    Atomics.store(ctrl, WORD_FRAME_EOF, eof ? FrameEof.END : FrameEof.MORE);
    Atomics.store(ctrl, WORD_STATE, LaneState.FRAME_TO_GUEST);
    wakeLaneWaiters(ctrl, state.park, state.port);
    await this.waitForLaneTransition(state, LaneState.IN_PROGRESS, signal);
    if (!this.canAdmit(state) || Atomics.load(ctrl, WORD_OWNER_EPOCH) === OWNER_EPOCH_NONE)
      return "retracted";
    const cancelled =
      Boolean(signal?.aborted) || Atomics.load(ctrl, WORD_CANCEL) !== LaneCancel.NONE;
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
    Atomics.store(ctrl, WORD_FRAME_LEN, FRAME_LEN_NONE);
    Atomics.store(ctrl, WORD_STATE, LaneState.FRAME_TO_GUEST);
    wakeLaneWaiters(ctrl, state.park, state.port);
    await this.waitForLaneTransition(state, LaneState.FRAME_FROM_GUEST, signal);
    if (!this.canAdmit(state) || Atomics.load(ctrl, WORD_OWNER_EPOCH) === OWNER_EPOCH_NONE)
      return undefined;
    // Mutually exclusive cancellation arbitration against guest's CAS(FRAME_TO_GUEST -> FRAME_FROM_GUEST):
    if (signal.aborted || Atomics.load(ctrl, WORD_CANCEL) !== LaneCancel.NONE) {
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
  ): boolean {
    if (!this.canAdmit(state)) return false;
    const ctrl = state.view.ctrl;
    const inc = state.activeIncarnation;
    // Clear cancelController BEFORE publishing DONE so a late signal cannot cancel the next request.
    state.cancelController = undefined;
    state.frameWaiter = undefined;
    Atomics.store(ctrl, WORD_REPLY_INCARNATION, inc);
    storeI64(ctrl, WORD_RES_LO, WORD_RES_HI, resultVal);
    Atomics.store(ctrl, WORD_FRAME_LEN, frameLen);
    Atomics.store(ctrl, WORD_FRAME_EOF, FrameEof.END);
    Atomics.store(ctrl, WORD_REPLY_FLAGS, replyFlags);
    Atomics.store(ctrl, WORD_REPLY_EPOCH, replyEpoch);
    Atomics.store(ctrl, WORD_ERRNO, ERRNO_NONE);
    Atomics.store(ctrl, WORD_STATE, LaneState.DONE);
    wakeLaneWaiters(ctrl, state.park, state.port);
    return true;
  }

  /** A reply that hands `releases` to the lane; one it can no longer receive leaves them here. */
  private finishReleasing(
    state: AttachedLaneState,
    resultVal: bigint,
    frameLen: number,
    releases: readonly PipeRingRelease[],
  ): void {
    const replyFlags = releases.length > 0 ? ReplyFlagBit.RELEASE_HERE : 0;
    // Recorded before the reply publishes, so a retire that follows finds it.
    this.handover.handOver(state.view.laneId, state.view.ctrl, releases, replyFlags);
    if (!this.finishOk(state, resultVal, frameLen, replyFlags)) {
      this.handover.undelivered(state.view.laneId);
    }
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
    Atomics.store(ctrl, WORD_FRAME_LEN, FRAME_LEN_NONE);
    Atomics.store(ctrl, WORD_FRAME_EOF, FrameEof.END);
    Atomics.store(ctrl, WORD_REPLY_FLAGS, replyFlags);
    Atomics.store(ctrl, WORD_REPLY_EPOCH, replyEpoch);
    Atomics.store(ctrl, WORD_ERRNO, errno === ERRNO_OWNER_LOST ? ERRNO_OWNER_LOST : errno);
    Atomics.store(ctrl, WORD_STATE, LaneState.DONE);
    wakeLaneWaiters(ctrl, state.park, state.port);
  }

  /**
   * The process row a lane attaches to. A lane attaching beside another live lane of the same
   * process (a sibling) carries the context's current caller and never changes it.
   */
  private ensureProcess(
    caller: CallerContext,
    laneId: number,
  ): ReturnType<KernelProcessTable["ensureProcess"]> {
    const existing = this.processTable.getProcess(caller.contextKey);
    if (existing) {
      const next = cloneCaller(caller);
      if (!callersEqual(existing.caller, next)) {
        if (this.hasOtherLaneForContext(caller.contextKey, laneId)) {
          throw new VfsErrnoError(Errno.EPERM, "A sibling lane must carry the context's caller");
        }
        this.processTable.setCaller(caller.contextKey, next);
        this.supervisor.bumpNamespaceEpoch();
      }
      return existing;
    }
    return this.processTable.ensureProcess(cloneCaller(caller));
  }

  private getProcessCaller(context: number, expectedGeneration: bigint): CallerContext {
    const proc = this.processTable.requireProcess(context, expectedGeneration);
    return cloneCaller(proc.caller);
  }

  /** The slot an I/O request names (`arg0`), checked for `right`. */
  private requireIoEntry(
    state: AttachedLaneState,
    req: RequestSnapshot,
    right: bigint,
  ): ProcessFdEntry {
    return this.requireFdEntry(state.context, Number(req.arg0), right);
  }

  private requireFds(context: number): ProcessFdTable {
    const proc = this.processTable.getProcess(context);
    if (!proc) throw new VfsErrnoError(Errno.EBADF, "Process has exited");
    return proc.fds;
  }

  private requireFdEntry(context: number, fd: number, requiredRight?: bigint): ProcessFdEntry {
    return this.requireFds(context).require(fd, requiredRight);
  }

  private requireVfsEntry(
    context: number,
    fd: number,
    requiredRight?: bigint,
  ): { readonly ofd: CanonicalOfd; readonly file: VfsOpenFile } {
    const entry = this.requireFdEntry(context, fd, requiredRight);
    if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
      throw new VfsErrnoError(Errno.EINVAL, `Descriptor ${fd} is not a VFS file`);
    }
    return { ofd: entry.ofd, file: entry.ofd.resource.file };
  }
}

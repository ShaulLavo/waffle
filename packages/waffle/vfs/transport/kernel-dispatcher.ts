import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js";
import type { VfsEngine } from "../engine.js";
import type { VfsOpenFile } from "../ofd.js";
import {
  ROOT_CALLER,
  type CallerContext,
  type DirectoryEntry,
  type OpenOptions,
  type PathStat,
} from "../types.js";
import { encodeDirectoryEntries, encodeEntryVersion, encodePathStat } from "./codec.js";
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
}

export interface AttachLaneOptions {
  /** Kernel-owned authenticated caller credentials (including supplementary groups). */
  readonly caller?: CallerContext;
}

interface RequestSnapshot {
  readonly incarnation: number;
  readonly opcode: number;
  readonly flags: number;
  readonly arg0: bigint;
  readonly arg1: bigint;
  readonly arg2: bigint;
  readonly auxLen: number;
  readonly payload: Uint8Array;
  readonly caller: CallerContext;
}

interface AttachedLaneState {
  readonly view: LaneView;
  readonly port: MessagePort;
  readonly pid: number;
  lastIncarnation: number;
  activeIncarnation: number;
  active: boolean;
  detached: boolean;
  frameWaiter: (() => void) | undefined;
  frameExpectedState: number;
  cancelController: AbortController | undefined;
}

type FrameSendOutcome = "acked_continue" | "acked_stop" | "retracted";

interface ProcessRecord {
  readonly pid: number;
  caller: CallerContext;
  readonly fds: Map<number, VfsOpenFile>;
  nextFd: number;
  exited: boolean;
}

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
  return {
    incarnation,
    opcode,
    flags,
    arg0: loadI64(ctrl, WORD_ARG0_LO, WORD_ARG0_HI),
    arg1: loadI64(ctrl, WORD_ARG1_LO, WORD_ARG1_HI),
    arg2: loadU64(ctrl, WORD_ARG2_LO, WORD_ARG2_HI),
    auxLen,
    payload: view.payload.slice(0, copyLen),
    caller,
  };
}

/**
 * Event-driven kernel-side syscall dispatcher (Spec Section 10).
 * Binds each admitted lane to a kernel-owned process record (never trusting SAB identity),
 * validates request incarnations & frame sequences on every continuation, preserves single-syscall
 * read/write/append/O_SYNC semantics across frames, streams fused readFile from one pinned revision,
 * and wires termination + lane detachment into one fenced lifecycle.
 */
export class VfsKernelDispatcher {
  private readonly attached = new Map<number, AttachedLaneState>();
  private readonly processes = new Map<number, ProcessRecord>();
  private readonly inFlightPromises = new Set<Promise<void>>();
  private readonly maxFusedReadBytes: number;
  private readonly scratchBudget: ScratchByteBudget;
  private readonly unsubNamespace: () => void;
  private readonly unsubTerminate: () => void;
  private readonly unsubLaneRelease: () => void;
  private closed = false;
  private terminated = false;

  constructor(
    private readonly engine: VfsEngine,
    private readonly supervisor: LaneSupervisor,
    options: KernelDispatcherOptions = {},
  ) {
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
  }

  get activeScratchBytes(): number {
    return this.scratchBudget.usedBytes;
  }

  /** Attach an admitted lane bound to a kernel-owned process identity and doorbell port. */
  attachLane(view: LaneView, port: MessagePort, options: AttachLaneOptions = {}): void {
    if (this.closed || this.terminated || this.supervisor.isTerminated) {
      throw new VfsErrnoError(Errno.EIO, "Kernel dispatcher is closed");
    }
    const caller = cloneCaller(options.caller ?? ROOT_CALLER);
    this.ensureProcess(caller);
    const state: AttachedLaneState = {
      view,
      port,
      pid: caller.pid,
      lastIncarnation: 0,
      activeIncarnation: 0,
      active: false,
      detached: false,
      frameWaiter: undefined,
      frameExpectedState: LaneState.IDLE,
      cancelController: undefined,
    };
    this.attached.set(view.laneId, state);
    port.onmessage = () => {
      this.onDoorbell(state);
    };
  }

  /**
   * Update kernel-owned authenticated credentials (including supplementary groups) for `pid`
   * and atomically bump `namespaceEpoch` so guest stat caches cannot serve stale results.
   */
  setProcessCaller(pid: number, caller: CallerContext): void {
    const normalized = cloneCaller({ ...caller, pid });
    const existing = this.processes.get(pid);
    if (existing) {
      if (existing.exited) {
        throw new VfsErrnoError(Errno.EBADF, `Process ${pid} has already exited`);
      }
      existing.caller = normalized;
    } else {
      this.processes.set(pid, {
        pid,
        caller: normalized,
        fds: new Map(),
        nextFd: 3,
        exited: false,
      });
    }
    this.supervisor.bumpNamespaceEpoch();
  }

  /** Detach a single lane, retiring its port and waking any blocked guest waiter. */
  detachLane(laneId: number): void {
    const state = this.attached.get(laneId);
    if (!state) return;
    this.retireLaneState(state, true);
  }

  /** Retire all lanes bound to `pid`, mark the process exited, and close every FD it owns. */
  async closeProcess(pid: number): Promise<void> {
    const proc = this.processes.get(pid);
    if (!proc || proc.exited) return;
    proc.exited = true;
    for (const state of Array.from(this.attached.values())) {
      if (state.pid === pid) this.retireLaneState(state, true);
    }
    const files = Array.from(proc.fds.values());
    proc.fds.clear();
    for (const file of files) {
      await file.close().catch(() => {});
    }
  }

  /** Inspect active open FD count for a process (diagnostic/test helper). */
  openFdCount(pid: number): number {
    return this.processes.get(pid)?.fds.size ?? 0;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.terminated = true;
    this.unsubNamespace();
    this.unsubTerminate();
    this.unsubLaneRelease();
    // Always fence and wake every attached guest lane, then close FDs (including PTYs) BEFORE
    // waiting for in-flight requests so parked PTY reads wake and settle cleanly!
    this.retireAllLanes(true);
    await this.closeAllProcesses();
    await Promise.allSettled(Array.from(this.inFlightPromises));
  }

  private async handleOwnerTermination(): Promise<void> {
    if (this.terminated) return;
    this.terminated = true;
    this.retireAllLanes(false);
    await this.closeAllProcesses();
    await Promise.allSettled(Array.from(this.inFlightPromises));
  }

  private retireAllLanes(wakeGuest: boolean): void {
    for (const state of Array.from(this.attached.values())) {
      this.retireLaneState(state, wakeGuest);
    }
  }

  private retireLaneState(state: AttachedLaneState, wakeGuest: boolean): void {
    state.detached = true;
    this.attached.delete(state.view.laneId);
    state.cancelController?.abort();
    const waiter = state.frameWaiter;
    state.frameWaiter = undefined;
    waiter?.();
    state.port.onmessage = null;
    state.port.close();
    if (!wakeGuest) return;
    const ctrl = state.view.ctrl;
    Atomics.store(ctrl, WORD_NAMESPACE_EPOCH, NAMESPACE_EPOCH_DISABLED);
    Atomics.store(ctrl, WORD_OWNER_EPOCH, 0);
    Atomics.store(ctrl, WORD_ERRNO, ERRNO_OWNER_LOST);
    Atomics.store(ctrl, WORD_STATE, LaneState.OWNER_LOST);
    wakeLaneWaiters(ctrl);
  }

  private async closeAllProcesses(): Promise<void> {
    for (const pid of Array.from(this.processes.keys())) {
      await this.closeProcess(pid);
    }
  }

  private canAdmit(state: AttachedLaneState): boolean {
    return !this.closed && !this.terminated && !this.supervisor.isTerminated && !state.detached;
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
      if (!this.laneNeedsAnotherPass(state)) return;
    }
  }

  private laneNeedsAnotherPass(state: AttachedLaneState): boolean {
    if (!this.canAdmit(state)) return false;
    const ctrl = state.view.ctrl;
    const laneState = Atomics.load(ctrl, WORD_STATE);
    const cancelPending = Atomics.load(ctrl, WORD_CANCEL) !== 0;
    if (!state.active && laneState === LaneState.REQUEST_READY) return true;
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
    if (state.active) return;
    const claimed = Atomics.compareExchange(
      ctrl,
      WORD_STATE,
      LaneState.REQUEST_READY,
      LaneState.IN_PROGRESS,
    );
    if (claimed !== LaneState.REQUEST_READY) return;
    state.active = true;
    const task = this.runRequest(state);
    this.inFlightPromises.add(task);
    void task.finally(() => {
      this.inFlightPromises.delete(task);
    });
  }

  private async runRequest(state: AttachedLaneState): Promise<void> {
    const ctrl = state.view.ctrl;
    const caller = this.getProcessCaller(state.pid);
    const req = snapshotArgs(state.view, caller);
    state.activeIncarnation = req.incarnation;
    if (req.incarnation <= state.lastIncarnation) {
      this.finishError(state, Errno.EINVAL);
      state.active = false;
      return;
    }
    state.lastIncarnation = req.incarnation;
    const ac = new AbortController();
    state.cancelController = ac;
    if (Atomics.load(ctrl, WORD_CANCEL) !== 0) ac.abort();

    try {
      await this.dispatchOp(state, req, ac.signal);
    } catch (err) {
      if (this.canAdmit(state)) {
        const errno = isVfsErrnoError(err) ? err.errno : Errno.EIO;
        this.finishError(state, errno);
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
    switch (req.opcode) {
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
      case VfsOpcode.FCNTL_LOCK:
        return this.handleFcntlLock(state, req, signal);
      case VfsOpcode.READDIR:
        return this.handleReaddir(state, req);
      case VfsOpcode.READ_FILE_FUSED:
        return this.handleReadFileFused(state, req, signal);
      default:
        throw new VfsErrnoError(Errno.ENOTSUP, `Unknown VFS opcode ${req.opcode}`);
    }
  }

  private async handleStat(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const epochBefore = this.supervisor.currentNamespaceEpoch;
    const res = await this.engine.statPathWithCacheability(req.payload, {
      follow: (req.flags & StatFlagBit.FOLLOW) !== 0,
      caller: req.caller,
    });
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
    const file = this.requireFd(state.pid, Number(req.arg0));
    const istat = await file.stat();
    const stat: PathStat = { ...istat, version: { ...istat.version, entry: "" } };
    this.finishOk(state, 0n, encodePathStat(stat, state.view.payload));
  }

  private async handleOpen(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const file = await this.engine.openPath(
      req.payload,
      {
        access: decodeOpenAccess(req.flags),
        create: (req.flags & OpenFlagBit.CREATE) !== 0,
        exclusive: (req.flags & OpenFlagBit.EXCLUSIVE) !== 0,
        truncate: (req.flags & OpenFlagBit.TRUNCATE) !== 0,
        append: (req.flags & OpenFlagBit.APPEND) !== 0,
        noFollow: (req.flags & OpenFlagBit.NOFOLLOW) !== 0,
        sync: (req.flags & OpenFlagBit.SYNC) !== 0,
        mode: Number(req.arg0) & 0o7777,
      },
      req.caller,
    );
    if (!this.canAdmit(state)) {
      await file.close().catch(() => {});
      return;
    }
    const fd = this.installFd(state.pid, file);
    this.finishOk(state, BigInt(fd), 0);
  }

  private async handleClose(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const fd = Number(req.arg0);
    const proc = this.processes.get(state.pid);
    const file = proc?.fds.get(fd);
    if (!file || !proc) throw new VfsErrnoError(Errno.EBADF, "Bad file descriptor");
    proc.fds.delete(fd);
    await file.close();
    this.finishOk(state, 0n, 0);
  }

  private async handleDup(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const file = this.requireFd(state.pid, Number(req.arg0));
    const duped = await file.duplicate(req.caller);
    if (!this.canAdmit(state)) {
      await duped.close().catch(() => {});
      return;
    }
    this.finishOk(state, BigInt(this.installFd(state.pid, duped)), 0);
  }

  /**
   * Multi-frame regular read / pread holding one OFD cursor lock and one captured revision
   * across all frames (no interleaved offsets or torn revisions across lanes).
   */
  private async handleRead(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    const file = this.requireFd(state.pid, Number(req.arg0));
    const totalRequested = Number(req.arg2);
    if (!Number.isSafeInteger(totalRequested) || totalRequested < 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid read byte count");
    }
    if (totalRequested === 0) {
      this.finishOk(state, 0n, 0);
      return;
    }
    if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "Read interrupted before admission");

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
        isPread ? { offset: req.arg1, signal } : { signal },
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
  }

  private createWriteFramePuller(
    state: AttachedLaneState,
    req: RequestSnapshot,
    totalExpected: number,
    signal: AbortSignal,
  ): {
    readonly pull: () => Promise<Uint8Array | undefined>;
    readonly acceptedCount: () => number;
  } {
    let remaining = totalExpected;
    let firstChunk: Uint8Array | undefined =
      req.payload.byteLength > totalExpected ? req.payload.subarray(0, totalExpected) : req.payload;
    let frameSeq = 2;
    let acceptedFrames = 0;

    const pull = async (): Promise<Uint8Array | undefined> => {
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
      const next = await this.requestNextFrameFromGuest(state, frameSeq++, signal);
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
   * - Stages multi-frame writes up to available aggregate owner scratch (4 MiB) in private memory
   *   so readers never see partial writes and the accepted prefix publishes once!
   * - Falls back to 64 KiB framed streaming when the write exceeds available aggregate scratch,
   *   holding per-inode serialization and immediately advancing namespaceEpoch on each mutation.
   * - Arbitrates cancellation strictly BEFORE accepting each next frame and preserves accepted prefixes.
   */
  private async handleWrite(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    const file = this.requireFd(state.pid, Number(req.arg0));
    const totalExpected = Number(req.arg2);
    if (!Number.isSafeInteger(totalExpected) || totalExpected < 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid write byte count");
    }
    if (totalExpected === 0) {
      this.finishOk(state, 0n, 0);
      return;
    }
    if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "Write interrupted before admission");

    const isPwrite = req.opcode === VfsOpcode.PWRITE;
    const writeOpts = isPwrite ? { offset: req.arg1 } : undefined;
    const puller = this.createWriteFramePuller(state, req, totalExpected, signal);

    if (totalExpected <= this.scratchBudget.available()) {
      await this.runStagedWrite(state, file, totalExpected, puller, writeOpts, signal);
      return;
    }
    await this.runStreamedWrite(state, file, totalExpected, puller, writeOpts, signal);
  }

  private async runStagedWrite(
    state: AttachedLaneState,
    file: VfsOpenFile,
    totalExpected: number,
    puller: {
      readonly pull: () => Promise<Uint8Array | undefined>;
      readonly acceptedCount: () => number;
    },
    writeOpts: { readonly offset?: bigint } | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    this.scratchBudget.reserve(totalExpected);
    try {
      const staged = new Uint8Array(totalExpected);
      let stagedLen = 0;
      while (stagedLen < totalExpected) {
        const chunk = await puller.pull();
        if (!chunk || chunk.byteLength === 0) break;
        staged.set(chunk, stagedLen);
        stagedLen += chunk.byteLength;
      }
      if (stagedLen === 0 && puller.acceptedCount() === 0 && signal.aborted) {
        throw new VfsErrnoError(Errno.EINTR, "Write cancelled before accepting any bytes");
      }
      const written =
        stagedLen > 0 ? await file.write(staged.subarray(0, stagedLen), writeOpts) : 0;
      if (this.canAdmit(state)) {
        this.finishOk(state, BigInt(written), 0);
      }
    } finally {
      this.scratchBudget.release(totalExpected);
    }
  }

  private async runStreamedWrite(
    state: AttachedLaneState,
    file: VfsOpenFile,
    totalExpected: number,
    puller: {
      readonly pull: () => Promise<Uint8Array | undefined>;
      readonly acceptedCount: () => number;
    },
    writeOpts: { readonly offset?: bigint } | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const scratchCharge = Math.min(totalExpected, LANE_PAYLOAD_BYTES);
    this.scratchBudget.reserve(scratchCharge);
    try {
      const written = await file.writeFramed(puller.pull, writeOpts);
      if (written === 0 && puller.acceptedCount() === 0 && signal.aborted) {
        throw new VfsErrnoError(Errno.EINTR, "Write cancelled before accepting any bytes");
      }
      if (this.canAdmit(state)) {
        this.finishOk(state, BigInt(written), 0);
      }
    } finally {
      this.scratchBudget.release(scratchCharge);
    }
  }

  private async handleSeek(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const file = this.requireFd(state.pid, Number(req.arg0));
    const whence = (["start", "current", "end"] as const)[req.flags];
    if (!whence) throw new VfsErrnoError(Errno.EINVAL, "Invalid seek whence");
    this.finishOk(state, await file.seek(req.arg1, whence), 0);
  }

  private async handleTruncatePath(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const file = await this.engine.openPath(req.payload, { access: "write" }, req.caller);
    try {
      await file.truncate(req.arg0);
    } finally {
      await file.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleFtruncate(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const file = this.requireFd(state.pid, Number(req.arg0));
    await file.truncate(req.arg1);
    this.finishOk(state, 0n, 0);
  }

  private async handleMkdir(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const res = await this.engine.openParentRootForPath(req.payload, req.caller);
    try {
      await res.parentRoot.mkdir(res.leaf, { mode: Number(req.arg0) & 0o7777 });
    } finally {
      await res.parentRoot.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleUnlink(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const res = await this.engine.openParentRootForPath(req.payload, req.caller);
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
    const res = await this.engine.openParentRootForPath(req.payload, req.caller);
    try {
      await res.parentRoot.rmdir(res.leaf);
    } finally {
      await res.parentRoot.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleRename(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const split = req.payload.byteLength - req.auxLen;
    const fromRes = await this.engine.openParentRootForPath(
      req.payload.subarray(0, split),
      req.caller,
    );
    try {
      const toRes = await this.engine.openParentRootForPath(
        req.payload.subarray(split),
        req.caller,
      );
      try {
        if (fromRes.mountId !== toRes.mountId) throw new VfsErrnoError(Errno.EXDEV, "Cross-mount");
        await toRes.parentRoot.renameFrom(fromRes.parentRoot, fromRes.leaf, toRes.leaf, {
          noReplace: (req.flags & RenameFlagBit.NOREPLACE) !== 0,
          exchange: (req.flags & RenameFlagBit.EXCHANGE) !== 0,
        });
      } finally {
        await toRes.parentRoot.close();
      }
    } finally {
      await fromRes.parentRoot.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleLink(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const split = req.payload.byteLength - req.auxLen;
    const srcRes = await this.engine.openParentRootForPath(
      req.payload.subarray(0, split),
      req.caller,
    );
    try {
      const dstRes = await this.engine.openParentRootForPath(
        req.payload.subarray(split),
        req.caller,
      );
      try {
        if (srcRes.mountId !== dstRes.mountId) throw new VfsErrnoError(Errno.EXDEV, "Cross-mount");
        await dstRes.parentRoot.linkFrom(srcRes.parentRoot, srcRes.leaf, dstRes.leaf);
      } finally {
        await dstRes.parentRoot.close();
      }
    } finally {
      await srcRes.parentRoot.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleSymlink(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const split = req.payload.byteLength - req.auxLen;
    const dstRes = await this.engine.openParentRootForPath(req.payload.subarray(split), req.caller);
    try {
      await dstRes.parentRoot.symlink(req.payload.subarray(0, split), dstRes.leaf);
    } finally {
      await dstRes.parentRoot.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleReadlink(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const target = await this.engine.readlinkPath(req.payload, req.caller);
    if (target.byteLength > LANE_PAYLOAD_BYTES) {
      throw new VfsErrnoError(Errno.ERANGE, "Symlink target exceeds lane payload");
    }
    state.view.payload.set(target, 0);
    this.finishOk(state, BigInt(target.byteLength), target.byteLength);
  }

  private async handleChmod(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const res = await this.engine.openParentRootForPath(req.payload, req.caller);
    try {
      await res.parentRoot.chmod(res.leaf, Number(req.arg0) & 0o7777);
    } finally {
      await res.parentRoot.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleSetTimes(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const res = await this.engine.openParentRootForPath(req.payload, req.caller);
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
    if (fd >= 0) await this.requireFd(state.pid, fd).sync();
    else await this.engine.syncAll();
    this.finishOk(state, 0n, 0);
  }

  private async handleFlock(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    const file = this.requireFd(state.pid, Number(req.arg0));
    const type = (["unlock", "shared", "exclusive"] as const)[Number(req.arg1)];
    if (!type) throw new VfsErrnoError(Errno.EINVAL, "Invalid flock mode");
    await file.lock({ style: "flock", type, wait: (req.flags & 1) === 0, signal });
    this.finishOk(state, 0n, 0);
  }

  private async handleFcntlLock(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    const file = this.requireFd(state.pid, Number(req.arg0));
    const type = (["unlock", "shared", "exclusive"] as const)[req.flags & 0x3];
    if (!type) throw new VfsErrnoError(Errno.EINVAL, "Invalid record lock type");
    await file.lock({
      style: (req.flags & 0x4) !== 0 ? "ofd" : "posix",
      type,
      start: req.arg1,
      length: req.arg2,
      wait: (req.flags & 0x8) !== 0,
      signal,
    });
    this.finishOk(state, 0n, 0);
  }

  private async handleReaddir(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const root = await this.engine.openRoot(req.payload, {}, req.caller);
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

    const scratchCharge = Math.min(maxBytes, LANE_PAYLOAD_BYTES);
    this.scratchBudget.reserve(scratchCharge);
    try {
      const stream = await this.engine.openFusedReadStream(req.payload, maxBytes, req.caller);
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
    const len = Math.max(0, Math.min(LANE_PAYLOAD_BYTES, Atomics.load(ctrl, WORD_FRAME_LEN)));
    const copy = state.view.payload.slice(0, len);
    Atomics.store(ctrl, WORD_STATE, LaneState.IN_PROGRESS);
    return copy;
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
    Atomics.store(ctrl, WORD_REPLY_INCARNATION, state.activeIncarnation);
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
    Atomics.store(ctrl, WORD_REPLY_INCARNATION, state.activeIncarnation);
    Atomics.store(ctrl, WORD_FRAME_LEN, 0);
    Atomics.store(ctrl, WORD_FRAME_EOF, 1);
    Atomics.store(ctrl, WORD_REPLY_FLAGS, replyFlags);
    Atomics.store(ctrl, WORD_REPLY_EPOCH, replyEpoch);
    Atomics.store(ctrl, WORD_ERRNO, errno === ERRNO_OWNER_LOST ? ERRNO_OWNER_LOST : errno);
    Atomics.store(ctrl, WORD_STATE, LaneState.DONE);
    wakeLaneWaiters(ctrl);
  }

  private ensureProcess(caller: CallerContext): ProcessRecord {
    const existing = this.processes.get(caller.pid);
    if (existing) {
      if (existing.exited) {
        throw new VfsErrnoError(Errno.EBADF, `Process ${caller.pid} has exited`);
      }
      const next = cloneCaller(caller);
      if (!callersEqual(existing.caller, next)) {
        existing.caller = next;
        this.supervisor.bumpNamespaceEpoch();
      }
      return existing;
    }
    const created: ProcessRecord = {
      pid: caller.pid,
      caller: cloneCaller(caller),
      fds: new Map(),
      nextFd: 3,
      exited: false,
    };
    this.processes.set(caller.pid, created);
    return created;
  }

  private getProcessCaller(pid: number): CallerContext {
    const proc = this.processes.get(pid);
    if (!proc || proc.exited) {
      throw new VfsErrnoError(Errno.EBADF, `Process ${pid} is not active`);
    }
    return cloneCaller(proc.caller);
  }

  private installFd(pid: number, file: VfsOpenFile): number {
    if (this.closed || this.terminated) {
      throw new VfsErrnoError(Errno.EIO, "Kernel dispatcher terminated");
    }
    const proc = this.processes.get(pid);
    if (!proc || proc.exited) {
      throw new VfsErrnoError(Errno.EBADF, `Process ${pid} is not active`);
    }
    const fd = proc.nextFd++;
    proc.fds.set(fd, file);
    return fd;
  }

  private requireFd(pid: number, fd: number): VfsOpenFile {
    const proc = this.processes.get(pid);
    if (!proc || proc.exited) throw new VfsErrnoError(Errno.EBADF, "Process has exited");
    const file = proc.fds.get(fd);
    if (!file) throw new VfsErrnoError(Errno.EBADF, "Bad file descriptor");
    return file;
  }
}

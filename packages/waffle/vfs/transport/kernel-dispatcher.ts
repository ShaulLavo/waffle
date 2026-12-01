import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js";
import type { VfsEngine } from "../engine.js";
import type { VfsOpenFile } from "../ofd.js";
import type { CallerContext, DirectoryEntry, OpenOptions, PathStat } from "../types.js";
import { encodeDirectoryEntries, encodeEntryVersion, encodePathStat } from "./codec.js";
import {
  DoorbellState,
  ERRNO_OWNER_LOST,
  LANE_PAYLOAD_BYTES,
  LaneState,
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
  WORD_CALLER_GID,
  WORD_CALLER_PID,
  WORD_CALLER_UID,
  WORD_CALLER_UMASK,
  WORD_CANCEL,
  WORD_DOORBELL_STATE,
  WORD_ERRNO,
  WORD_FLAGS,
  WORD_FRAME_EOF,
  WORD_FRAME_LEN,
  WORD_FRAME_SEQ,
  WORD_OPCODE,
  WORD_OWNER_EPOCH,
  WORD_REPLY_EPOCH,
  WORD_REPLY_FLAGS,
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
  lastIncarnation: number;
  active: boolean;
  frameWaiter: (() => void) | undefined;
  cancelController: AbortController | undefined;
}

interface ProcessFdTable {
  readonly fds: Map<number, VfsOpenFile>;
  nextFd: number;
}

function decodeOpenAccess(flags: number): OpenOptions["access"] {
  const r = (flags & OpenFlagBit.READ) !== 0;
  const w = (flags & OpenFlagBit.WRITE) !== 0;
  if (r && w) return "readwrite";
  if (w) return "write";
  return "read";
}

function snapshotRequest(view: LaneView): RequestSnapshot {
  const ctrl = view.ctrl;
  const incarnation = Atomics.load(ctrl, WORD_REQUEST_INCARNATION);
  const opcode = Atomics.load(ctrl, WORD_OPCODE);
  const flags = Atomics.load(ctrl, WORD_FLAGS);
  const frameLen = Math.max(0, Math.min(LANE_PAYLOAD_BYTES, Atomics.load(ctrl, WORD_FRAME_LEN)));
  const auxLen = Math.max(0, Math.min(LANE_PAYLOAD_BYTES, Atomics.load(ctrl, WORD_AUX_LEN)));
  const arg0 = loadI64(ctrl, WORD_ARG0_LO, WORD_ARG0_HI);
  const arg1 = loadI64(ctrl, WORD_ARG1_LO, WORD_ARG1_HI);
  const arg2 = loadU64(ctrl, WORD_ARG2_LO, WORD_ARG2_HI);
  const caller: CallerContext = {
    pid: Atomics.load(ctrl, WORD_CALLER_PID),
    uid: Atomics.load(ctrl, WORD_CALLER_UID) >>> 0,
    gid: Atomics.load(ctrl, WORD_CALLER_GID) >>> 0,
    groups: [],
    umask: Atomics.load(ctrl, WORD_CALLER_UMASK) & 0o777,
  };
  const copyLen = Math.min(LANE_PAYLOAD_BYTES, Math.max(frameLen, frameLen + auxLen));
  const payload = view.payload.slice(0, copyLen);
  return { incarnation, opcode, flags, arg0, arg1, arg2, auxLen, payload, caller };
}

/**
 * Event-driven kernel-side syscall dispatcher (Spec Section 10).
 * Never calls Atomics.wait; wakes via coalesced MessagePort doorbells, snapshots shared
 * arguments before await, arbitrates cancellation against consumption, supports multi-frame
 * regular I/O, and broadcasts namespaceEpoch invalidations on every VFS change.
 */
export class VfsKernelDispatcher {
  private readonly attached = new Map<number, AttachedLaneState>();
  private readonly processes = new Map<number, ProcessFdTable>();
  private readonly unsubNamespace: () => void;
  private readonly unsubTerminate: () => void;
  private closed = false;

  constructor(
    private readonly engine: VfsEngine,
    private readonly supervisor: LaneSupervisor,
  ) {
    this.unsubNamespace = this.engine.onNamespaceChange(() => {
      this.supervisor.bumpNamespaceEpoch();
    });
    this.unsubTerminate = this.supervisor.onTerminate(() => {
      this.abortAllPendingWaiters();
    });
  }

  /** Attach an admitted lane and its kernel-side doorbell MessagePort. */
  attachLane(view: LaneView, port: MessagePort): void {
    if (this.closed || this.supervisor.isTerminated) {
      throw new VfsErrnoError(Errno.EIO, "Kernel dispatcher is closed");
    }
    const state: AttachedLaneState = {
      view,
      port,
      lastIncarnation: 0,
      active: false,
      frameWaiter: undefined,
      cancelController: undefined,
    };
    this.attached.set(view.laneId, state);
    port.onmessage = () => {
      this.onDoorbell(state);
    };
  }

  detachLane(laneId: number): void {
    const state = this.attached.get(laneId);
    if (!state) return;
    this.attached.delete(laneId);
    state.cancelController?.abort();
    const w = state.frameWaiter;
    state.frameWaiter = undefined;
    w?.();
    state.port.close();
  }

  /** Close every open descriptor owned by `pid` on process exit. */
  async closeProcess(pid: number): Promise<void> {
    const table = this.processes.get(pid);
    if (!table) return;
    this.processes.delete(pid);
    for (const file of table.fds.values()) {
      await file.close().catch(() => {});
    }
    table.fds.clear();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubNamespace();
    this.unsubTerminate();
    this.abortAllPendingWaiters();
    for (const laneId of Array.from(this.attached.keys())) {
      this.detachLane(laneId);
    }
    for (const pid of Array.from(this.processes.keys())) {
      await this.closeProcess(pid);
    }
  }

  private abortAllPendingWaiters(): void {
    for (const state of this.attached.values()) {
      state.cancelController?.abort();
      const waiter = state.frameWaiter;
      state.frameWaiter = undefined;
      waiter?.();
    }
  }

  /**
   * Coalesced doorbell drain: claims SCHEDULED -> DRAINING, processes ready request/frame/cancel
   * signals, transitions DRAINING -> IDLE, and rechecks state to prevent lost wakes.
   */
  private onDoorbell(state: AttachedLaneState): void {
    if (this.closed || this.supervisor.isTerminated) return;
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
      // Recheck after disarm so work arriving during disarm never loses its wake.
      const laneState = Atomics.load(ctrl, WORD_STATE);
      const cancelPending = Atomics.load(ctrl, WORD_CANCEL) !== 0;
      const needsMore =
        (!state.active && laneState === LaneState.REQUEST_READY) ||
        (state.frameWaiter !== undefined &&
          (laneState === LaneState.FRAME_FROM_GUEST || laneState === LaneState.IN_PROGRESS)) ||
        (state.cancelController !== undefined &&
          cancelPending &&
          !state.cancelController.signal.aborted);
      if (!needsMore) return;
    }
  }

  private serviceLaneWake(state: AttachedLaneState): void {
    const ctrl = state.view.ctrl;
    if (Atomics.load(ctrl, WORD_CANCEL) !== 0 && state.cancelController) {
      state.cancelController.abort();
    }
    if (state.frameWaiter) {
      const st = Atomics.load(ctrl, WORD_STATE);
      if (
        st === LaneState.FRAME_FROM_GUEST ||
        st === LaneState.IN_PROGRESS ||
        st === LaneState.OWNER_LOST
      ) {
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
    void this.runRequest(state);
  }

  private async runRequest(state: AttachedLaneState): Promise<void> {
    const ctrl = state.view.ctrl;
    const req = snapshotRequest(state.view);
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
      if (!this.supervisor.isTerminated) {
        const errno = isVfsErrnoError(err) ? err.errno : Errno.EIO;
        this.finishError(state, errno);
      }
    } finally {
      state.cancelController = undefined;
      state.frameWaiter = undefined;
      state.active = false;
      if (!this.closed && !this.supervisor.isTerminated) {
        if (Atomics.load(ctrl, WORD_STATE) === LaneState.REQUEST_READY) {
          queueMicrotask(() => this.onDoorbell(state));
        }
      }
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
    const follow = (req.flags & StatFlagBit.FOLLOW) !== 0;
    const res = await this.engine.statPathWithCacheability(req.payload, {
      follow,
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
    const file = this.requireFd(req.caller.pid, Number(req.arg0));
    const istat = await file.stat();
    const stat: PathStat = {
      ...istat,
      version: { ...istat.version, entry: "" },
    };
    const len = encodePathStat(stat, state.view.payload);
    this.finishOk(state, 0n, len);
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
    const fd = this.installFd(req.caller.pid, file);
    this.finishOk(state, BigInt(fd), 0);
  }

  private async handleClose(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const pid = req.caller.pid;
    const fd = Number(req.arg0);
    const table = this.processes.get(pid);
    const file = table?.fds.get(fd);
    if (!file || !table) throw new VfsErrnoError(Errno.EBADF, "Bad file descriptor");
    table.fds.delete(fd);
    await file.close();
    this.finishOk(state, 0n, 0);
  }

  private async handleDup(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const file = this.requireFd(req.caller.pid, Number(req.arg0));
    const duped = await file.duplicate(req.caller);
    const nextFd = this.installFd(req.caller.pid, duped);
    this.finishOk(state, BigInt(nextFd), 0);
  }

  /** Multi-frame regular read / pread with truthful cancellation arbitration (Spec §10.2). */
  private async handleRead(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    const file = this.requireFd(req.caller.pid, Number(req.arg0));
    const isPread = req.opcode === VfsOpcode.PREAD;
    const totalRequested = Number(req.arg2);
    if (!Number.isFinite(totalRequested) || totalRequested < 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid read byte count");
    }
    if (totalRequested === 0) {
      this.finishOk(state, 0n, 0);
      return;
    }
    if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "Read interrupted before admission");

    let remaining = totalRequested;
    let totalSent = 0;
    let curOffset = req.arg1;
    let frameSeq = 1;
    const scratch = new Uint8Array(Math.min(LANE_PAYLOAD_BYTES, totalRequested));

    while (remaining > 0) {
      if (signal.aborted) {
        if (totalSent > 0) {
          this.finishOk(state, BigInt(totalSent), 0);
          return;
        }
        throw new VfsErrnoError(Errno.EINTR, "Read interrupted");
      }
      const chunkLen = Math.min(remaining, LANE_PAYLOAD_BYTES);
      const buf = scratch.subarray(0, chunkLen);
      let n: number;
      try {
        n = isPread ? await file.read(buf, { offset: curOffset }) : await file.read(buf);
      } catch (err) {
        if (totalSent > 0) {
          this.finishOk(state, BigInt(totalSent), 0);
          return;
        }
        throw err;
      }
      if (n === 0) {
        this.finishOk(state, BigInt(totalSent), 0);
        return;
      }
      totalSent += n;
      remaining -= n;
      if (isPread) curOffset += BigInt(n);
      const isFinal = remaining === 0 || n < chunkLen;
      state.view.payload.set(buf.subarray(0, n), 0);
      if (isFinal) {
        this.finishOk(state, BigInt(totalSent), n);
        return;
      }
      const acked = await this.sendFrameToGuest(state, frameSeq++, n, false);
      if (!acked) return; // owner terminated
    }
    this.finishOk(state, BigInt(totalSent), 0);
  }

  /** Multi-frame regular write / pwrite with truthful accepted-prefix completion (Spec §10.2). */
  private async handleWrite(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    const file = this.requireFd(req.caller.pid, Number(req.arg0));
    const isPwrite = req.opcode === VfsOpcode.PWRITE;
    const totalExpected = Number(req.arg2);
    if (!Number.isFinite(totalExpected) || totalExpected < 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid write byte count");
    }
    if (totalExpected === 0) {
      this.finishOk(state, 0n, 0);
      return;
    }
    if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "Write interrupted before admission");

    let curOffset = req.arg1;
    let totalAccepted = 0;
    let chunk = req.payload;
    let frameSeq = 1;

    while (totalAccepted < totalExpected) {
      if (chunk.byteLength > 0) {
        const res = await this.writeChunkOrFinishPartial(
          state,
          file,
          chunk,
          isPwrite,
          curOffset,
          totalAccepted,
        );
        if (res === undefined) return;
        totalAccepted += res;
        if (isPwrite) curOffset += BigInt(res);
      }
      if (totalAccepted >= totalExpected) break;
      if (signal.aborted) {
        this.finishOk(state, BigInt(totalAccepted), 0);
        return;
      }
      const next = await this.requestNextFrameFromGuest(state, ++frameSeq);
      if (!next) return;
      if (next.byteLength === 0) break;
      chunk = next;
    }
    this.finishOk(state, BigInt(totalAccepted), 0);
  }

  private async writeChunkOrFinishPartial(
    state: AttachedLaneState,
    file: VfsOpenFile,
    chunk: Uint8Array,
    isPwrite: boolean,
    offset: bigint,
    totalAccepted: number,
  ): Promise<number | undefined> {
    try {
      return isPwrite ? await file.write(chunk, { offset }) : await file.write(chunk);
    } catch (err) {
      if (totalAccepted > 0) {
        this.finishOk(state, BigInt(totalAccepted), 0);
        return undefined;
      }
      throw err;
    }
  }

  private async handleSeek(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const file = this.requireFd(req.caller.pid, Number(req.arg0));
    const whenceMap = ["start", "current", "end"] as const;
    const whence = whenceMap[req.flags];
    if (!whence) throw new VfsErrnoError(Errno.EINVAL, "Invalid seek whence");
    const pos = await file.seek(req.arg1, whence);
    this.finishOk(state, pos, 0);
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
    const file = this.requireFd(req.caller.pid, Number(req.arg0));
    await file.truncate(req.arg1);
    this.finishOk(state, 0n, 0);
  }

  private async handleMkdir(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const resolved = await this.engine.openParentRootForPath(req.payload, req.caller);
    try {
      await resolved.parentRoot.mkdir(resolved.leaf, { mode: Number(req.arg0) & 0o7777 });
    } finally {
      await resolved.parentRoot.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleUnlink(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const resolved = await this.engine.openParentRootForPath(req.payload, req.caller);
    try {
      if (resolved.trailingSlash) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash on unlink");
      }
      const removed = await resolved.parentRoot.unlink(resolved.leaf);
      if (!removed) throw new VfsErrnoError(Errno.ENOENT, "Entry does not exist");
    } finally {
      await resolved.parentRoot.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleRmdir(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const resolved = await this.engine.openParentRootForPath(req.payload, req.caller);
    try {
      await resolved.parentRoot.rmdir(resolved.leaf);
    } finally {
      await resolved.parentRoot.close();
    }
    this.finishOk(state, 0n, 0);
  }

  private async handleRename(state: AttachedLaneState, req: RequestSnapshot): Promise<void> {
    const split = req.payload.byteLength - req.auxLen;
    const fromBytes = req.payload.subarray(0, split);
    const toBytes = req.payload.subarray(split);
    const fromRes = await this.engine.openParentRootForPath(fromBytes, req.caller);
    try {
      const toRes = await this.engine.openParentRootForPath(toBytes, req.caller);
      try {
        if (fromRes.mountId !== toRes.mountId) {
          throw new VfsErrnoError(Errno.EXDEV, "Cross-mount rename");
        }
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
    const existingBytes = req.payload.subarray(0, split);
    const destBytes = req.payload.subarray(split);
    const srcRes = await this.engine.openParentRootForPath(existingBytes, req.caller);
    try {
      const dstRes = await this.engine.openParentRootForPath(destBytes, req.caller);
      try {
        if (srcRes.mountId !== dstRes.mountId) {
          throw new VfsErrnoError(Errno.EXDEV, "Cross-mount hardlink");
        }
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
    const targetBytes = req.payload.subarray(0, split);
    const destBytes = req.payload.subarray(split);
    const dstRes = await this.engine.openParentRootForPath(destBytes, req.caller);
    try {
      await dstRes.parentRoot.symlink(targetBytes, dstRes.leaf);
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
    if (fd >= 0) {
      const file = this.requireFd(req.caller.pid, fd);
      await file.sync();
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
    const file = this.requireFd(req.caller.pid, Number(req.arg0));
    const modes = ["unlock", "shared", "exclusive"] as const;
    const type = modes[Number(req.arg1)];
    if (!type) throw new VfsErrnoError(Errno.EINVAL, "Invalid flock mode");
    await file.lock({
      style: "flock",
      type,
      wait: (req.flags & 1) === 0,
      signal,
    });
    this.finishOk(state, 0n, 0);
  }

  private async handleFcntlLock(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    const file = this.requireFd(req.caller.pid, Number(req.arg0));
    const types = ["unlock", "shared", "exclusive"] as const;
    const type = types[req.flags & 0x3];
    if (!type) throw new VfsErrnoError(Errno.EINVAL, "Invalid record lock type");
    const isOfd = (req.flags & 0x4) !== 0;
    const wait = (req.flags & 0x8) !== 0;
    await file.lock({
      style: isOfd ? "ofd" : "posix",
      type,
      start: req.arg1,
      length: req.arg2,
      wait,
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
        const slice = page.length > room ? page.slice(0, room) : page;
        all.push(...slice);
        if (all.length >= limit) break;
      }
      const len = encodeDirectoryEntries(all, state.view.payload);
      this.finishOk(state, BigInt(all.length), len);
    } finally {
      await root.close();
    }
  }

  /** Explicit fused readFile convenience RPC (Spec Section 10.2 & frozen Phase 0 decision). */
  private async handleReadFileFused(
    state: AttachedLaneState,
    req: RequestSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "readFile interrupted");
    const maxBytes = Number(req.arg0) > 0 ? Number(req.arg0) : 16 * 1024 * 1024;
    const res = await this.engine.readFilePath(req.payload, { maxBytes, caller: req.caller });
    const headerBuf = new Uint8Array(1024);
    const headerLen = encodeEntryVersion(res.version, headerBuf, 0);
    const combined = new Uint8Array(headerLen + res.bytes.byteLength);
    combined.set(headerBuf.subarray(0, headerLen), 0);
    combined.set(res.bytes, headerLen);

    let offset = 0;
    let frameSeq = 1;
    while (offset < combined.byteLength) {
      if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "readFile interrupted");
      const take = Math.min(LANE_PAYLOAD_BYTES, combined.byteLength - offset);
      state.view.payload.set(combined.subarray(offset, offset + take), 0);
      offset += take;
      if (offset >= combined.byteLength) {
        this.finishOk(state, BigInt(res.bytes.byteLength), take);
        return;
      }
      const ok = await this.sendFrameToGuest(state, frameSeq++, take, false);
      if (!ok) return;
    }
    this.finishOk(state, 0n, 0);
  }

  private async sendFrameToGuest(
    state: AttachedLaneState,
    frameSeq: number,
    frameLen: number,
    eof: boolean,
  ): Promise<boolean> {
    if (this.supervisor.isTerminated) return false;
    const ctrl = state.view.ctrl;
    Atomics.store(ctrl, WORD_FRAME_SEQ, frameSeq);
    Atomics.store(ctrl, WORD_FRAME_LEN, frameLen);
    Atomics.store(ctrl, WORD_FRAME_EOF, eof ? 1 : 0);
    Atomics.store(ctrl, WORD_STATE, LaneState.FRAME_TO_GUEST);
    wakeLaneWaiters(ctrl);
    await new Promise<void>((resolve) => {
      state.frameWaiter = resolve;
      const cur = Atomics.load(ctrl, WORD_STATE);
      if (
        cur === LaneState.IN_PROGRESS ||
        cur === LaneState.OWNER_LOST ||
        this.supervisor.isTerminated
      ) {
        state.frameWaiter = undefined;
        resolve();
      }
    });
    return !this.supervisor.isTerminated && Atomics.load(ctrl, WORD_OWNER_EPOCH) !== 0;
  }

  private async requestNextFrameFromGuest(
    state: AttachedLaneState,
    frameSeq: number,
  ): Promise<Uint8Array | undefined> {
    if (this.supervisor.isTerminated) return undefined;
    const ctrl = state.view.ctrl;
    Atomics.store(ctrl, WORD_FRAME_SEQ, frameSeq);
    Atomics.store(ctrl, WORD_FRAME_LEN, 0);
    Atomics.store(ctrl, WORD_STATE, LaneState.FRAME_TO_GUEST);
    wakeLaneWaiters(ctrl);
    await new Promise<void>((resolve) => {
      state.frameWaiter = resolve;
      const cur = Atomics.load(ctrl, WORD_STATE);
      if (
        cur === LaneState.FRAME_FROM_GUEST ||
        cur === LaneState.OWNER_LOST ||
        this.supervisor.isTerminated
      ) {
        state.frameWaiter = undefined;
        resolve();
      }
    });
    if (this.supervisor.isTerminated || Atomics.load(ctrl, WORD_OWNER_EPOCH) === 0) {
      return undefined;
    }
    const len = Math.max(0, Math.min(LANE_PAYLOAD_BYTES, Atomics.load(ctrl, WORD_FRAME_LEN)));
    const copy = state.view.payload.slice(0, len);
    Atomics.store(ctrl, WORD_STATE, LaneState.IN_PROGRESS);
    return copy;
  }

  private finishOk(
    state: AttachedLaneState,
    resultVal: bigint,
    frameLen: number,
    replyFlags = 0,
    replyEpoch = 0,
  ): void {
    if (this.supervisor.isTerminated) return;
    const ctrl = state.view.ctrl;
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
    if (this.supervisor.isTerminated) return;
    const ctrl = state.view.ctrl;
    Atomics.store(ctrl, WORD_FRAME_LEN, 0);
    Atomics.store(ctrl, WORD_FRAME_EOF, 1);
    Atomics.store(ctrl, WORD_REPLY_FLAGS, replyFlags);
    Atomics.store(ctrl, WORD_REPLY_EPOCH, replyEpoch);
    Atomics.store(ctrl, WORD_ERRNO, errno === ERRNO_OWNER_LOST ? ERRNO_OWNER_LOST : errno);
    Atomics.store(ctrl, WORD_STATE, LaneState.DONE);
    wakeLaneWaiters(ctrl);
  }

  private installFd(pid: number, file: VfsOpenFile): number {
    let table = this.processes.get(pid);
    if (!table) {
      table = { fds: new Map(), nextFd: 3 };
      this.processes.set(pid, table);
    }
    const fd = table.nextFd++;
    table.fds.set(fd, file);
    return fd;
  }

  private requireFd(pid: number, fd: number): VfsOpenFile {
    const file = this.processes.get(pid)?.fds.get(fd);
    if (!file) throw new VfsErrnoError(Errno.EBADF, "Bad file descriptor");
    return file;
  }
}

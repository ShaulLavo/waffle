import {
  EAGAIN,
  EBADF,
  ECANCELED,
  EAFNOSUPPORT,
  ECONNREFUSED,
  EINPROGRESS,
  EISCONN,
  EINVAL,
  EMFILE,
  ENOBUFS,
  ENOPROTOOPT,
  ENOTCONN,
  ENOTSUP,
  EPIPE,
  ESRCH,
} from "../../core/control/errno.js";
import { SlotAccess } from "../../vfs/kernel/slot-table.js";
import type {
  PosixBoundSocketPath,
  PosixSocketKey,
  ProcessContextRef,
  ReservedSocketSlot,
} from "../../vfs/worker/protocol.js";
import {
  KernelSocketEndpoint,
  KernelSocketTable,
  SOCKET_RECEIVE_WINDOW,
  type ConnectAttempt,
  type ConnectResult,
  type KernelSocketAddr,
} from "./endpoints.js";
import type { NetworkEgress } from "./outbound.js";
import {
  BacklogOutcome,
  ConnectOutcome,
  EndpointWake,
  OpInterrupt,
  SocketCallResult,
  SocketState,
  type BacklogWait,
} from "./net-constants.js";
import {
  NET_DOMAIN_INET4,
  NET_DOMAIN_INET6,
  NET_DOMAIN_UNIX,
  NET_DOMAIN_UNSPEC,
  NET_LANE_HEADER_BYTES,
  NET_LANE_PAYLOAD_BYTES,
  NET_MSG_DONTWAIT,
  NET_RECV_STOP,
  NET_MSG_DATAGRAM_MASK,
  NET_MSG_KNOWN_MASK,
  NET_MSG_PEEK,
  NET_MSG_WAITALL,
  NET_POLL_ERROR,
  NET_POLL_HANGUP,
  NET_POLL_READABLE,
  NET_POLL_WRITABLE,
  NET_REPLY_DONE,
  NET_SEND_FLAG_NONBLOCK,
  NET_SOCK_CLOEXEC,
  NET_SOCK_FLAGS_MASK,
  NET_SOCK_NONBLOCK,
  NET_TYPE_MASK,
  NET_WORD_ARG0,
  NET_WORD_ARG1,
  NET_WORD_ARG2,
  NET_CANCEL_CLEAR,
  NET_WORD_CANCEL,
  NET_WORD_OP,
  NET_WORD_PARK,
  NET_WORD_PAYLOAD_LEN,
  NET_WORD_POLL_NOTIFY,
  NET_WORD_SEQ,
  NetOp,
  closeSocketLaneViews,
  decodeWireSockAddr,
  encodeWireSockAddr,
  wakeSocketWord,
  type SocketLaneMessage,
  type WireSockAddr,
} from "./socket-lane-layout.js";
import {
  INITIAL_SOCKET_RIGHTS,
  PAGE_PIN_SLOT_COUNT,
  PAGE_PIN_TABLE_BYTES,
  accessToSocketRights,
  defaultUnboundAddr,
  doneReply,
  isEndpointTerminal,
  mapFsError,
  recvContinueMode,
  recvTerminalReply,
  resolveCallDeadline,
  restartReply,
  timeoutMsOf,
  writeLaneReply,
  type AttachSocketLaneOptions,
  type AttachedSocketLaneHandle,
  type CallDeadline,
  type KernelSocketRouterOptions,
  type ReplySpec,
  type SocketForkResumeTarget,
  type SocketKernelBridge,
} from "./socket-router-helpers.js";
import {
  CLAIM_CANCELLED,
  CLAIM_CONTENDED,
  claimLaneSocket,
  settleContendedClaim,
  type ClaimAttempt,
  type ClaimedSocket,
} from "./socket-claim.js";
import {
  connectDatagram,
  readRequestAddress,
  receiveDatagram,
  sendDatagram,
  writeReplyAddress,
  type LaneReply,
} from "./socket-router-datagram.js";

export {
  PAGE_PIN_TABLE_BYTES,
  type AttachSocketLaneOptions,
  type AttachedSocketLaneHandle,
  type KernelSocketRouterOptions,
  type SocketForkResumeTarget,
  type SocketKernelBridge,
};

let nextPinTableId = 1;

interface ActiveProcessContext {
  readonly contextKey: bigint;
  readonly contextIncarnation: bigint;
  readonly vfsPid: number;
  /** Read at each operation that captures outbound authority (a TCP connect). */
  readonly egress: NetworkEgress | undefined;
}

interface ActiveOpControl {
  readonly seq: number;
  cancelled: boolean;
  onCancel?: () => void;
}

interface PeekSnapshotState {
  readonly bytes: Uint8Array;
  offset: number;
  readonly endpointId: number;
}

interface AttachedLane {
  readonly laneId: number;
  readonly ownerToken: number;
  readonly imageKey: number | undefined;
  readonly pinIndex: number;
  readonly slotTable: Int32Array;
  readonly port: MessagePort;
  readonly words: Int32Array;
  readonly lanePark: Int32Array;
  readonly park: Int32Array;
  readonly pollNotify: Int32Array;
  readonly payload: Uint8Array;
  readonly parentContext: ActiveProcessContext;
  activeContext: ActiveProcessContext;
  forkFenced: boolean;
  detached: boolean;
  activeOp: Promise<void> | undefined;
  activeControl: ActiveOpControl | undefined;
  peekState: PeekSnapshotState | undefined;
  sendCallDeadline: CallDeadline | undefined;
  recvCallDeadline: CallDeadline | undefined;
  externalPollWake: Int32Array | undefined;
  readonly pollWatches: Map<number, () => void>;
  detachPromise: Promise<void> | undefined;
}

function isOpCancelled(lane: AttachedLane, control: ActiveOpControl): boolean {
  if (control.cancelled || lane.detached) return true;
  if (Atomics.load(lane.words, NET_WORD_CANCEL) !== NET_CANCEL_CLEAR) {
    control.cancelled = true;
    return true;
  }
  return false;
}

function writeReply(lane: AttachedLane, reply: LaneReply, useLanePark = false): void {
  writeReplyAddress(lane.words, reply);
  writeLaneReply(lane.words, useLanePark ? lane.lanePark : lane.park, lane.payload, reply);
}

/**
 * Page-side `runtime_net` router: owns the 4 KiB Page-private `pagePinWords` SAB (I13),
 * per-worker lane attachments, Michael-2004 claim/pin validation, pre-rewrite fork fencing (I7),
 * single-commit lossless `accept4`, and I10 cancel-before-effect wait loops.
 */
export class KernelSocketRouter {
  private readonly sockets: KernelSocketTable;
  private readonly fs: SocketKernelBridge;
  private readonly releasePinTable: (buffer: SharedArrayBuffer) => void;
  private readonly pinTableId: number;
  private pinSab: SharedArrayBuffer | undefined;
  private pagePinWords: Int32Array | undefined;
  private pinReleased = false;
  private readonly freePinIndices: number[] = [];
  private readonly lanes = new Map<number, AttachedLane>();
  private readonly lanesByImageKey = new Map<number, Set<AttachedLane>>();
  private nextLaneId = 1;
  private nextOwnerToken = 1;
  private disposed = false;
  private disposePromise: Promise<void> | undefined;

  private constructor(
    options: KernelSocketRouterOptions,
    pinTableId: number,
    pinSab: SharedArrayBuffer,
  ) {
    this.sockets = options.sockets;
    this.fs = options.fs;
    this.releasePinTable = options.releasePinTable;
    this.pinTableId = pinTableId;
    this.pinSab = pinSab;
    this.pagePinWords = new Int32Array(pinSab);
    for (let i = PAGE_PIN_SLOT_COUNT - 1; i >= 0; i--) {
      this.freePinIndices.push(i);
    }
  }

  /** Allocate and register the 4 KiB Page-private `pagePinWords` SAB before serving any lane. */
  static async create(options: KernelSocketRouterOptions): Promise<KernelSocketRouter> {
    const pinTableId = nextPinTableId++;
    const pinSab = options.allocatePinTable(PAGE_PIN_TABLE_BYTES);
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      options.releasePinTable(pinSab);
    };
    try {
      await options.fs.registerPinTable(pinTableId, pinSab);
    } catch (error) {
      // Only release the 4 KiB ticket if the fs kernel acknowledges unregister or physically stops.
      options.fs.unregisterPinTable(pinTableId).then(releaseOnce, () => {
        options.fs.onKernelStopped(releaseOnce);
      });
      throw error;
    }
    return new KernelSocketRouter(options, pinTableId, pinSab);
  }

  get activeLaneCount(): number {
    return this.lanes.size;
  }

  get freePinSlotCount(): number {
    return this.freePinIndices.length;
  }

  /** Total active `poll_oneoff` endpoint watches retained across all attached worker lanes. */
  get pollWatchCount(): number {
    let total = 0;
    for (const lane of this.lanes.values()) total += lane.pollWatches.size;
    return total;
  }

  /** Attach one guest Worker's ticketed 68 KiB socket lane and port to this router. */
  async attachWorker(options: AttachSocketLaneOptions): Promise<AttachedSocketLaneHandle> {
    if (this.disposed || !this.pagePinWords) {
      options.port.close();
      throw new Error("KernelSocketRouter is disposed");
    }
    const pinIndex = this.freePinIndices.pop();
    if (pinIndex === undefined) {
      options.port.close();
      throw new Error("KernelSocketRouter pin table exhausted");
    }
    let ctxRef: ProcessContextRef;
    try {
      ctxRef = await this.fs.getProcessContext(options.vfsPid);
    } catch (error) {
      this.freePinIndices.push(pinIndex);
      options.port.close();
      throw error;
    }
    if (this.disposed || !this.pagePinWords) {
      this.freePinIndices.push(pinIndex);
      options.port.close();
      throw new Error("KernelSocketRouter is disposed");
    }
    const laneId = this.nextLaneId++;
    const ownerToken = this.nextOwnerToken++;
    const parentContext: ActiveProcessContext = {
      contextKey: ctxRef.contextKey,
      contextIncarnation: ctxRef.contextIncarnation,
      vfsPid: options.vfsPid,
      egress: options.egress,
    };
    const lanePark = new Int32Array(options.lane, NET_WORD_PARK * 4, 1);
    const lane: AttachedLane = {
      laneId,
      ownerToken,
      imageKey: options.imageKey,
      pinIndex,
      slotTable: new Int32Array(options.slotTable),
      port: options.port,
      words: new Int32Array(options.lane, 0, NET_LANE_HEADER_BYTES / 4),
      lanePark,
      park: options.park ? new Int32Array(options.park, 0, 1) : lanePark,
      pollNotify: new Int32Array(options.lane, NET_WORD_POLL_NOTIFY * 4, 1),
      payload: new Uint8Array(options.lane, NET_LANE_HEADER_BYTES, NET_LANE_PAYLOAD_BYTES),
      parentContext,
      activeContext: parentContext,
      forkFenced: false,
      detached: false,
      activeOp: undefined,
      activeControl: undefined,
      peekState: undefined,
      sendCallDeadline: undefined,
      recvCallDeadline: undefined,
      externalPollWake: undefined,
      pollWatches: new Map(),
      detachPromise: undefined,
    };
    this.lanes.set(laneId, lane);
    if (lane.imageKey !== undefined) {
      let set = this.lanesByImageKey.get(lane.imageKey);
      if (!set) {
        set = new Set();
        this.lanesByImageKey.set(lane.imageKey, set);
      }
      set.add(lane);
    }
    lane.port.onmessage = (event: MessageEvent<SocketLaneMessage>) => {
      this.onLaneMessage(lane, event.data);
    };
    lane.port.start?.();
    return {
      laneId,
      ownerToken,
      detach: () => this.detachWorker(laneId),
    };
  }

  /**
   * Detach a Worker lane: refuses new work, cancels any active op and fs-kernel reservations,
   * and waits for `activeOp` to finish unpinning before recycling `pinIndex` (I1).
   */
  detachWorker(laneId: number): Promise<void> {
    const lane = this.lanes.get(laneId);
    if (!lane) return Promise.resolve();
    if (lane.detachPromise) return lane.detachPromise;
    const externalPollWake = lane.externalPollWake;
    lane.detached = true;
    lane.peekState = undefined;
    lane.sendCallDeadline = undefined;
    lane.recvCallDeadline = undefined;
    lane.port.onmessage = null;
    lane.port.close();
    if (lane.activeControl) {
      lane.activeControl.cancelled = true;
      lane.activeControl.onCancel?.();
    }
    closeSocketLaneViews(lane.words, lane.park, lane.pollNotify, "canceled");
    if (lane.lanePark !== lane.park) wakeSocketWord(lane.lanePark);
    if (externalPollWake) wakeSocketWord(externalPollWake);
    lane.externalPollWake = undefined;
    this.clearPollWatches(lane);
    const cancelReservations = this.fs
      .cancelWorkerSocketReservations(lane.ownerToken)
      .catch(() => {});
    const pendingOp = lane.activeOp ?? Promise.resolve();
    lane.detachPromise = Promise.allSettled([pendingOp, cancelReservations]).then(() => {
      this.lanes.delete(laneId);
      if (lane.imageKey !== undefined) {
        const set = this.lanesByImageKey.get(lane.imageKey);
        set?.delete(lane);
        if (set && set.size === 0) this.lanesByImageKey.delete(lane.imageKey);
      }
      this.freePinIndices.push(lane.pinIndex);
    });
    return lane.detachPromise;
  }

  /**
   * Pre-rewrite Phase 1 fork fence (I7): freeze new claims on all lanes of `imageKey` and
   * await settlement of any in-flight Page op before the fs kernel rewrites the slot table.
   */
  async fenceForkContext(imageKey: number): Promise<void> {
    const lanes = this.lanesByImageKey.get(imageKey);
    if (!lanes || lanes.size === 0) return;
    const waits: Promise<void>[] = [];
    for (const lane of Array.from(lanes)) {
      lane.forkFenced = true;
      lane.peekState = undefined;
      lane.sendCallDeadline = undefined;
      lane.recvCallDeadline = undefined;
      lane.externalPollWake = undefined;
      this.clearPollWatches(lane);
      if (lane.activeControl) {
        lane.activeControl.cancelled = true;
        lane.activeControl.onCancel?.();
      }
      if (lane.activeOp) waits.push(lane.activeOp);
    }
    if (waits.length > 0) await Promise.allSettled(waits);
  }

  /**
   * Post-rewrite Phase 1 fork resume (I7): switch authenticated `activeContext` on `imageKey`'s
   * lanes and clear `forkFenced` so the guest can safely issue socket ops in the new context.
   */
  async resumeForkContext(imageKey: number, target: SocketForkResumeTarget): Promise<void> {
    const lanes = this.lanesByImageKey.get(imageKey);
    if (!lanes || lanes.size === 0) return;
    let child: Omit<ActiveProcessContext, "egress"> | undefined;
    if (target.kind === "child") {
      const ref = await this.fs.getProcessContext(target.vfsPid);
      if (ref.contextKey !== target.contextKey) {
        throw new Error(
          `Fork context mismatch for pid ${target.vfsPid}: expected ${target.contextKey}, got ${ref.contextKey}`,
        );
      }
      child = {
        contextKey: ref.contextKey,
        contextIncarnation: ref.contextIncarnation,
        vfsPid: target.vfsPid,
      };
    }
    for (const lane of Array.from(lanes)) {
      if (lane.detached || this.disposed) continue;
      // A fork child runs with its parent's outbound authority.
      lane.activeContext = child
        ? { ...child, egress: lane.parentContext.egress }
        : lane.parentContext;
      lane.forkFenced = false;
    }
  }

  /**
   * Fence all new ops, detach all active lanes and wait for every `activeOp` to unpin, drop the
   * Page reference to `pagePinWords`, and release the 4 KiB ticket ONLY after fs-kernel
   * `unregisterPinTable` acknowledgement or proven fs-kernel Worker stop (I13).
   */
  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    const detachAll = Array.from(this.lanes.keys(), (id) => this.detachWorker(id));
    this.disposePromise = Promise.allSettled(detachAll).then(async () => {
      const sab = this.pinSab;
      this.pagePinWords = undefined;
      if (!sab) return;
      const releaseOnce = () => {
        if (this.pinReleased) return;
        this.pinReleased = true;
        this.pinSab = undefined;
        this.releasePinTable(sab);
      };
      try {
        await this.fs.unregisterPinTable(this.pinTableId);
        releaseOnce();
      } catch {
        // fs-kernel Worker may still map the pin table: keep the 4 KiB charge until proven stop.
        this.fs.onKernelStopped(releaseOnce);
      }
    });
    return this.disposePromise;
  }

  private clearPollWatches(lane: AttachedLane): void {
    for (const unsub of lane.pollWatches.values()) unsub();
    lane.pollWatches.clear();
  }

  private onLaneMessage(lane: AttachedLane, message: SocketLaneMessage): void {
    if (lane.detached) return;
    if (message.type === "poll-wake") {
      const { wake, byteOffset } = message;
      if (
        wake instanceof SharedArrayBuffer &&
        Number.isInteger(byteOffset) &&
        byteOffset >= 0 &&
        (byteOffset & 3) === 0 &&
        byteOffset + 4 <= wake.byteLength
      ) {
        lane.externalPollWake = new Int32Array(wake, byteOffset, 1);
      }
      return;
    }
    if (message.type === "poll-wake-clear") {
      lane.externalPollWake = undefined;
      return;
    }
    if (message.type === "poll-unwatch") {
      this.clearPollWatches(lane);
      return;
    }
    if (message.type === "cancel") {
      const control = lane.activeControl;
      if (control && control.seq === message.seq) {
        control.cancelled = true;
        control.onCancel?.();
      }
      return;
    }
    if (message.type !== "request") return;
    const seq = Atomics.load(lane.words, NET_WORD_SEQ);
    const useLanePark = Atomics.load(lane.words, NET_WORD_OP) === NetOp.POLL_READINESS;
    if (this.disposed || lane.forkFenced) {
      writeReply(lane, doneReply(ECANCELED), useLanePark);
      return;
    }
    if (lane.activeOp) {
      writeReply(lane, doneReply(EAGAIN), useLanePark);
      return;
    }
    const control: ActiveOpControl = { seq, cancelled: false };
    lane.activeControl = control;
    const opPromise = this.dispatchOp(lane, control)
      .then(
        (reply) => {
          if (!lane.detached) writeReply(lane, reply, useLanePark);
        },
        (error) => {
          if (!lane.detached) writeReply(lane, doneReply(mapFsError(error)), useLanePark);
        },
      )
      .finally(() => {
        if (lane.activeControl === control) lane.activeControl = undefined;
        if (lane.activeOp === opPromise) lane.activeOp = undefined;
      });
    lane.activeOp = opPromise;
  }

  private async dispatchOp(lane: AttachedLane, control: ActiveOpControl): Promise<LaneReply> {
    const op = Atomics.load(lane.words, NET_WORD_OP);
    const arg0 = Atomics.load(lane.words, NET_WORD_ARG0);
    const arg1 = Atomics.load(lane.words, NET_WORD_ARG1);
    const arg2 = Atomics.load(lane.words, NET_WORD_ARG2);
    const payloadLen = Math.max(
      0,
      Math.min(Atomics.load(lane.words, NET_WORD_PAYLOAD_LEN), NET_LANE_PAYLOAD_BYTES),
    );
    const payload = payloadLen > 0 ? lane.payload.slice(0, payloadLen) : new Uint8Array(0);
    switch (op) {
      case NetOp.SOCKET:
        return this.opSocket(lane, arg0, arg1, arg2);
      case NetOp.SOCKETPAIR:
        return this.opSocketPair(lane, arg0, arg1, arg2);
      case NetOp.BIND:
        return this.opBind(lane, payload);
      case NetOp.LISTEN:
        return this.opListen(lane, arg0);
      case NetOp.CONNECT:
        return this.opConnect(lane, control, payload);
      case NetOp.ACCEPT4:
        return this.opAccept4(lane, control, arg0);
      case NetOp.GETSOCKNAME:
        return this.opGetName(lane, false);
      case NetOp.GETPEERNAME:
        return this.opGetName(lane, true);
      case NetOp.GETSOCKOPT:
        return this.opGetSockOpt(lane, arg0, arg1);
      case NetOp.SETSOCKOPT:
        return this.opSetSockOpt(lane, arg0, arg1, payload);
      case NetOp.SEND:
        return this.opSend(lane, control, arg0, arg1, arg2, payload, undefined);
      case NetOp.SENDTO:
        return this.opSend(
          lane,
          control,
          arg0,
          arg1,
          arg2,
          payload,
          readRequestAddress(lane.words),
        );
      case NetOp.RECV:
      case NetOp.RECVFROM:
        return this.opRecv(lane, control, arg0, arg1, arg2);
      case NetOp.SHUTDOWN:
        return this.opShutdown(lane, arg0);
      case NetOp.PEEK_NEXT:
        return this.opPeekNext(lane, arg0);
      case NetOp.POLL_READINESS:
        return this.opPollReadiness(lane, arg0 !== 0);
      default:
        return doneReply(EINVAL);
    }
  }

  private claimSocket(lane: AttachedLane, requiredAccess: number): ClaimAttempt {
    const pinWords = this.pagePinWords;
    if (this.disposed || lane.detached || lane.forkFenced || !pinWords) {
      return { error: ECANCELED };
    }
    return claimLaneSocket(lane, pinWords, requiredAccess, (id) => this.sockets.get(id));
  }

  /**
   * Run `op` on the lane's claimed socket and release the claim when `op` settles. A claim that
   * meets its slot mid-publish is retried from timers; a guest cancel meanwhile restarts the call.
   */
  private async withClaim(
    lane: AttachedLane,
    access: number,
    op: (claimed: ClaimedSocket) => Promise<LaneReply> | LaneReply,
  ): Promise<LaneReply> {
    const first = this.claimSocket(lane, access);
    const control = lane.activeControl;
    const claimed =
      first === CLAIM_CONTENDED
        ? await settleContendedClaim(
            () => this.claimSocket(lane, access),
            () => control === undefined || isOpCancelled(lane, control),
          )
        : first;
    if (claimed === CLAIM_CANCELLED) return restartReply(false);
    if ("error" in claimed) return doneReply(claimed.error);
    try {
      return await op(claimed);
    } finally {
      claimed.release();
    }
  }

  private async opSocket(
    lane: AttachedLane,
    domain: number,
    typeWithFlags: number,
    protocol: number,
  ): Promise<ReplySpec> {
    const flags = typeWithFlags & ~NET_TYPE_MASK;
    if ((flags & ~NET_SOCK_FLAGS_MASK) !== 0) return doneReply(EINVAL);
    const baseType = typeWithFlags & NET_TYPE_MASK;
    const cloexec = (flags & NET_SOCK_CLOEXEC) !== 0;
    const nonBlock = (flags & NET_SOCK_NONBLOCK) !== 0;
    const created = this.sockets.createSocket(domain, baseType, protocol);
    if ("error" in created) return doneReply(created.error);
    const ctx = lane.activeContext;
    try {
      const [installed] = await this.fs.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: lane.ownerToken,
        endpoints: [
          {
            endpointId: created.id,
            datagram: created.datagram !== undefined,
            cloexec,
            nonBlock,
            rights: INITIAL_SOCKET_RIGHTS,
          },
        ],
      });
      if (!installed) {
        this.sockets.onLastRef(created.id);
        return doneReply(EMFILE);
      }
      return doneReply(
        0,
        installed.fd,
        installed.slotIncarnation,
        cloexec ? 1 : 0,
        nonBlock ? 1 : 0,
      );
    } catch (error) {
      this.sockets.onLastRef(created.id);
      return doneReply(mapFsError(error));
    }
  }

  private async opSocketPair(
    lane: AttachedLane,
    domain: number,
    typeWithFlags: number,
    protocol: number,
  ): Promise<ReplySpec> {
    const flags = typeWithFlags & ~NET_TYPE_MASK;
    if ((flags & ~NET_SOCK_FLAGS_MASK) !== 0) return doneReply(EINVAL);
    const baseType = typeWithFlags & NET_TYPE_MASK;
    const cloexec = (flags & NET_SOCK_CLOEXEC) !== 0;
    const nonBlock = (flags & NET_SOCK_NONBLOCK) !== 0;
    const created = this.sockets.createSocketPair(domain, baseType, protocol);
    if ("error" in created) return doneReply(created.error);
    const [epA, epB] = created;
    const ctx = lane.activeContext;
    try {
      const installed = await this.fs.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: lane.ownerToken,
        endpoints: [
          {
            endpointId: epA.id,
            datagram: epA.datagram !== undefined,
            cloexec,
            nonBlock,
            rights: INITIAL_SOCKET_RIGHTS,
          },
          {
            endpointId: epB.id,
            datagram: epB.datagram !== undefined,
            cloexec,
            nonBlock,
            rights: INITIAL_SOCKET_RIGHTS,
          },
        ],
      });
      if (installed.length !== 2) {
        this.sockets.onLastRef(epA.id);
        this.sockets.onLastRef(epB.id);
        return doneReply(EMFILE);
      }
      return doneReply(
        0,
        installed[0]!.fd,
        installed[0]!.slotIncarnation,
        installed[1]!.fd,
        installed[1]!.slotIncarnation,
      );
    } catch (error) {
      this.sockets.onLastRef(epA.id);
      this.sockets.onLastRef(epB.id);
      return doneReply(mapFsError(error));
    }
  }

  private async opBind(lane: AttachedLane, payload: Uint8Array): Promise<ReplySpec> {
    return this.withClaim(lane, SlotAccess.CONNECT, async (claimed) => {
      const addr = decodeWireSockAddr(payload);
      if (!addr) return doneReply(EINVAL);
      if (addr.domain !== claimed.endpoint.domain) return doneReply(EINVAL);
      if (claimed.endpoint.datagram) return doneReply(claimed.endpoint.datagram.bind(addr));
      if (addr.domain === NET_DOMAIN_INET4 || addr.domain === NET_DOMAIN_INET6) {
        return doneReply(this.sockets.bindTcp(claimed.endpoint, addr));
      }
      return await this.bindUnix(lane, claimed.endpoint, addr);
    });
  }

  private async bindUnix(
    lane: AttachedLane,
    endpoint: KernelSocketEndpoint,
    addr: Extract<WireSockAddr, { readonly domain: 3 }>,
  ): Promise<ReplySpec> {
    const path = addr.path;
    const isAbstract = addr.pathBytes ? addr.pathBytes[0] === 0 : path.charCodeAt(0) === 0;
    if (path.length === 0) return doneReply(EINVAL);
    if (isAbstract) {
      return doneReply(this.sockets.bindUnixAbstract(endpoint, path, addr.pathBytes));
    }
    if (addr.rawNonUtf8) return doneReply(EINVAL);
    if (endpoint.state !== SocketState.Unbound) return doneReply(EINVAL);
    if (!this.sockets.namespace.reservePathListener()) return doneReply(ENOBUFS);
    const ctx = lane.activeContext;
    let bound: PosixBoundSocketPath;
    try {
      bound = await this.fs.bindProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path,
      });
    } catch (error) {
      this.sockets.namespace.releasePathListener();
      return doneReply(mapFsError(error));
    }
    const errno = this.sockets.bindUnixPath(
      endpoint,
      { rootIno: bound.rootIno, mountKey: bound.mountKey, ino: bound.ino },
      path,
    );
    if (errno !== 0) {
      await this.fs.rollbackSocketPath(bound.rollbackId).catch(() => {});
      return doneReply(errno);
    }
    await this.fs.commitSocketPath(bound.rollbackId).catch(() => {});
    return doneReply(0);
  }

  private opListen(lane: AttachedLane, backlog: number): Promise<ReplySpec> {
    return this.withClaim(lane, SlotAccess.CONNECT, (claimed) => {
      return doneReply(this.sockets.listen(claimed.endpoint, backlog));
    });
  }

  private async opConnect(
    lane: AttachedLane,
    control: ActiveOpControl,
    payload: Uint8Array,
  ): Promise<ReplySpec> {
    return this.withClaim(lane, SlotAccess.CONNECT, async (claimed) => {
      const datagram = claimed.endpoint.datagram;
      if (datagram) {
        return connectDatagram(datagram, payload, () => isOpCancelled(lane, control));
      }
      if (payload.byteLength === 1 && payload[0] === NET_DOMAIN_UNSPEC) {
        return doneReply(EAFNOSUPPORT);
      }
      const addr = decodeWireSockAddr(payload);
      if (!addr) return doneReply(EINVAL);
      if (addr.domain !== claimed.endpoint.domain) return doneReply(EINVAL);
      const nonBlock = claimed.snapshot.nonBlock;
      if (addr.domain === NET_DOMAIN_INET4 || addr.domain === NET_DOMAIN_INET6) {
        return await this.connectTcp(lane, control, claimed.endpoint, addr, nonBlock);
      }
      return await this.connectUnix(lane, control, claimed.endpoint, addr, nonBlock);
    });
  }

  private async connectTcp(
    lane: AttachedLane,
    control: ActiveOpControl,
    endpoint: KernelSocketEndpoint,
    addr: KernelSocketAddr,
    nonBlock: boolean,
  ): Promise<ReplySpec> {
    if (endpoint.fdsClosed) return doneReply(EBADF);
    if (this.disposed || lane.detached) return doneReply(ECANCELED);
    if (isOpCancelled(lane, control)) return restartReply(true);
    const shouldAbort = nonBlock
      ? undefined
      : () => this.disposed || lane.detached || isOpCancelled(lane, control);
    const egress = lane.activeContext.egress;
    const result = this.sockets.connectTcp(endpoint, addr, egress?.connect, shouldAbort);
    if (result.kind === SocketState.Connected) return doneReply(0);
    if (result.kind === SocketCallResult.Error) return doneReply(result.errno);
    if (result.kind !== ConnectOutcome.Pending) return doneReply(EAGAIN);
    if (nonBlock) return doneReply(EINPROGRESS);
    return this.waitConnectComplete(lane, control, endpoint, result.attempt);
  }

  private async waitConnectComplete(
    lane: AttachedLane,
    control: ActiveOpControl,
    endpoint: KernelSocketEndpoint,
    attempt: ConnectAttempt,
  ): Promise<ReplySpec> {
    while (attempt.outcome.kind === ConnectOutcome.Pending) {
      if (endpoint.fdsClosed) return doneReply(EBADF);
      if (this.disposed || lane.detached) {
        endpoint.abortPendingConnect();
        break;
      }
      if (isOpCancelled(lane, control)) {
        endpoint.abortPendingConnect();
        break;
      }
      const reason = await this.waitEndpointChange(lane, control, endpoint, 0);
      if (attempt.outcome.kind !== ConnectOutcome.Pending) break;
      if (reason === OpInterrupt.Detached || reason === OpInterrupt.Cancelled) {
        endpoint.abortPendingConnect();
        break;
      }
    }
    switch (attempt.outcome.kind) {
      case SocketState.Connected:
        return doneReply(0);
      case ConnectOutcome.Failed:
        endpoint.takeSoError();
        return doneReply(attempt.outcome.errno);
      case ConnectOutcome.Retired:
        return doneReply(EBADF);
      case ConnectOutcome.Cancelled:
      case ConnectOutcome.Pending:
        if (this.disposed || lane.detached) return doneReply(ECANCELED);
        return restartReply(true);
    }
  }

  private async connectUnix(
    lane: AttachedLane,
    control: ActiveOpControl,
    endpoint: KernelSocketEndpoint,
    addr: Extract<WireSockAddr, { readonly domain: 3 }>,
    nonBlock: boolean,
  ): Promise<ReplySpec> {
    const path = addr.path;
    if (path.length === 0) return doneReply(EINVAL);
    if (endpoint.fdsClosed) return doneReply(EBADF);
    if (this.disposed || lane.detached) return doneReply(ECANCELED);
    if (isOpCancelled(lane, control)) return restartReply(true);
    const isAbstract = addr.pathBytes ? addr.pathBytes[0] === 0 : path.charCodeAt(0) === 0;
    if (!isAbstract && addr.rawNonUtf8) return doneReply(EINVAL);
    let resolvedKey: PosixSocketKey | undefined;
    if (!isAbstract) {
      if (endpoint.state !== SocketState.Unbound && endpoint.state !== SocketState.Bound) {
        const probe = this.sockets.connectUnixAbstract(endpoint, "\0x");
        return doneReply(probe.kind === SocketCallResult.Error ? probe.errno : EINVAL);
      }
      const ctx = lane.activeContext;
      try {
        resolvedKey = await this.fs.connectProcessSocketPath({
          contextKey: ctx.contextKey,
          contextIncarnation: ctx.contextIncarnation,
          path,
        });
      } catch (error) {
        return doneReply(mapFsError(error));
      }
    }
    return this.connectUnixLoop(lane, control, endpoint, addr, resolvedKey, nonBlock);
  }

  private async connectUnixLoop(
    lane: AttachedLane,
    control: ActiveOpControl,
    endpoint: KernelSocketEndpoint,
    addr: Extract<WireSockAddr, { readonly domain: 3 }>,
    resolvedKey: PosixSocketKey | undefined,
    nonBlock: boolean,
  ): Promise<ReplySpec> {
    for (;;) {
      if (endpoint.fdsClosed) return doneReply(EBADF);
      if (this.disposed || lane.detached) return doneReply(ECANCELED);
      if (isOpCancelled(lane, control)) return restartReply(true);
      const res: ConnectResult = resolvedKey
        ? this.sockets.connectUnixPath(endpoint, resolvedKey, addr.path)
        : this.sockets.connectUnixAbstract(endpoint, addr.path, addr.pathBytes);
      if (res.kind === SocketState.Connected) return doneReply(0);
      if (res.kind === SocketCallResult.Error) return doneReply(res.errno);
      if (res.kind !== SocketCallResult.BacklogFull) return doneReply(EAGAIN);
      if (nonBlock) return doneReply(EAGAIN);
      const waitOutcome = await this.waitBacklogSlot(lane, control, endpoint, res.listener);
      if (waitOutcome === BacklogOutcome.Ebadf) return doneReply(EBADF);
      if (waitOutcome === BacklogOutcome.Closed) return doneReply(ECONNREFUSED);
      if (waitOutcome === OpInterrupt.Cancelled) return restartReply(true);
      if (waitOutcome === OpInterrupt.Detached) return doneReply(ECANCELED);
    }
  }

  private waitBacklogSlot(
    lane: AttachedLane,
    control: ActiveOpControl,
    endpoint: KernelSocketEndpoint,
    listener: Extract<
      ConnectResult,
      { readonly kind: typeof SocketCallResult.BacklogFull }
    >["listener"],
  ): Promise<BacklogWait> {
    if (endpoint.fdsClosed) return Promise.resolve(BacklogOutcome.Ebadf);
    if (this.disposed || lane.detached) return Promise.resolve(OpInterrupt.Detached);
    if (isOpCancelled(lane, control)) return Promise.resolve(OpInterrupt.Cancelled);
    const deferred = Promise.withResolvers<BacklogWait>();
    let settled = false;
    const finish = (outcome: BacklogWait) => {
      if (settled) return;
      settled = true;
      control.onCancel = undefined;
      unpark();
      deferred.resolve(outcome);
    };
    const unpark = endpoint.parkOnBacklogListener(listener, (outcome) => finish(outcome));
    control.onCancel = () => {
      finish(lane.detached || this.disposed ? OpInterrupt.Detached : OpInterrupt.Cancelled);
    };
    if (isOpCancelled(lane, control)) {
      finish(lane.detached || this.disposed ? OpInterrupt.Detached : OpInterrupt.Cancelled);
    }
    return deferred.promise;
  }

  private async opAccept4(
    lane: AttachedLane,
    control: ActiveOpControl,
    flags: number,
  ): Promise<ReplySpec> {
    if ((flags & ~NET_SOCK_FLAGS_MASK) !== 0) return doneReply(EINVAL);
    const cloexec = (flags & NET_SOCK_CLOEXEC) !== 0;
    const nonBlock = (flags & NET_SOCK_NONBLOCK) !== 0;
    return this.withClaim(lane, SlotAccess.CONNECT, async (claimed) => {
      const listener = claimed.endpoint;
      if (listener.datagram) return doneReply(ENOTSUP);
      if (listener.state !== "listening") return doneReply(EINVAL);
      const listenerNonBlock = claimed.snapshot.nonBlock;
      const acceptedRights = accessToSocketRights(claimed.snapshot.access);
      return await this.accept4Loop(
        lane,
        control,
        listener,
        listenerNonBlock,
        cloexec,
        nonBlock,
        acceptedRights,
      );
    });
  }

  private async accept4Loop(
    lane: AttachedLane,
    control: ActiveOpControl,
    listener: KernelSocketEndpoint,
    listenerNonBlock: boolean,
    cloexec: boolean,
    nonBlock: boolean,
    acceptedRights: bigint,
  ): Promise<ReplySpec> {
    for (;;) {
      const ready = await this.waitUnclaimedAccept(lane, control, listener, listenerNonBlock);
      if (ready !== "ready") return ready;
      // Reserve slot strictly BEFORE claiming any queue entry (lossless EMFILE, §4.3).
      const ctx = lane.activeContext;
      let reserved: ReservedSocketSlot;
      try {
        reserved = await this.fs.reserveSocketSlot({
          contextKey: ctx.contextKey,
          contextIncarnation: ctx.contextIncarnation,
          ownerToken: lane.ownerToken,
        });
      } catch (error) {
        return doneReply(mapFsError(error));
      }
      if (this.disposed || lane.detached || listener.fdsClosed || isOpCancelled(lane, control)) {
        await this.fs.cancelSocketSlot(reserved.reservationId).catch(() => {});
        if (listener.fdsClosed) return doneReply(EBADF);
        if (this.disposed || lane.detached) return doneReply(ECANCELED);
        return restartReply(false);
      }
      const peer = listener.claimNextAccept(reserved.reservationId);
      if (!peer) {
        await this.fs.cancelSocketSlot(reserved.reservationId).catch(() => {});
        if (listenerNonBlock) return doneReply(EAGAIN);
        continue;
      }
      const commitResult = await this.commitAcceptedPeer(
        lane,
        control,
        listener,
        reserved.reservationId,
        peer,
        cloexec,
        nonBlock,
        acceptedRights,
      );
      if (commitResult !== undefined) return commitResult;
    }
  }

  private async waitUnclaimedAccept(
    lane: AttachedLane,
    control: ActiveOpControl,
    listener: KernelSocketEndpoint,
    nonBlock: boolean,
  ): Promise<"ready" | ReplySpec> {
    for (;;) {
      if (listener.fdsClosed) return doneReply(EBADF);
      if (this.disposed || lane.detached) return doneReply(ECANCELED);
      if (isOpCancelled(lane, control)) return restartReply(false);
      if (listener.pendingAccepts.some((entry) => entry.claimedBy === undefined)) return "ready";
      if (nonBlock) return doneReply(EAGAIN);
      await this.waitEndpointChange(lane, control, listener, 0);
    }
  }

  private async commitAcceptedPeer(
    lane: AttachedLane,
    control: ActiveOpControl,
    listener: KernelSocketEndpoint,
    reservationId: number,
    peer: KernelSocketEndpoint,
    cloexec: boolean,
    nonBlock: boolean,
    rights: bigint,
  ): Promise<ReplySpec | undefined> {
    control.onCancel = () => {
      void this.fs.cancelSocketSlot(reservationId).catch(() => {});
    };
    if (isOpCancelled(lane, control)) {
      void this.fs.cancelSocketSlot(reservationId).catch(() => {});
    }
    try {
      const installed = await this.fs.commitSocketSlot({
        reservationId,
        endpointId: peer.id,
        datagram: peer.datagram !== undefined,
        cloexec,
        nonBlock,
        rights,
      });
      control.onCancel = undefined;
      // Single commit point succeeded: dequeue peer and return the committed fd even if cancel raced.
      listener.commitClaimedAccept(reservationId);
      const encodedPeer = peer.peerAddr ? encodeWireSockAddr(peer.peerAddr) : undefined;
      return doneReply(
        0,
        installed.fd,
        installed.slotIncarnation,
        cloexec ? 1 : 0,
        nonBlock ? 1 : 0,
        encodedPeer,
      );
    } catch (error) {
      control.onCancel = undefined;
      listener.releaseClaimedAccept(reservationId);
      const errno = mapFsError(error);
      if (errno === ECANCELED && isOpCancelled(lane, control) && !lane.detached && !this.disposed) {
        return restartReply(false);
      }
      return doneReply(errno === ESRCH ? EBADF : errno);
    }
  }

  private opGetName(lane: AttachedLane, peer: boolean): Promise<ReplySpec> {
    return this.withClaim(lane, SlotAccess.STAT, (claimed) => {
      const ep = claimed.endpoint;
      if (peer) {
        if (ep.state !== SocketState.Connected || !ep.peerAddr) return doneReply(ENOTCONN);
        return doneReply(0, 0, 0, 0, 0, encodeWireSockAddr(ep.peerAddr));
      }
      const addr = ep.localAddr ?? defaultUnboundAddr(ep.domain);
      return doneReply(0, 0, 0, 0, 0, encodeWireSockAddr(addr));
    });
  }

  private opGetSockOpt(lane: AttachedLane, level: number, optname: number): Promise<ReplySpec> {
    return this.withClaim(lane, SlotAccess.STAT, (claimed) => {
      const payload = claimed.endpoint.getOption(level, optname);
      if (!payload) return doneReply(ENOPROTOOPT);
      return doneReply(0, 0, 0, 0, 0, payload);
    });
  }

  private opSetSockOpt(
    lane: AttachedLane,
    level: number,
    optname: number,
    payload: Uint8Array,
  ): Promise<ReplySpec> {
    return this.withClaim(lane, SlotAccess.SET_FLAGS, (claimed) => {
      return doneReply(claimed.endpoint.setOption(level, optname, payload));
    });
  }

  /** `total` is the caller's whole send; `to` is the SENDTO destination's wire address. */
  private async opSend(
    lane: AttachedLane,
    control: ActiveOpControl,
    flags: number,
    callId: number,
    total: number,
    payload: Uint8Array,
    to: Uint8Array | undefined,
  ): Promise<ReplySpec> {
    if ((flags & ~NET_MSG_KNOWN_MASK) !== 0) return doneReply(ENOTSUP);
    return this.withClaim(lane, SlotAccess.WRITE, async (claimed) => {
      const ep = claimed.endpoint;
      const nonBlock = claimed.snapshot.nonBlock || (flags & NET_MSG_DONTWAIT) !== 0;
      if (ep.datagram) {
        if (isOpCancelled(lane, control)) return restartReply(false);
        return sendDatagram(ep, ep.datagram, payload, total, to, nonBlock);
      }
      // TCP ignores a destination; a Unix stream socket refuses one.
      if (to && ep.domain === NET_DOMAIN_UNIX)
        return doneReply(ep.state === SocketState.Connected ? EISCONN : ENOTSUP);
      const baseTimeo = nonBlock ? 0 : timeoutMsOf(ep.sndTimeoSec, ep.sndTimeoUsec);
      const resolved = resolveCallDeadline(lane.sendCallDeadline, callId, baseTimeo);
      lane.sendCallDeadline = resolved.next;
      const timed = !nonBlock && resolved.timed;
      if (timed && resolved.expired) return doneReply(EAGAIN);
      return await this.sendLoop(lane, control, ep, payload, nonBlock, timed, resolved.deadline);
    });
  }

  private async sendLoop(
    lane: AttachedLane,
    control: ActiveOpControl,
    ep: KernelSocketEndpoint,
    payload: Uint8Array,
    nonBlock: boolean,
    timed: boolean,
    deadline: number,
  ): Promise<ReplySpec> {
    for (;;) {
      if (ep.fdsClosed) return doneReply(EBADF);
      if (this.disposed || lane.detached) return doneReply(ECANCELED);
      if (isOpCancelled(lane, control)) return restartReply(timed);
      if (timed && performance.now() >= deadline) return doneReply(EAGAIN);
      const pendingErr = ep.takeSoError();
      if (pendingErr !== 0) return doneReply(pendingErr);
      if (ep.state === SocketState.Connecting) {
        if (nonBlock) return doneReply(EAGAIN);
        const waitRes = await this.waitForProgress(lane, control, ep, timed, deadline);
        if (waitRes !== EndpointWake.Changed) return waitRes;
        continue;
      }
      if (ep.state !== SocketState.Connected) return doneReply(ENOTCONN);
      if (payload.byteLength === 0) return doneReply(ep.shutWr ? EPIPE : 0, 0);
      const res = ep.writeBytes(payload);
      if (res.kind === SocketCallResult.Sent) {
        return doneReply(0, res.count, nonBlock ? NET_SEND_FLAG_NONBLOCK : 0);
      }
      if (res.kind === SocketCallResult.Error) return doneReply(res.errno);
      if (nonBlock) return doneReply(EAGAIN);
      const waitRes = await this.waitForProgress(lane, control, ep, timed, deadline);
      if (waitRes !== EndpointWake.Changed) return waitRes;
    }
  }

  private async opRecv(
    lane: AttachedLane,
    control: ActiveOpControl,
    requestedLen: number,
    flags: number,
    callId: number,
  ): Promise<LaneReply> {
    lane.peekState = undefined;
    if ((flags & ~NET_MSG_DATAGRAM_MASK) !== 0) return doneReply(ENOTSUP);
    if (requestedLen < 0) return doneReply(EINVAL);
    return this.withClaim(lane, SlotAccess.READ, async (claimed) => {
      const ep = claimed.endpoint;
      if (!ep.datagram && (flags & ~NET_MSG_KNOWN_MASK) !== 0) return doneReply(ENOTSUP);
      const isPeek = (flags & NET_MSG_PEEK) !== 0;
      const nonBlock = claimed.snapshot.nonBlock || (flags & NET_MSG_DONTWAIT) !== 0;
      const waitAll = !nonBlock && (flags & NET_MSG_WAITALL) !== 0;
      const streamProbe = requestedLen === 0 && !ep.datagram;
      const baseTimeo = nonBlock || streamProbe ? 0 : timeoutMsOf(ep.rcvTimeoSec, ep.rcvTimeoUsec);
      const resolved = resolveCallDeadline(lane.recvCallDeadline, callId, baseTimeo);
      lane.recvCallDeadline = resolved.next;
      const timed = !nonBlock && resolved.timed;
      if (timed && resolved.expired) return doneReply(EAGAIN);
      if (ep.datagram) {
        return await receiveDatagram(ep, ep.datagram, requestedLen, flags, {
          nonBlock,
          timedOut: () => timed && performance.now() >= resolved.deadline,
          interrupted: () => this.recvLoopGuard(lane, control, ep, timed),
          wait: () => this.waitForProgress(lane, control, ep, timed, resolved.deadline),
        });
      }
      return await this.recvLoop(
        lane,
        control,
        ep,
        requestedLen,
        isPeek,
        nonBlock,
        waitAll,
        timed,
        resolved.deadline,
      );
    });
  }

  private async recvLoop(
    lane: AttachedLane,
    control: ActiveOpControl,
    ep: KernelSocketEndpoint,
    requestedLen: number,
    isPeek: boolean,
    nonBlock: boolean,
    waitAll: boolean,
    timed: boolean,
    deadline: number,
  ): Promise<ReplySpec> {
    // Zero-length stream recv validates connected state & sticky SO_ERROR immediately without blocking (§4.7).
    if (requestedLen === 0) {
      if (ep.fdsClosed) return doneReply(EBADF);
      if (this.disposed || lane.detached) return doneReply(ECANCELED);
      const pendingErr = ep.takeSoError();
      if (pendingErr !== 0) return doneReply(pendingErr);
      if (ep.state !== SocketState.Connected) return doneReply(ENOTCONN);
      return doneReply(0, 0, NET_RECV_STOP);
    }
    while (ep.state === SocketState.Connecting) {
      if (ep.fdsClosed) return doneReply(EBADF);
      if (this.disposed || lane.detached) return doneReply(ECANCELED);
      if (isOpCancelled(lane, control)) return restartReply(timed);
      if (nonBlock) return doneReply(EAGAIN);
      const waitRes = await this.waitForProgress(lane, control, ep, timed, deadline);
      if (waitRes !== EndpointWake.Changed) return waitRes;
    }
    if (ep.fdsClosed) return doneReply(EBADF);
    if (this.disposed || lane.detached) return doneReply(ECANCELED);
    if (isOpCancelled(lane, control)) return restartReply(timed);
    if (ep.state !== SocketState.Connected) {
      const pendingErr = ep.takeSoError();
      return doneReply(pendingErr !== 0 ? pendingErr : ENOTCONN);
    }
    if (isPeek) {
      return this.recvPeek(lane, control, ep, requestedLen, nonBlock, waitAll, timed, deadline);
    }
    return this.recvConsume(lane, control, ep, requestedLen, nonBlock, waitAll, timed, deadline);
  }

  private createWaitAllTracker(
    lane: AttachedLane,
    control: ActiveOpControl,
    ep: KernelSocketEndpoint,
    cap: number,
    waitAll: boolean,
    timed: boolean,
    deadline: number,
  ): { record(): void; eligible(): number; stop(): void } {
    if (!waitAll) return { record: () => {}, eligible: () => 0, stop: () => {} };
    let observedEndOffset = 0;
    const record = () => {
      if (ep.queuedBytes > 0) {
        observedEndOffset = Math.max(
          observedEndOffset,
          Math.min(ep.recvHeadOffset + cap, ep.recvTailOffset),
        );
      }
    };
    const stop = ep.onStateChange(() => {
      if (this.disposed || lane.detached || ep.fdsClosed) return;
      if (isOpCancelled(lane, control)) return;
      if (timed && performance.now() >= deadline) return;
      record();
    });
    return {
      record,
      eligible: () => Math.max(0, Math.min(cap, observedEndOffset - ep.recvHeadOffset)),
      stop,
    };
  }

  private async recvPeek(
    lane: AttachedLane,
    control: ActiveOpControl,
    ep: KernelSocketEndpoint,
    requestedLen: number,
    nonBlock: boolean,
    waitAll: boolean,
    timed: boolean,
    deadline: number,
  ): Promise<ReplySpec> {
    const cap = Math.min(requestedLen, SOCKET_RECEIVE_WINDOW);
    const tracker = this.createWaitAllTracker(lane, control, ep, cap, waitAll, timed, deadline);
    try {
      return await this.runRecvLoop(
        lane,
        control,
        ep,
        cap,
        nonBlock,
        waitAll,
        timed,
        deadline,
        0,
        tracker,
        (maxLen) => this.commitPeekSnapshot(lane, ep, maxLen),
      );
    } finally {
      tracker.stop();
    }
  }

  private commitPeekSnapshot(
    lane: AttachedLane,
    ep: KernelSocketEndpoint,
    maxLen: number,
  ): ReplySpec {
    const snap = ep.peekBytes(maxLen);
    const firstLen = Math.min(snap.byteLength, NET_LANE_PAYLOAD_BYTES);
    if (snap.byteLength > firstLen) {
      lane.peekState = { bytes: snap, offset: firstLen, endpointId: ep.id };
    }
    return doneReply(0, snap.byteLength, firstLen, 0, 0, snap.subarray(0, firstLen));
  }

  private async recvConsume(
    lane: AttachedLane,
    control: ActiveOpControl,
    ep: KernelSocketEndpoint,
    requestedLen: number,
    nonBlock: boolean,
    waitAll: boolean,
    timed: boolean,
    deadline: number,
  ): Promise<ReplySpec> {
    const frameCap = Math.min(requestedLen, NET_LANE_PAYLOAD_BYTES);
    const tracker = this.createWaitAllTracker(
      lane,
      control,
      ep,
      frameCap,
      waitAll,
      timed,
      deadline,
    );
    try {
      return await this.runRecvLoop(
        lane,
        control,
        ep,
        frameCap,
        nonBlock,
        waitAll,
        timed,
        deadline,
        NET_RECV_STOP,
        tracker,
        (maxLen, forceStop, terminal) => {
          const data = ep.consumeBytes(maxLen);
          const mode = recvContinueMode(forceStop, terminal, nonBlock, waitAll, ep.queuedBytes);
          return doneReply(0, data.byteLength, mode, 0, 0, data);
        },
      );
    } finally {
      tracker.stop();
    }
  }

  private async runRecvLoop(
    lane: AttachedLane,
    control: ActiveOpControl,
    ep: KernelSocketEndpoint,
    cap: number,
    nonBlock: boolean,
    waitAll: boolean,
    timed: boolean,
    deadline: number,
    eofStopAfter: number,
    tracker: { record(): void; eligible(): number },
    commit: (maxLen: number, forceStop: boolean, terminal: boolean) => ReplySpec,
  ): Promise<ReplySpec> {
    const target = waitAll ? cap : 1;
    for (;;) {
      const abort = this.recvLoopGuard(lane, control, ep, timed);
      if (abort) {
        const eligible = tracker.eligible();
        if (abort.kind !== NET_REPLY_DONE && eligible > 0 && ep.queuedBytes > 0) {
          return commit(eligible, true, false);
        }
        return abort;
      }
      if (timed && performance.now() >= deadline) {
        const eligible = tracker.eligible();
        if (eligible > 0 && ep.queuedBytes > 0) return commit(eligible, true, false);
        return doneReply(EAGAIN);
      }
      const terminal = isEndpointTerminal(ep);
      if (ep.queuedBytes >= target || (ep.queuedBytes > 0 && (nonBlock || terminal))) {
        return commit(cap, false, terminal);
      }
      if (ep.queuedBytes === 0 && terminal) return recvTerminalReply(ep, eofStopAfter);
      if (nonBlock) return doneReply(EAGAIN);
      tracker.record();
      const waitRes = await this.waitForProgress(lane, control, ep, timed, deadline);
      if (waitRes === EndpointWake.Changed) continue;
      const closed = this.recvWaitClosedReply(lane, ep);
      if (closed) return closed;
      const eligible = tracker.eligible();
      if (eligible > 0 && ep.queuedBytes > 0) return commit(eligible, true, false);
      return waitRes;
    }
  }

  private recvLoopGuard(
    lane: AttachedLane,
    control: ActiveOpControl,
    ep: KernelSocketEndpoint,
    timed: boolean,
  ): ReplySpec | undefined {
    if (ep.fdsClosed) return doneReply(EBADF);
    if (this.disposed || lane.detached) return doneReply(ECANCELED);
    if (isOpCancelled(lane, control)) return restartReply(timed);
    return undefined;
  }

  private recvWaitClosedReply(lane: AttachedLane, ep: KernelSocketEndpoint): ReplySpec | undefined {
    if (ep.fdsClosed) return doneReply(EBADF);
    if (this.disposed || lane.detached) return doneReply(ECANCELED);
    return undefined;
  }

  private opPeekNext(lane: AttachedLane, chunkCap: number): ReplySpec {
    if (this.disposed || lane.detached || lane.forkFenced) return doneReply(ECANCELED);
    const peek = lane.peekState;
    if (!peek) return doneReply(EINVAL);
    const remaining = peek.bytes.byteLength - peek.offset;
    const take = Math.max(0, Math.min(remaining, chunkCap, NET_LANE_PAYLOAD_BYTES));
    const slice = peek.bytes.subarray(peek.offset, peek.offset + take);
    peek.offset += take;
    if (peek.offset >= peek.bytes.byteLength) lane.peekState = undefined;
    return doneReply(0, take, peek.bytes.byteLength - peek.offset, 0, 0, slice);
  }

  private opShutdown(lane: AttachedLane, how: number): Promise<ReplySpec> {
    return this.withClaim(lane, SlotAccess.SHUTDOWN, (claimed) => {
      return doneReply(claimed.endpoint.shutdown(how));
    });
  }

  private opPollReadiness(lane: AttachedLane, watch: boolean): Promise<ReplySpec> {
    return this.withClaim(lane, SlotAccess.POLL, (claimed) => {
      const ep = claimed.endpoint;
      if (watch && !lane.pollWatches.has(ep.id)) {
        const unsub = ep.onStateChange(() => {
          wakeSocketWord(lane.pollNotify);
          wakeSocketWord(lane.park);
          if (lane.externalPollWake) wakeSocketWord(lane.externalPollWake);
        });
        lane.pollWatches.set(ep.id, unsub);
      }
      const r = ep.readiness();
      let mask = 0;
      if (r.readable) mask |= NET_POLL_READABLE;
      if (r.writable) mask |= NET_POLL_WRITABLE;
      if (r.hangup) mask |= NET_POLL_HANGUP;
      if (r.error) mask |= NET_POLL_ERROR;
      return doneReply(0, mask, ep.peekSoError());
    });
  }

  private async waitForProgress(
    lane: AttachedLane,
    control: ActiveOpControl,
    ep: KernelSocketEndpoint,
    timed: boolean,
    deadline: number,
  ): Promise<typeof EndpointWake.Changed | ReplySpec> {
    if (isOpCancelled(lane, control)) return restartReply(timed);
    let remaining = 0;
    if (timed) {
      remaining = deadline - performance.now();
      if (remaining <= 0) return doneReply(EAGAIN);
    }
    const reason = await this.waitEndpointChange(
      lane,
      control,
      ep,
      remaining,
      timed ? deadline : 0,
    );
    if (reason === EndpointWake.Timeout) return doneReply(EAGAIN);
    if (reason === EndpointWake.Cancelled) return restartReply(timed);
    if (reason === EndpointWake.Detached) return doneReply(ECANCELED);
    return EndpointWake.Changed;
  }

  private waitEndpointChange(
    lane: AttachedLane,
    control: ActiveOpControl,
    ep: KernelSocketEndpoint,
    timeoutMs: number,
    deadline = 0,
  ): Promise<EndpointWake> {
    if (this.disposed || lane.detached) return Promise.resolve(OpInterrupt.Detached);
    if (isOpCancelled(lane, control)) return Promise.resolve(OpInterrupt.Cancelled);
    const deferred = Promise.withResolvers<EndpointWake>();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (reason: EndpointWake) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      control.onCancel = undefined;
      unsub();
      deferred.resolve(reason);
    };
    const unsub = ep.onStateChange(() => {
      if (this.disposed || lane.detached) return finish(OpInterrupt.Detached);
      if (isOpCancelled(lane, control)) return finish(OpInterrupt.Cancelled);
      if (deadline > 0 && performance.now() >= deadline) return finish(EndpointWake.Timeout);
      finish(EndpointWake.Changed);
    });
    control.onCancel = () =>
      finish(lane.detached || this.disposed ? OpInterrupt.Detached : OpInterrupt.Cancelled);
    if (timeoutMs > 0) timer = setTimeout(() => finish(EndpointWake.Timeout), timeoutMs);
    if (isOpCancelled(lane, control)) {
      finish(lane.detached || this.disposed ? OpInterrupt.Detached : OpInterrupt.Cancelled);
    }
    return deferred.promise;
  }
}

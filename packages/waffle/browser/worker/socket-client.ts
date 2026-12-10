import { EBADF, EINTR, EINVAL, EIO, EMSGSIZE, EPIPE } from "../../core/control/errno.js";
import { FT_SOCKET, FT_SOCKET_DGRAM } from "../../core/wasi/constants.js";
import type { Readiness, Stream } from "../../core/descriptors.js";
import { Riflags, type StreamReceive } from "../../core/sock-flags.js";
import {
  resolveSocketDatagram,
  type DescriptorControl,
  type FileHandle,
} from "../../core/filesystem.js";
import {
  atomicsLoad,
  atomicsStore,
  atomicsWait,
  closePort,
  Int32ArrayConstructor,
  isSharedArrayBuffer,
  postPortMessage,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
  typedArraySet,
  typedArraySubarray,
  Uint8ArrayConstructor,
} from "../../proc/intrinsics.ts";
import {
  RestartClass,
  RestartError,
  runInterruptibleImport,
  type RestartClassValue,
  type SignalDispatcherHandle,
} from "../../core/control/signal-restart.js";
import {
  NET_ADDR_BYTES,
  NET_ADDR_BYTE_OFFSET,
  NET_DATAGRAM_MAX,
  NET_LANE_HEADER_BYTES,
  NET_LANE_HEADER_WORDS,
  NET_LANE_PAYLOAD_BYTES,
  NET_RECV_CONTINUE_NONBLOCK,
  NET_RECV_STOP,
  NET_MSG_DONTWAIT,
  NET_MSG_NOSIGNAL,
  NET_MSG_PEEK,
  NET_MSG_TRUNC,
  NET_MSG_WAITALL,
  NET_POLL_ERROR,
  NET_POLL_HANGUP,
  NET_POLL_READABLE,
  NET_POLL_WRITABLE,
  NET_REPLY_DONE,
  NET_REPLY_RESTART,
  NET_SEND_FLAG_NONBLOCK,
  NET_SOCK_NONBLOCK,
  NET_STATE_DONE,
  NET_STATE_IDLE,
  NET_STATE_PENDING,
  NET_WORD_ADDR_LEN,
  NET_WORD_ARG0,
  NET_WORD_ARG1,
  NET_WORD_ARG2,
  NET_WORD_ARG3,
  NET_CANCEL_CLEAR,
  NET_CANCEL_SET,
  NET_CLOSED_LIVE,
  NET_NO_FD,
  NET_NO_GRANT,
  NET_WORD_CANCEL,
  NET_WORD_CLOSED,
  NET_WORD_DESC_ID,
  NET_WORD_FD,
  NET_WORD_INCARNATION,
  NET_WORD_OP,
  NET_WORD_PARK,
  NET_WORD_PAYLOAD_LEN,
  NET_WORD_POLL_NOTIFY,
  NET_WORD_REPLY_ERRNO,
  NET_WORD_REPLY_KIND,
  NET_WORD_REPLY_LEN,
  NET_WORD_REPLY_VAL0,
  NET_WORD_REPLY_VAL1,
  NET_WORD_REPLY_VAL2,
  NET_WORD_REPLY_VAL3,
  NET_WORD_SEQ,
  NET_WORD_STATE,
  NetOp,
  type NetOpCode,
  type SocketLaneConnection,
  type SocketLaneMessage,
  netWordByteOffset,
} from "../net/socket-lane-layout.js";
import { SLOT_CLOSED } from "../../core/slot-closed.js";
import { slotGenerationPublishing } from "../../vfs/kernel/slot-table.js";

const WASI_FDFLAG_NONBLOCK = 0x04;
const NO_POST_EFFECT = { postEffect: false } as const;

function replyRestartClass(replyKind: number): RestartClassValue {
  return replyKind === NET_REPLY_RESTART ? RestartClass.SYS : RestartClass.NOHAND;
}

export interface SocketDescriptorGrant {
  readonly kernelFd: number;
  readonly descId: number;
  readonly slotIncarnation: number;
}

export interface KernelSocketClientOptions {
  readonly connection: SocketLaneConnection;
  /** Per-Worker 4-byte park word (defaults to `NET_WORD_PARK` inside `connection.lane`). */
  readonly park?: Int32Array;
  checkActive(): void;
  /** Non-blocking fatal check that never parks for job-stop during a live request (I10). */
  checkFatal?(): void;
  /** Non-blocking job-stop probe during a live request; triggers cancel before parking (I10). */
  isJobStopped?(): boolean;
  /** Parks while job-stopped after the live request has settled (I10). */
  parkIfJobStopped?(): void;
  interruptPending(): boolean;
  /** Mask-aware `SIGPIPE` publisher invoked on `EPIPE` without `MSG_NOSIGNAL`. */
  raiseSigpipe(): void;
  /** Canonical per-image signal dispatcher replacing pre-S1 restart hooks. */
  readonly signalDispatcher?: SignalDispatcherHandle;
}

interface RawReply {
  readonly kind: number;
  readonly errno: number;
  readonly val0: number;
  readonly val1: number;
  readonly val2: number;
  readonly val3: number;
  readonly payloadLen: number;
  /** Bytes of wire socket address the reply left in the reserved address region. */
  readonly addressLen: number;
}

export interface SocketCreateResult {
  readonly errno: number;
  readonly kernelFd: number;
  readonly slotIncarnation: number;
  readonly cloexec: boolean;
  readonly nonBlock: boolean;
}

export interface SocketPairResult {
  readonly errno: number;
  readonly fd0: number;
  readonly inc0: number;
  readonly fd1: number;
  readonly inc1: number;
}

export interface SocketAcceptResult extends SocketCreateResult {
  readonly peerAddr: Uint8Array;
}

export interface SocketBytesResult {
  readonly errno: number;
  readonly bytes: Uint8Array;
}

export interface SocketCountResult {
  readonly errno: number;
  readonly count: number;
}

/** A receive: bytes copied, the whole datagram's length, output flags and its source address. */
export interface SocketRecvResult extends SocketCountResult {
  /** The full datagram length; equal to `count` for a stream. */
  readonly length: number;
  /** Output `MSG_*` flags (`MSG_TRUNC` when a datagram did not fit). */
  readonly flags: number;
  /** Wire source address of a datagram; empty for a stream. */
  readonly address: Uint8Array;
}

/** The receive ops: RECVFROM also returns the datagram's source address. */
type RecvOp = typeof NetOp.RECV | typeof NetOp.RECVFROM;

const NO_ADDRESS = new Uint8ArrayConstructor(0);

export interface SocketReadinessResult {
  readonly errno: number;
  readonly mask: number;
  readonly soError: number;
}

function gatherChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (let i = 0; i < chunks.length; i++) total += typedArrayLength(chunks[i]!);
  if (total === 0) return new Uint8ArrayConstructor(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8ArrayConstructor(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    typedArraySet(out, chunk, offset);
    offset += typedArrayLength(chunk);
  }
  return out;
}

function scatterBytes(source: Uint8Array, length: number, chunks: readonly Uint8Array[]): number {
  let offset = 0;
  for (let i = 0; i < chunks.length && offset < length; i++) {
    const dst = chunks[i]!;
    const take = Math.min(typedArrayLength(dst), length - offset);
    if (take > 0) {
      typedArraySet(dst, typedArraySubarray(source, offset, offset + take), 0);
      offset += take;
    }
  }
  return offset;
}

/** One lane frame of a send: its flags, call, the whole send's length and destination. */
interface SendFrame {
  readonly flags: number;
  readonly callId: number;
  readonly total: number;
  readonly to: Uint8Array | undefined;
}

function interruptedRecv(): SocketRecvResult {
  return { errno: EINTR, count: 0, length: 0, flags: 0, address: NO_ADDRESS };
}

function totalChunkLength(chunks: readonly Uint8Array[]): number {
  let total = 0;
  for (let i = 0; i < chunks.length; i++) total += typedArrayLength(chunks[i]!);
  return total;
}

/**
 * Guest-Worker synchronous client for the 68 KiB `runtime_net` shared lane.
 * Blocks strictly on the per-lane non-recycled `NET_WORD_PARK` word via `Atomics.wait`
 * (zero 10 ms poll loops, zero backstop timers) with I10 cancel-before-effect and restart hooks.
 */
export class KernelSocketClient {
  readonly park: Int32Array;
  readonly pollNotify: Int32Array;
  private readonly lanePark: Int32Array;
  private readonly words: Int32Array;
  private readonly payload: Uint8Array;
  /** The reserved address region of the lane header. */
  private readonly address: Uint8Array;
  private readonly port: MessagePort;
  private readonly checkActive: () => void;
  private readonly checkFatal: (() => void) | undefined;
  private readonly isJobStopped: (() => boolean) | undefined;
  private readonly parkIfJobStopped: (() => void) | undefined;
  private readonly interruptPending: () => boolean;
  private readonly raiseSigpipe: () => void;
  private readonly signalDispatcher: SignalDispatcherHandle | undefined;
  private nextSeq = 1;
  private nextCallId = 1;
  private disposed = false;
  private pollWatched = false;
  private pollWakeCount = 0;

  constructor(options: KernelSocketClientOptions) {
    const sab = options.connection.lane;
    this.words = new Int32ArrayConstructor(sab, 0, NET_LANE_HEADER_WORDS);
    this.lanePark = new Int32ArrayConstructor(sab, netWordByteOffset(NET_WORD_PARK), 1);
    this.park = options.park ?? this.lanePark;
    this.pollNotify = new Int32ArrayConstructor(sab, netWordByteOffset(NET_WORD_POLL_NOTIFY), 1);
    this.payload = new Uint8ArrayConstructor(sab, NET_LANE_HEADER_BYTES, NET_LANE_PAYLOAD_BYTES);
    this.address = new Uint8ArrayConstructor(sab, NET_ADDR_BYTE_OFFSET, NET_ADDR_BYTES);
    this.port = options.connection.port;
    this.checkActive = options.checkActive;
    this.checkFatal = options.checkFatal;
    this.isJobStopped = options.isJobStopped;
    this.parkIfJobStopped = options.parkIfJobStopped;
    this.interruptPending = options.interruptPending;
    this.raiseSigpipe = options.raiseSigpipe;
    this.signalDispatcher = options.signalDispatcher;
  }

  socket(domain: number, typeWithFlags: number, protocol: number): SocketCreateResult {
    const reply = this.request(
      NetOp.SOCKET,
      undefined,
      domain,
      typeWithFlags,
      protocol,
      0,
      undefined,
      false,
    );
    return {
      errno: reply.errno,
      kernelFd: reply.val0,
      slotIncarnation: reply.val1 >>> 0,
      cloexec: reply.val2 !== 0,
      nonBlock: reply.val3 !== 0,
    };
  }

  socketpair(domain: number, typeWithFlags: number, protocol: number): SocketPairResult {
    const reply = this.request(
      NetOp.SOCKETPAIR,
      undefined,
      domain,
      typeWithFlags,
      protocol,
      0,
      undefined,
      false,
    );
    return {
      errno: reply.errno,
      fd0: reply.val0,
      inc0: reply.val1 >>> 0,
      fd1: reply.val2,
      inc1: reply.val3 >>> 0,
    };
  }

  bind(grant: SocketDescriptorGrant, addrBytes: Uint8Array): number {
    if (typedArrayLength(addrBytes) > NET_LANE_PAYLOAD_BYTES) return EINVAL;
    return this.request(NetOp.BIND, grant, 0, 0, 0, 0, addrBytes, false).errno;
  }

  listen(grant: SocketDescriptorGrant, backlog: number): number {
    return this.request(NetOp.LISTEN, grant, backlog, 0, 0, 0, undefined, false).errno;
  }

  connect(grant: SocketDescriptorGrant, addrBytes: Uint8Array): number {
    if (typedArrayLength(addrBytes) > NET_LANE_PAYLOAD_BYTES) return EINVAL;
    return runInterruptibleImport(
      this.signalDispatcher,
      () => {
        const reply = this.request(NetOp.CONNECT, grant, 0, 0, 0, 0, addrBytes, true);
        if (reply.kind !== NET_REPLY_DONE) throw new RestartError(replyRestartClass(reply.kind));
        return reply.errno;
      },
      () => EINTR,
      NO_POST_EFFECT,
    );
  }

  accept4(grant: SocketDescriptorGrant, flags: number): SocketAcceptResult {
    return runInterruptibleImport(
      this.signalDispatcher,
      () => {
        const reply = this.request(NetOp.ACCEPT4, grant, flags, 0, 0, 0, undefined, true);
        if (reply.kind !== NET_REPLY_DONE) throw new RestartError(replyRestartClass(reply.kind));
        const peerAddr = this.copyReplyPayload(reply.payloadLen);
        return {
          errno: reply.errno,
          kernelFd: reply.val0,
          slotIncarnation: reply.val1 >>> 0,
          cloexec: reply.val2 !== 0,
          nonBlock: reply.val3 !== 0,
          peerAddr,
        };
      },
      () => ({
        errno: EINTR,
        kernelFd: -1,
        slotIncarnation: 0,
        cloexec: false,
        nonBlock: false,
        peerAddr: new Uint8ArrayConstructor(0),
      }),
      NO_POST_EFFECT,
    );
  }

  getsockname(grant: SocketDescriptorGrant): SocketBytesResult {
    const reply = this.request(NetOp.GETSOCKNAME, grant, 0, 0, 0, 0, undefined, false);
    return {
      errno: reply.errno,
      bytes:
        reply.errno === 0 ? this.copyReplyPayload(reply.payloadLen) : new Uint8ArrayConstructor(0),
    };
  }

  getpeername(grant: SocketDescriptorGrant): SocketBytesResult {
    const reply = this.request(NetOp.GETPEERNAME, grant, 0, 0, 0, 0, undefined, false);
    return {
      errno: reply.errno,
      bytes:
        reply.errno === 0 ? this.copyReplyPayload(reply.payloadLen) : new Uint8ArrayConstructor(0),
    };
  }

  getsockopt(grant: SocketDescriptorGrant, level: number, optname: number): SocketBytesResult {
    const reply = this.request(NetOp.GETSOCKOPT, grant, level, optname, 0, 0, undefined, false);
    return {
      errno: reply.errno,
      bytes:
        reply.errno === 0 ? this.copyReplyPayload(reply.payloadLen) : new Uint8ArrayConstructor(0),
    };
  }

  setsockopt(
    grant: SocketDescriptorGrant,
    level: number,
    optname: number,
    valueBytes: Uint8Array,
  ): number {
    if (typedArrayLength(valueBytes) > NET_LANE_PAYLOAD_BYTES) return EINVAL;
    return this.request(NetOp.SETSOCKOPT, grant, level, optname, 0, 0, valueBytes, false).errno;
  }

  /**
   * Send `data`, to `to` (a wire socket address) when given. A stream splits it into lane
   * frames; a datagram socket takes it whole from the first frame, which names the total.
   */
  send(
    grant: SocketDescriptorGrant,
    data: Uint8Array,
    flags: number,
    propagateRestart = false,
    to?: Uint8Array,
  ): SocketCountResult {
    const total = typedArrayLength(data);
    if (total === 0) {
      return this.finishSendSingle(grant, data, flags, propagateRestart, to);
    }
    const callId = this.allocateCallId();
    let frameFlags = flags;
    let offset = 0;
    while (offset < total) {
      const end = Math.min(total, offset + NET_LANE_PAYLOAD_BYTES);
      const chunkLen = end - offset;
      const chunk = typedArraySubarray(data, offset, end);
      const frame = { flags: frameFlags, callId, total, to };
      const step = this.sendFrame(grant, frame, chunk, offset, propagateRestart);
      if (step.done) return step.result;
      offset += step.written;
      if (step.written < chunkLen) return { errno: 0, count: offset };
      if (step.nextNonblock) frameFlags |= NET_MSG_DONTWAIT;
    }
    return { errno: 0, count: offset };
  }

  /** Receive into `out`. A datagram socket takes one whole record per call, even when empty. */
  recv(
    grant: SocketDescriptorGrant,
    out: Uint8Array,
    flags: number,
    propagateRestart = false,
    op: RecvOp = NetOp.RECV,
  ): SocketRecvResult {
    const requested = typedArrayLength(out);
    if (requested === 0) return this.recvEmpty(grant, flags, propagateRestart, op);
    if ((flags & NET_MSG_PEEK) !== 0) {
      return this.recvPeek(grant, out, flags, propagateRestart, op);
    }
    return this.recvConsume(grant, out, flags, propagateRestart, op);
  }

  /**
   * Zero capacity. A stream answers at once; a datagram socket parks until a record arrives and
   * takes it, so the request is interruptible like any other receive.
   */
  private recvEmpty(
    grant: SocketDescriptorGrant,
    flags: number,
    propagateRestart: boolean,
    op: RecvOp,
  ): SocketRecvResult {
    const callId = this.allocateCallId();
    return this.runSocketAttempt(
      propagateRestart,
      () => {
        const reply = this.request(op, grant, 0, flags, callId, 0, undefined, true);
        if (reply.kind !== NET_REPLY_DONE) throw new RestartError(replyRestartClass(reply.kind));
        return this.recvResult(reply, 0);
      },
      () => interruptedRecv(),
    );
  }

  /** Result of the reply that ended a receive with `count` bytes copied. */
  private recvResult(reply: RawReply, count: number): SocketRecvResult {
    if (reply.errno !== 0)
      return { errno: reply.errno, count: 0, length: 0, flags: 0, address: NO_ADDRESS };
    const addressLen = Math.min(reply.addressLen, NET_ADDR_BYTES);
    const address = addressLen > 0 ? this.copyAddress(addressLen) : NO_ADDRESS;
    return { errno: 0, count, length: Math.max(count, reply.val2), flags: reply.val3, address };
  }

  private copyAddress(length: number): Uint8Array {
    const out = new Uint8ArrayConstructor(length);
    typedArraySet(out, typedArraySubarray(this.address, 0, length), 0);
    return out;
  }

  shutdown(grant: SocketDescriptorGrant, how: number): number {
    return this.request(NetOp.SHUTDOWN, grant, how, 0, 0, 0, undefined, false).errno;
  }

  pollReadiness(grant: SocketDescriptorGrant, watch: boolean): SocketReadinessResult {
    const reply = this.request(
      NetOp.POLL_READINESS,
      grant,
      watch ? 1 : 0,
      0,
      0,
      0,
      undefined,
      false,
    );
    if (watch && reply.errno === 0) this.pollWatched = true;
    return { errno: reply.errno, mask: reply.val0, soError: reply.val1 >>> 0 };
  }

  pollUnwatch(): void {
    if (this.disposed || !this.pollWatched) return;
    this.pollWatched = false;
    this.post({ type: "poll-unwatch" });
  }

  registerPollWake(wake: Int32Array): (() => void) | undefined {
    if (this.disposed) return undefined;
    const buffer = typedArrayBuffer(wake);
    if (!isSharedArrayBuffer(buffer) || typedArrayLength(wake) !== 1) return undefined;
    const byteOffset = typedArrayByteOffset(wake);
    this.pollWakeCount++;
    this.post({ type: "poll-wake", wake: buffer, byteOffset });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.pollWakeCount--;
      if (!this.disposed && this.pollWakeCount <= 0) {
        this.pollWakeCount = 0;
        this.post({ type: "poll-wake-clear" });
      }
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    closePort(this.port);
  }

  private allocateCallId(): number {
    let id = this.nextCallId++ | 0;
    if (id === 0) id = this.nextCallId++ | 0;
    return id;
  }

  private runSocketAttempt<T>(propagateRestart: boolean, op: () => T, onInterrupted: () => T): T {
    if (propagateRestart) return op();
    return runInterruptibleImport(this.signalDispatcher, op, onInterrupted, NO_POST_EFFECT);
  }

  private sendFrame(
    grant: SocketDescriptorGrant,
    frame: SendFrame,
    chunk: Uint8Array,
    offset: number,
    propagateRestart: boolean,
  ):
    | { readonly done: true; readonly result: SocketCountResult }
    | { readonly done: false; readonly written: number; readonly nextNonblock: boolean } {
    const frameFlags = frame.flags;
    const op = frame.to ? NetOp.SENDTO : NetOp.SEND;
    return this.runSocketAttempt(
      propagateRestart,
      () => {
        const reply = this.request(
          op,
          grant,
          frameFlags,
          frame.callId,
          frame.total,
          0,
          chunk,
          true,
          frame.to,
        );
        if (reply.kind !== NET_REPLY_DONE) {
          if (offset > 0) return { done: true, result: { errno: 0, count: offset } };
          throw new RestartError(replyRestartClass(reply.kind));
        }
        if (reply.errno !== 0) {
          if (offset > 0) return { done: true, result: { errno: 0, count: offset } };
          return { done: true, result: this.handleSendErrno(reply.errno, frameFlags) };
        }
        return {
          done: false,
          written: reply.val0,
          nextNonblock: reply.val1 === NET_SEND_FLAG_NONBLOCK,
        };
      },
      () => ({ done: true, result: { errno: EINTR, count: 0 } }),
    );
  }

  private finishSendSingle(
    grant: SocketDescriptorGrant,
    data: Uint8Array,
    flags: number,
    propagateRestart: boolean,
    to: Uint8Array | undefined,
  ): SocketCountResult {
    const op = to ? NetOp.SENDTO : NetOp.SEND;
    return this.runSocketAttempt(
      propagateRestart,
      () => {
        const reply = this.request(op, grant, flags, 0, 0, 0, data, true, to);
        if (reply.kind !== NET_REPLY_DONE) throw new RestartError(replyRestartClass(reply.kind));
        if (reply.errno !== 0) return this.handleSendErrno(reply.errno, flags);
        return { errno: 0, count: reply.val0 };
      },
      () => ({ errno: EINTR, count: 0 }),
    );
  }

  private handleSendErrno(errno: number, flags: number): SocketCountResult {
    if (errno === EPIPE && (flags & NET_MSG_NOSIGNAL) === 0) {
      this.raiseSigpipe();
      this.checkActive();
    }
    return { errno, count: 0 };
  }

  private recvPeek(
    grant: SocketDescriptorGrant,
    out: Uint8Array,
    flags: number,
    propagateRestart: boolean,
    op: RecvOp,
  ): SocketRecvResult {
    const requested = typedArrayLength(out);
    return this.runSocketAttempt(
      propagateRestart,
      () => {
        const reply = this.request(op, grant, requested, flags, 0, 0, undefined, true);
        if (reply.kind !== NET_REPLY_DONE) throw new RestartError(replyRestartClass(reply.kind));
        if (reply.errno !== 0) return this.recvResult(reply, 0);
        // The address is copied before PEEK_NEXT replies reuse the lane header.
        const first = this.recvResult(reply, 0);
        const totalSnap = Math.min(reply.val0, requested);
        let copied = Math.min(reply.payloadLen, totalSnap);
        if (copied > 0) {
          typedArraySet(out, typedArraySubarray(this.payload, 0, copied), 0);
        }
        while (copied < totalSnap) {
          const next = this.request(
            NetOp.PEEK_NEXT,
            undefined,
            totalSnap - copied,
            0,
            0,
            0,
            undefined,
            false,
          );
          if (next.errno !== 0 || next.payloadLen === 0) break;
          const take = Math.min(next.payloadLen, totalSnap - copied);
          typedArraySet(out, typedArraySubarray(this.payload, 0, take), copied);
          copied += take;
        }
        return { ...first, count: copied, length: Math.max(copied, first.length) };
      },
      () => interruptedRecv(),
    );
  }

  private recvConsumeFrame(
    grant: SocketDescriptorGrant,
    out: Uint8Array,
    frameCap: number,
    frameFlags: number,
    callId: number,
    copied: number,
    remaining: number,
    propagateRestart: boolean,
    op: RecvOp,
  ):
    | { readonly done: true; readonly result: SocketRecvResult }
    | {
        readonly done: false;
        readonly taken: number;
        readonly stop: boolean;
        readonly nextNonblock: boolean;
        readonly reply: SocketRecvResult;
      } {
    const partial = (): SocketRecvResult => ({
      errno: 0,
      count: copied,
      length: copied,
      flags: 0,
      address: NO_ADDRESS,
    });
    return this.runSocketAttempt(
      propagateRestart,
      () => {
        const reply = this.request(op, grant, frameCap, frameFlags, callId, 0, undefined, true);
        if (reply.kind !== NET_REPLY_DONE) {
          if (copied > 0) return { done: true, result: partial() };
          throw new RestartError(replyRestartClass(reply.kind));
        }
        if (reply.errno !== 0) {
          if (copied > 0) return { done: true, result: partial() };
          return { done: true, result: this.recvResult(reply, 0) };
        }
        const take = Math.min(reply.payloadLen, remaining);
        if (take > 0) {
          typedArraySet(out, typedArraySubarray(this.payload, 0, take), copied);
        }
        return {
          done: false,
          taken: take,
          stop: take === 0 || reply.val1 === NET_RECV_STOP,
          nextNonblock: reply.val1 === NET_RECV_CONTINUE_NONBLOCK,
          reply: this.recvResult(reply, take),
        };
      },
      () => ({ done: true, result: interruptedRecv() }),
    );
  }

  private recvConsume(
    grant: SocketDescriptorGrant,
    out: Uint8Array,
    flags: number,
    propagateRestart: boolean,
    op: RecvOp,
  ): SocketRecvResult {
    const requested = typedArrayLength(out);
    const callId = this.allocateCallId();
    let frameFlags = flags;
    let copied = 0;
    let first: SocketRecvResult | undefined;
    while (copied < requested) {
      const remaining = requested - copied;
      const frameCap = Math.min(remaining, NET_LANE_PAYLOAD_BYTES);
      const step = this.recvConsumeFrame(
        grant,
        out,
        frameCap,
        frameFlags,
        callId,
        copied,
        remaining,
        propagateRestart,
        op,
      );
      if (step.done) return step.result;
      first ??= step.reply;
      copied += step.taken;
      if (step.stop) break;
      if (step.nextNonblock) frameFlags |= NET_MSG_DONTWAIT;
    }
    const head = first ?? interruptedRecv();
    return { ...head, errno: 0, count: copied, length: Math.max(copied, head.length) };
  }

  private copyReplyPayload(length: number): Uint8Array {
    if (length <= 0) return new Uint8ArrayConstructor(0);
    const clamped = Math.min(length, NET_LANE_PAYLOAD_BYTES);
    const out = new Uint8ArrayConstructor(clamped);
    typedArraySet(out, typedArraySubarray(this.payload, 0, clamped), 0);
    return out;
  }

  private post(message: SocketLaneMessage): void {
    postPortMessage(this.port, message);
  }

  private errorReply(errno: number): RawReply {
    return {
      kind: NET_REPLY_DONE,
      errno,
      val0: 0,
      val1: 0,
      val2: 0,
      val3: 0,
      payloadLen: 0,
      addressLen: 0,
    };
  }

  private request(
    op: NetOpCode,
    grant: SocketDescriptorGrant | undefined,
    arg0: number,
    arg1: number,
    arg2: number,
    arg3: number,
    payload: Uint8Array | undefined,
    interruptible: boolean,
    address?: Uint8Array,
  ): RawReply {
    for (;;) {
      this.checkActive();
      if (this.disposed) return this.errorReply(EBADF);
      const closedErrno = atomicsLoad(this.words, NET_WORD_CLOSED);
      if (closedErrno !== NET_CLOSED_LIVE) return this.errorReply(closedErrno);
      const seq = this.nextSeq++;
      const payloadLen = payload ? typedArrayLength(payload) : 0;
      if (payload && payloadLen > 0) {
        typedArraySet(this.payload, payload, 0);
      }
      const addressLen = address ? Math.min(typedArrayLength(address), NET_ADDR_BYTES) : 0;
      if (address && addressLen > 0)
        typedArraySet(this.address, typedArraySubarray(address, 0, addressLen), 0);
      atomicsStore(this.words, NET_WORD_ADDR_LEN, addressLen);
      atomicsStore(this.words, NET_WORD_CANCEL, NET_CANCEL_CLEAR);
      atomicsStore(this.words, NET_WORD_SEQ, seq);
      atomicsStore(this.words, NET_WORD_OP, op);
      atomicsStore(this.words, NET_WORD_FD, grant ? grant.kernelFd : NET_NO_FD);
      atomicsStore(this.words, NET_WORD_DESC_ID, grant ? grant.descId : NET_NO_GRANT);
      atomicsStore(this.words, NET_WORD_INCARNATION, grant ? grant.slotIncarnation : NET_NO_GRANT);
      atomicsStore(this.words, NET_WORD_ARG0, arg0 | 0);
      atomicsStore(this.words, NET_WORD_ARG1, arg1 | 0);
      atomicsStore(this.words, NET_WORD_ARG2, arg2 | 0);
      atomicsStore(this.words, NET_WORD_ARG3, arg3 | 0);
      atomicsStore(this.words, NET_WORD_PAYLOAD_LEN, payloadLen);
      atomicsStore(this.words, NET_WORD_STATE, NET_STATE_PENDING);
      this.post({ type: "request", seq });
      const waitWord = op === NetOp.POLL_READINESS ? this.lanePark : this.park;
      const waited = this.waitReply(seq, interruptible, waitWord);
      if (waited.stoppedByJob && waited.reply.kind !== NET_REPLY_DONE) {
        this.parkIfJobStopped?.();
        if (interruptible && this.interruptPending()) return waited.reply;
        continue;
      }
      if (this.isJobStopped?.() === true) {
        this.parkIfJobStopped?.();
      }
      return waited.reply;
    }
  }

  /**
   * Timer-free blocking wait on the Worker's park word:
   * samples `parkSeq` BEFORE checking state/signals/fatal/stop, cancels before parking for
   * job-stop (never parking with a live request on the router, I10), and uses zero 10 ms polls.
   */
  private pollCancelTrigger(
    seq: number,
    interruptible: boolean,
  ): {
    readonly cancelled: boolean;
    readonly stoppedByJob: boolean;
    readonly hasFatal: boolean;
    readonly fatalError: unknown;
    readonly doneNow: boolean;
  } {
    let hasFatal = false;
    let fatalError: unknown;
    try {
      if (this.checkFatal) this.checkFatal();
      else if (!this.isJobStopped) this.checkActive();
    } catch (error) {
      fatalError = error;
      hasFatal = true;
    }
    const stopped = !hasFatal && interruptible && this.isJobStopped?.() === true;
    const interrupted = !hasFatal && interruptible && this.interruptPending();
    if (!hasFatal && !stopped && !interrupted) {
      return {
        cancelled: false,
        stoppedByJob: false,
        hasFatal: false,
        fatalError: undefined,
        doneNow: false,
      };
    }
    atomicsStore(this.words, NET_WORD_CANCEL, NET_CANCEL_SET);
    this.post({ type: "cancel", seq });
    return {
      cancelled: true,
      stoppedByJob: stopped && !interrupted,
      hasFatal,
      fatalError,
      doneNow: atomicsLoad(this.words, NET_WORD_STATE) === NET_STATE_DONE,
    };
  }

  private waitReply(
    seq: number,
    interruptible: boolean,
    waitWord: Int32Array,
  ): { readonly reply: RawReply; readonly stoppedByJob: boolean } {
    let cancelSent = false;
    let stoppedByJob = false;
    let fatalError: unknown;
    let hasFatal = false;
    for (;;) {
      const parkSeq = atomicsLoad(waitWord, NET_WORD_PARK);
      if (atomicsLoad(this.words, NET_WORD_STATE) === NET_STATE_DONE) break;
      const closedErrno = atomicsLoad(this.words, NET_WORD_CLOSED);
      if (closedErrno !== NET_CLOSED_LIVE) {
        atomicsStore(this.words, NET_WORD_STATE, NET_STATE_IDLE);
        if (hasFatal) throw fatalError;
        return { reply: this.errorReply(closedErrno), stoppedByJob: false };
      }
      const trigger = cancelSent ? undefined : this.pollCancelTrigger(seq, interruptible);
      if (trigger?.cancelled) {
        cancelSent = true;
        stoppedByJob = trigger.stoppedByJob;
        hasFatal = trigger.hasFatal;
        fatalError = trigger.fatalError;
        if (trigger.doneNow) break;
      }
      atomicsWait(waitWord, NET_WORD_PARK, parkSeq);
    }
    const reply: RawReply = {
      kind: atomicsLoad(this.words, NET_WORD_REPLY_KIND),
      errno: atomicsLoad(this.words, NET_WORD_REPLY_ERRNO),
      val0: atomicsLoad(this.words, NET_WORD_REPLY_VAL0),
      val1: atomicsLoad(this.words, NET_WORD_REPLY_VAL1),
      val2: atomicsLoad(this.words, NET_WORD_REPLY_VAL2),
      val3: atomicsLoad(this.words, NET_WORD_REPLY_VAL3),
      payloadLen: atomicsLoad(this.words, NET_WORD_REPLY_LEN),
      addressLen: atomicsLoad(this.words, NET_WORD_ADDR_LEN),
    };
    atomicsStore(this.words, NET_WORD_STATE, NET_STATE_IDLE);
    if (hasFatal) throw fatalError;
    return { reply, stoppedByJob };
  }
}

/** Narrow filesystem-adapter surface required by `KernelSocketStream` and `socket-abi.ts`. */
export interface KernelSocketStreamHost {
  readonly descriptorControl: DescriptorControl;
  adoptKernelFd(fd: number, kind: "socket", expectedSlotIncarnation?: number): FileHandle;
  release(handle: FileHandle): void;
  getFileFlags(handle: FileHandle): number | undefined;
}

/** The open description and install a live kernel slot names. */
export interface SlotIdentity {
  readonly descId: number;
  readonly slotIncarnation: number;
}

/**
 * The identity of `handle`'s live slot at `kernelFd`. A stable lock-free read answers. While a
 * publish holds the slot, such as a status-only republish for `F_SETFL`, the read cannot settle,
 * so the kernel's description answers: the kernel answers from its descriptor table, which the
 * slot only mirrors, and fails a closed or replaced slot. A read that fails while the slot is at
 * rest, as on a revoked lane or without a slot table, stays failed. A revoked lane that meets a
 * slot mid-publish reaches the kernel instead, which refuses it by throwing `VfsOwnerLostError`.
 * `undefined` when the slot is not live.
 */
export function liveSlotIdentity(
  control: DescriptorControl,
  handle: FileHandle,
  kernelFd: number,
): SlotIdentity | undefined {
  const slot = control.readSlot(handle);
  if (slot !== undefined) return slot === SLOT_CLOSED ? undefined : slot;
  if (!slotPublishing(control, kernelFd)) {
    // The publish landed after the read gave up, so a fresh read settles it.
    const settled = control.readSlot(handle);
    if (settled !== undefined) return settled === SLOT_CLOSED ? undefined : settled;
    // Unless the next publish opened while it read.
    if (!slotPublishing(control, kernelFd)) return undefined;
  }
  const described = control.describeGrant(handle);
  return typeof described === "number" ? undefined : described;
}

/** Whether a publish holds slot `kernelFd` now; false without a slot table. */
function slotPublishing(control: DescriptorControl, kernelFd: number): boolean {
  const generation = control.slotGeneration(kernelFd);
  return generation !== undefined && slotGenerationPublishing(generation);
}

/**
 * The live `(kernelFd, descId, slotIncarnation)` grant `handle` holds. With `bound`, only that
 * exact grant passes: a closed or replaced slot resolves `undefined`.
 */
export function resolveSocketGrant(
  control: DescriptorControl,
  handle: FileHandle,
  bound?: SocketDescriptorGrant,
): SocketDescriptorGrant | undefined {
  if (bound) {
    const live = liveSlotIdentity(control, handle, bound.kernelFd);
    const same = live?.slotIncarnation === bound.slotIncarnation && live.descId === bound.descId;
    return same ? bound : undefined;
  }
  const binding = control.inspectHandle(handle);
  if (!binding) return undefined;
  const live = binding.snapshot ?? liveSlotIdentity(control, handle, binding.kernelFd);
  if (!live) return undefined;
  return { kernelFd: binding.kernelFd, descId: live.descId, slotIncarnation: live.slotIncarnation };
}

/**
 * Per-binding `Stream` adapter for a kernel-backed POSIX socket descriptor.
 * Each `dup` / `dup2` / `fd_reopen` alias gets its own lightweight `KernelSocketStream` via
 * `withHandle(handle)` carrying its own `kernelHandle` while sharing one `KernelSocketClient`.
 * `close()` is an intentional no-op: `DescriptorTable.close()` issues guarded `VfsOpcode.CLOSE`
 * and endpoint teardown runs solely via fs-kernel `onLastRef` (I3).
 */
export class KernelSocketStream implements Stream {
  readonly kind = "socket" as const;
  readonly kernelHandle: FileHandle;
  readonly notification: Int32Array;
  private readonly boundGrant: SocketDescriptorGrant | undefined;
  /** Whether the socket is a datagram socket, once read. It never changes for its life. */
  private datagram: boolean | undefined;

  constructor(
    private readonly client: KernelSocketClient,
    private readonly host: KernelSocketStreamHost,
    kernelHandle: FileHandle,
    expectedGrant?: SocketDescriptorGrant,
    datagram?: boolean,
  ) {
    this.kernelHandle = kernelHandle;
    this.notification = client.pollNotify;
    this.boundGrant = expectedGrant ?? resolveSocketGrant(host.descriptorControl, kernelHandle);
    this.datagram = datagram;
  }

  /**
   * Whether this is a datagram socket, as the kernel published it for the socket's slot. Resolved
   * once: a worker may block, so a contended slot read falls back to the kernel's description.
   */
  isDatagram(): boolean {
    this.datagram ??= resolveSocketDatagram(this.host.descriptorControl, this.kernelHandle);
    return this.datagram === true;
  }

  filetype(): number {
    return this.isDatagram() ? FT_SOCKET_DGRAM : FT_SOCKET;
  }

  get fdflags(): number {
    return this.host.getFileFlags(this.kernelHandle) ?? 0;
  }

  set fdflags(_value: number) {
    // Canonical status flags live on the fs-kernel OFD and are updated via fs.setFileFlags.
  }

  withHandle(handle: FileHandle): Stream {
    return new KernelSocketStream(this.client, this.host, handle, undefined, this.datagram);
  }

  read(chunks: readonly Uint8Array[]): number {
    return this.readWithFlags(chunks, 0);
  }

  tryRead(chunks: readonly Uint8Array[]): number {
    return this.readWithFlags(chunks, NET_MSG_DONTWAIT);
  }

  recv(chunks: readonly Uint8Array[], riflags: number): StreamReceive | number {
    let flags = 0;
    if (riflags & Riflags.RECV_PEEK) flags |= NET_MSG_PEEK;
    if (riflags & Riflags.RECV_WAITALL) flags |= NET_MSG_WAITALL;
    const res = this.receive(chunks, flags);
    if (res.errno !== 0) return -res.errno;
    return { count: res.count, truncated: (res.flags & NET_MSG_TRUNC) !== 0 };
  }

  write(chunks: readonly Uint8Array[]): number {
    return this.writeWithFlags(chunks, NET_MSG_NOSIGNAL);
  }

  tryWrite(chunks: readonly Uint8Array[]): number {
    return this.writeWithFlags(chunks, NET_MSG_DONTWAIT | NET_MSG_NOSIGNAL);
  }

  shutdown(how: number): number {
    const grant = this.liveGrant();
    if (!grant) return -EBADF;
    const errno = this.client.shutdown(grant, how);
    return errno === 0 ? 0 : -errno;
  }

  accept(flags: number): Stream | number {
    const grant = this.liveGrant();
    if (!grant) return -EBADF;
    const wireFlags = (flags & WASI_FDFLAG_NONBLOCK) !== 0 ? NET_SOCK_NONBLOCK : 0;
    const res = this.client.accept4(grant, wireFlags);
    if (res.errno !== 0) return -res.errno;
    let handle: FileHandle;
    try {
      handle = this.host.adoptKernelFd(res.kernelFd, "socket", res.slotIncarnation);
    } catch {
      return -EBADF;
    }
    const acceptedGrant = resolveSocketGrant(this.host.descriptorControl, handle);
    if (!acceptedGrant || acceptedGrant.slotIncarnation !== res.slotIncarnation) {
      this.host.release(handle);
      return -EBADF;
    }
    return new KernelSocketStream(this.client, this.host, handle, acceptedGrant);
  }

  readiness(): Readiness {
    const grant = this.liveGrant();
    if (!grant) return { readable: false, writable: false, hangup: true, error: EBADF };
    const res = this.client.pollReadiness(grant, true);
    if (res.errno !== 0) {
      return { readable: false, writable: false, hangup: true, error: res.errno };
    }
    const mask = res.mask;
    return {
      readable: (mask & NET_POLL_READABLE) !== 0,
      writable: (mask & NET_POLL_WRITABLE) !== 0,
      hangup: (mask & NET_POLL_HANGUP) !== 0,
      ...((mask & NET_POLL_ERROR) !== 0 ? { error: res.soError || EIO } : {}),
    };
  }

  registerWake(wake: Int32Array): (() => void) | undefined {
    return this.client.registerPollWake(wake);
  }

  unwatchReadiness(): void {
    this.client.pollUnwatch();
  }

  close(): void {
    // Intentional no-op: kernel fd close runs through DescriptorTable -> fs.release(handle).
  }

  /** This binding's grant while its slot still names the descriptor it was bound to. */
  private liveGrant(): SocketDescriptorGrant | undefined {
    return resolveSocketGrant(this.host.descriptorControl, this.kernelHandle, this.boundGrant);
  }

  private readWithFlags(chunks: readonly Uint8Array[], flags: number): number {
    const res = this.receive(chunks, flags);
    return res.errno !== 0 ? -res.errno : res.count;
  }

  /** One receive into `chunks`; a datagram socket fills them from one record. */
  private receive(chunks: readonly Uint8Array[], flags: number): SocketRecvResult {
    const grant = this.liveGrant();
    if (!grant) return { ...interruptedRecv(), errno: EBADF };
    if (chunks.length === 1) return this.client.recv(grant, chunks[0]!, flags, true);
    const total = totalChunkLength(chunks);
    // One record never exceeds the datagram maximum, however large the vectors.
    const staged = total > NET_DATAGRAM_MAX && this.isDatagram() ? NET_DATAGRAM_MAX : total;
    const scratch = new Uint8ArrayConstructor(staged);
    const res = this.client.recv(grant, scratch, flags, true);
    if (res.errno !== 0) return res;
    return { ...res, count: scatterBytes(scratch, res.count, chunks) };
  }

  private writeWithFlags(chunks: readonly Uint8Array[], flags: number): number {
    const grant = this.liveGrant();
    if (!grant) return -EBADF;
    if (totalChunkLength(chunks) > NET_DATAGRAM_MAX && this.isDatagram()) return -EMSGSIZE;
    const gathered = gatherChunks(chunks);
    const res = this.client.send(grant, gathered, flags, true);
    if (res.errno !== 0) return -res.errno;
    return res.count;
  }
}

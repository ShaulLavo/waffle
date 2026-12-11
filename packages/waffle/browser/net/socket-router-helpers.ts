import { EBADF } from "../../core/control/errno.js"
import { isVfsErrnoError } from "../../vfs/errno.js"
import {
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SET_FLAGS,
  FD_RIGHT_SOCK,
  FD_RIGHT_SOCK_SHUTDOWN,
  FD_RIGHT_STAT,
  FD_RIGHT_WRITE,
  SlotAccess,
} from "../../vfs/kernel/slot-table.js"
import { posixToWasiErrno } from "../../vfs/wasi/errno-map.js"
import type {
  InstalledSocketFd,
  PosixBoundSocketPath,
  PosixSocketKey,
  ProcessContextRef,
  ReservedSocketSlot,
  SocketInstallSpec,
} from "../../vfs/worker/protocol.js"
import {
  NetDomain,
  type KernelSocketAddr,
  type KernelSocketEndpoint,
  type KernelSocketTable,
} from "./endpoints.js"
import type { NetworkEgress } from "./outbound.js"
import {
  NET_LANE_PAYLOAD_BYTES,
  NET_RECV_CONTINUE_BLOCK,
  NET_RECV_CONTINUE_NONBLOCK,
  NET_RECV_STOP,
  NET_REPLY_DONE,
  NET_REPLY_RESTART,
  NET_REPLY_RESTART_NOHAND,
  NET_STATE_DONE,
  NET_WORD_REPLY_ERRNO,
  NET_WORD_REPLY_KIND,
  NET_WORD_REPLY_LEN,
  NET_WORD_REPLY_VAL0,
  NET_WORD_REPLY_VAL1,
  NET_WORD_REPLY_VAL2,
  NET_WORD_REPLY_VAL3,
  NET_WORD_STATE,
  wakeSocketWord,
} from "./socket-lane-layout.js"

/** Post-rewrite Phase 1 fork resume target supplied by the process owner via Page. */
export type SocketForkResumeTarget =
  | { readonly kind: "child"; readonly context: number; readonly contextKey: bigint }
  | { readonly kind: "parent" }

/** Fixed size (4 KiB = 1024 Int32 slots) of the Page-private `pagePinWords` table (I13). */
export const PAGE_PIN_TABLE_BYTES = 4096
export const PAGE_PIN_SLOT_COUNT = PAGE_PIN_TABLE_BYTES / 4

export const INITIAL_SOCKET_RIGHTS =
  FD_RIGHT_READ |
  FD_RIGHT_WRITE |
  FD_RIGHT_STAT |
  FD_RIGHT_SET_FLAGS |
  FD_RIGHT_POLL |
  FD_RIGHT_SOCK |
  FD_RIGHT_SOCK_SHUTDOWN

const MAX_TIMEOUT_MS = 2_147_483_647

/** Trusted fs-kernel RPC surface used solely by the Page-owned `KernelSocketRouter`. */
export interface SocketKernelBridge {
  getProcessContext(context: number): Promise<ProcessContextRef>
  installSocketFds(params: {
    readonly contextKey: bigint
    readonly contextIncarnation: bigint
    readonly ownerToken: number
    readonly endpoints: readonly SocketInstallSpec[]
  }): Promise<readonly InstalledSocketFd[]>
  reserveSocketSlot(params: {
    readonly contextKey: bigint
    readonly contextIncarnation: bigint
    readonly ownerToken: number
  }): Promise<ReservedSocketSlot>
  commitSocketSlot(params: {
    readonly reservationId: number
    readonly endpointId: number
    readonly datagram: boolean
    readonly cloexec: boolean
    readonly nonBlock: boolean
    readonly rights: bigint
    readonly label?: string
  }): Promise<InstalledSocketFd>
  cancelSocketSlot(reservationId: number): Promise<void>
  cancelWorkerSocketReservations(ownerToken: number): Promise<void>
  bindProcessSocketPath(params: {
    readonly contextKey: bigint
    readonly contextIncarnation: bigint
    readonly path: string
  }): Promise<PosixBoundSocketPath>
  commitSocketPath(rollbackId: number): Promise<void>
  rollbackSocketPath(rollbackId: number): Promise<void>
  connectProcessSocketPath(params: {
    readonly contextKey: bigint
    readonly contextIncarnation: bigint
    readonly path: string
  }): Promise<PosixSocketKey>
  /**
   * Map the router's pin table and its one-word drop sequence, which the kernel publishes each
   * socket drop's number into once the drop's event is posted. Resolves the number the sequence
   * starts at, the last drop before the router registered.
   */
  registerPinTable(
    tableId: number,
    sab: SharedArrayBuffer,
    drops: SharedArrayBuffer,
  ): Promise<number>
  unregisterPinTable(tableId: number): Promise<void>
  onKernelStopped(listener: () => void): () => boolean
  /**
   * Immediate `refs: 1 -> 0` close notifications for socket descriptors, each with its number
   * in the kernel's drop sequence.
   */
  onSocketLastFdClosed(listener: SocketDropListener): () => void
  /** Post-unpin `onLastRef` teardown notifications for socket descriptors. */
  onSocketLastRefDrop(listener: SocketDropListener): () => void
}

/** A socket drop for `endpointId`, numbered `sequence` in the kernel's drop sequence. */
export type SocketDropListener = (endpointId: number, sequence: number) => void

export interface KernelSocketRouterOptions {
  readonly sockets: KernelSocketTable
  readonly fs: SocketKernelBridge
  /** Ticketed control buffer allocation: the 4 KiB pin table (I13) and the drop sequence. */
  allocateControl(length: number): SharedArrayBuffer
  /** Release a control buffer's charge once both Page and fs kernel have dropped it. */
  releaseControl(buffer: SharedArrayBuffer): void
}

export interface AttachSocketLaneOptions {
  readonly context: number
  readonly slotTable: SharedArrayBuffer
  readonly lane: SharedArrayBuffer
  readonly port: MessagePort
  /** Per-Worker 4-byte park word SAB (defaults to `NET_WORD_PARK` inside `lane` when omitted). */
  readonly park?: SharedArrayBuffer
  readonly imageKey?: number
  /** The attaching process's outbound authority; fork resume keeps it for the child. */
  readonly egress?: NetworkEgress
}

export interface AttachedSocketLaneHandle {
  readonly laneId: number
  readonly ownerToken: number
  /** Detach the lane, cancel any active op, and resolve once its pin slot is safely released. */
  detach(): Promise<void>
}

export interface CallDeadline {
  readonly callId: number
  readonly timed: boolean
  readonly deadline: number
}

export interface ReplySpec {
  readonly kind: number
  readonly errno: number
  readonly val0?: number
  readonly val1?: number
  readonly val2?: number
  readonly val3?: number
  readonly payload?: Uint8Array
}

export function mapFsError(error: unknown): number {
  if (isVfsErrnoError(error)) return posixToWasiErrno(error.errno)
  return EBADF
}

export function accessToSocketRights(access: number): bigint {
  let rights = 0n
  if ((access & SlotAccess.READ) !== 0) rights |= FD_RIGHT_READ
  if ((access & SlotAccess.WRITE) !== 0) rights |= FD_RIGHT_WRITE
  if ((access & SlotAccess.STAT) !== 0) rights |= FD_RIGHT_STAT
  if ((access & SlotAccess.SET_FLAGS) !== 0) rights |= FD_RIGHT_SET_FLAGS
  if ((access & SlotAccess.POLL) !== 0) rights |= FD_RIGHT_POLL
  if ((access & SlotAccess.CONNECT) !== 0) rights |= FD_RIGHT_SOCK
  if ((access & SlotAccess.SHUTDOWN) !== 0) rights |= FD_RIGHT_SOCK_SHUTDOWN
  return rights & INITIAL_SOCKET_RIGHTS
}

export function timeoutMsOf(sec: bigint, usec: bigint): number {
  if (sec <= 0n && usec <= 0n) return 0
  const total = sec * 1000n + (usec + 999n) / 1000n
  if (total > BigInt(MAX_TIMEOUT_MS)) return MAX_TIMEOUT_MS
  return Number(total)
}

export function isEndpointTerminal(ep: KernelSocketEndpoint): boolean {
  return ep.peerEnded || ep.shutRd || ep.peerReset || ep.peekSoError() !== 0
}

/**
 * A drained stream's read: a pending error once, then end of file. Linux's tcp_recvmsg reports a
 * received FIN before the error, which stays pending; a Unix stream read reports the error first.
 */
export function recvTerminalReply(ep: KernelSocketEndpoint, eofStopAfter: number): ReplySpec {
  const finFirst = ep.peerEnded && ep.domain !== NetDomain.UNIX
  if (!finFirst && ep.peekSoError() !== 0) return doneReply(ep.takeSoError())
  return doneReply(0, 0, eofStopAfter)
}

export function resolveCallDeadline(
  current: CallDeadline | undefined,
  callId: number,
  baseTimeo: number,
): {
  readonly next: CallDeadline | undefined
  readonly timed: boolean
  readonly deadline: number
  readonly expired: boolean
} {
  if (callId !== 0 && current && current.callId === callId) {
    if (!current.timed) {
      return { next: current, timed: false, deadline: 0, expired: false }
    }
    return {
      next: current,
      timed: true,
      deadline: current.deadline,
      expired: performance.now() >= current.deadline,
    }
  }
  if (baseTimeo <= 0) {
    const next = callId !== 0 ? { callId, timed: false, deadline: 0 } : undefined
    return { next, timed: false, deadline: 0, expired: false }
  }
  const deadline = performance.now() + baseTimeo
  const next = callId !== 0 ? { callId, timed: true, deadline } : undefined
  return { next, timed: true, deadline, expired: false }
}

export function recvContinueMode(
  forceStop: boolean,
  terminal: boolean,
  nonBlock: boolean,
  waitAll: boolean,
  remainingQueued: number,
): number {
  if (forceStop) return NET_RECV_STOP
  if (terminal && remainingQueued === 0) return NET_RECV_STOP
  if (nonBlock) return remainingQueued > 0 ? NET_RECV_CONTINUE_NONBLOCK : NET_RECV_STOP
  return waitAll ? NET_RECV_CONTINUE_BLOCK : NET_RECV_STOP
}

export function defaultUnboundAddr(domain: number): KernelSocketAddr {
  if (domain === NetDomain.INET4) return { domain: 1, address: "0.0.0.0", port: 0 }
  if (domain === NetDomain.INET6) return { domain: 2, address: "::", port: 0, scopeId: 0 }
  return { domain: 3, path: "" }
}

export function doneReply(
  errno: number,
  val0 = 0,
  val1 = 0,
  val2 = 0,
  val3 = 0,
  payload?: Uint8Array,
): ReplySpec {
  return {
    kind: NET_REPLY_DONE,
    errno,
    val0,
    val1,
    val2,
    val3,
    ...(payload ? { payload } : {}),
  }
}

export function restartReply(timed: boolean): ReplySpec {
  return {
    kind: timed ? NET_REPLY_RESTART_NOHAND : NET_REPLY_RESTART,
    errno: 0,
  }
}

export function writeLaneReply(
  words: Int32Array,
  park: Int32Array,
  payload: Uint8Array,
  reply: ReplySpec,
): void {
  const bytes = reply.payload
  const payloadLen = bytes ? Math.min(bytes.byteLength, NET_LANE_PAYLOAD_BYTES) : 0
  if (bytes && payloadLen > 0) {
    payload.set(bytes.subarray(0, payloadLen), 0)
  }
  Atomics.store(words, NET_WORD_REPLY_KIND, reply.kind)
  Atomics.store(words, NET_WORD_REPLY_ERRNO, reply.errno)
  Atomics.store(words, NET_WORD_REPLY_VAL0, (reply.val0 ?? 0) | 0)
  Atomics.store(words, NET_WORD_REPLY_VAL1, (reply.val1 ?? 0) | 0)
  Atomics.store(words, NET_WORD_REPLY_VAL2, (reply.val2 ?? 0) | 0)
  Atomics.store(words, NET_WORD_REPLY_VAL3, (reply.val3 ?? 0) | 0)
  Atomics.store(words, NET_WORD_REPLY_LEN, payloadLen)
  Atomics.store(words, NET_WORD_STATE, NET_STATE_DONE)
  wakeSocketWord(park)
}

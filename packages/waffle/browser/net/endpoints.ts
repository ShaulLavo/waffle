import {
  EADDRINUSE,
  EADDRNOTAVAIL,
  EAFNOSUPPORT,
  EAGAIN,
  EALREADY,
  EBADF,
  ECONNABORTED,
  ECONNREFUSED,
  ECONNRESET,
  EINVAL,
  EISCONN,
  ENETUNREACH,
  ENOBUFS,
  ENOPROTOOPT,
  ENOTCONN,
  ENOTSUP,
  EPIPE,
  EPROTONOSUPPORT,
} from "../../core/control/errno.js"
import { isIpv4MappedAddress, tcpAddress } from "./address.js"
import { DATAGRAM_BUFFER, DatagramSocket } from "./datagram.js"
import {
  NET_IPV6_V6ONLY,
  NET_PROTO_DEFAULT,
  NET_PROTO_TCP,
  NET_PROTO_UDP,
  NET_SOL_IPV6,
  NET_SOL_SOCKET,
  NET_SOL_TCP,
  NET_SO_ACCEPTCONN,
  NET_SO_BROADCAST,
  NET_SO_DOMAIN,
  NET_SO_ERROR,
  NET_SO_KEEPALIVE,
  NET_SO_LINGER,
  NET_SO_PROTOCOL,
  NET_SO_RCVBUF,
  NET_SO_RCVTIMEO,
  NET_SO_REUSEADDR,
  NET_SO_SNDBUF,
  NET_SO_SNDTIMEO,
  NET_SO_TYPE,
  NET_TCP_NODELAY,
  NET_TYPE_DGRAM,
  NET_TYPE_STREAM,
} from "./socket-lane-layout.js"
import {
  type LoopbackSocket,
  type NetNamespace,
  BACKLOG_FULL,
  BacklogWaitQueue,
  TCP_INVALID,
  TCP_IN_USE,
  TCP_PIPE,
  TCP_REFUSED,
  TCP_RESET,
  type PathListener,
  type SocketKey,
  type SocketSink,
} from "./namespace.js"
import { netErrorErrno, type NetworkEgress } from "./outbound.js"
import { OutboundSocket, type OutboundSink } from "./outbound-socket.js"
import { AGAIN, type NetError, type PeerAddr } from "./protocol.js"
import { abstractNameError } from "./unix-paths.js"
import {
  BacklogOutcome,
  ConnectOutcome,
  IpFamily,
  SocketCallResult,
  SocketState,
  type BacklogWake,
} from "./net-constants.js"

function abstractInputError(name: string, pathBytes?: Uint8Array): number {
  if (!pathBytes) return abstractNameError(name)
  if (pathBytes.byteLength < 2 || pathBytes.byteLength > 108 || pathBytes[0] !== 0) return EINVAL
  return 0
}

/** Wire domain values for `runtime_net`. */
export const NetDomain = {
  INET4: 1,
  INET6: 2,
  UNIX: 3,
} as const

export type NetDomainValue = (typeof NetDomain)[keyof typeof NetDomain]

/** Wire socket type values for `runtime_net`. */
export const NetType = {
  STREAM: NET_TYPE_STREAM,
  DGRAM: NET_TYPE_DGRAM,
} as const

/** Wire protocol values for `runtime_net`. */
export const NetProtocol = {
  DEFAULT: NET_PROTO_DEFAULT,
  TCP: NET_PROTO_TCP,
  UDP: NET_PROTO_UDP,
} as const

/** Wire shutdown modes for `runtime_net.shutdown`. */
export const NetShutdownHow = {
  RD: 1,
  WR: 2,
  RDWR: 3,
} as const

/** Shared receive window (matches `VirtualNet` and `OutboundSocket` 1 MiB credit bound). */
export const SOCKET_RECEIVE_WINDOW = 1 << 20
const MIN_SOCKBUF = 4096
const MAX_TCP_BACKLOG = 128
const MAX_UNIX_BACKLOG = 64

export type KernelSocketAddr =
  | { readonly domain: 1; readonly address: string; readonly port: number }
  | {
      readonly domain: 2
      readonly address: string
      readonly port: number
      readonly scopeId: number
    }
  | { readonly domain: 3; readonly path: string; readonly pathBytes?: Uint8Array }

export type KernelSocketState = SocketState

export interface KernelSocketReadiness {
  readonly readable: boolean
  readonly writable: boolean
  readonly hangup: boolean
  readonly error: boolean
}

export interface PendingAcceptEntry {
  readonly endpointId: number
  claimedBy?: number
}

interface WaitingOnListener {
  cancel(notifyOutcome: BacklogOutcome | undefined): void
}

type ConnectAttemptOutcome =
  | { readonly kind: typeof ConnectOutcome.Pending }
  | { readonly kind: typeof SocketState.Connected }
  | { readonly kind: typeof ConnectOutcome.Failed; readonly errno: number }
  | { readonly kind: typeof ConnectOutcome.Cancelled }
  | { readonly kind: typeof ConnectOutcome.Retired }

export interface ConnectAttempt {
  outcome: ConnectAttemptOutcome
}

export type ConnectResult =
  | { readonly kind: typeof SocketState.Connected }
  | { readonly kind: typeof ConnectOutcome.Pending; readonly attempt: ConnectAttempt }
  | { readonly kind: typeof SocketCallResult.BacklogFull; readonly listener: PathListener }
  | { readonly kind: typeof SocketCallResult.Error; readonly errno: number }

export type SendResult =
  | { readonly kind: typeof SocketCallResult.Sent; readonly count: number }
  | { readonly kind: typeof SocketCallResult.Again }
  | { readonly kind: typeof SocketCallResult.Error; readonly errno: number }

type ActiveTransport =
  | { readonly kind: "loopback"; readonly socket: LoopbackSocket }
  | { readonly kind: "outbound"; readonly socket: OutboundSocket }

type ListenerRegistration =
  | { readonly kind: "tcp"; readonly local: PeerAddr }
  | { readonly kind: "unix-path"; readonly listener: PathListener }
  | { readonly kind: "unix-abstract"; readonly listener: PathListener }

/** Shared credit-bounded byte receive queue supporting immutable peek snapshots and consuming reads. */
class ReceiveQueue {
  private readonly chunks: Uint8Array[] = []
  private headOffset = 0
  private queued = 0
  private consumedTotal = 0

  get length(): number {
    return this.queued
  }

  get streamHeadOffset(): number {
    return this.consumedTotal
  }

  get streamTailOffset(): number {
    return this.consumedTotal + this.queued
  }

  push(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return
    // Copy incoming transport bytes so shared or Wasm views are never aliased across turns.
    this.chunks.push(bytes.slice())
    this.queued += bytes.byteLength
  }

  /** Capture one contiguous immutable snapshot without mutating the queue or releasing credit. */
  peekSnapshot(maxLen: number): Uint8Array {
    const count = Math.min(maxLen, this.queued)
    if (count <= 0) return new Uint8Array(0)
    const out = new Uint8Array(count)
    let written = 0
    for (let i = 0; i < this.chunks.length && written < count; i++) {
      const chunk = this.chunks[i]!
      const start = i === 0 ? this.headOffset : 0
      const take = Math.min(chunk.byteLength - start, count - written)
      out.set(chunk.subarray(start, start + take), written)
      written += take
    }
    return out
  }

  /** Pop up to `maxLen` bytes into one contiguous buffer and return it. */
  consume(maxLen: number): Uint8Array {
    const count = Math.min(maxLen, this.queued)
    if (count <= 0) return new Uint8Array(0)
    const out = new Uint8Array(count)
    let written = 0
    while (written < count && this.chunks.length > 0) {
      const head = this.chunks[0]!
      const available = head.byteLength - this.headOffset
      const take = Math.min(available, count - written)
      out.set(head.subarray(this.headOffset, this.headOffset + take), written)
      written += take
      this.headOffset += take
      if (this.headOffset === head.byteLength) {
        this.chunks.shift()
        this.headOffset = 0
      }
    }
    this.queued -= written
    this.consumedTotal += written
    return out
  }

  clear(): void {
    this.consumedTotal += this.queued
    this.chunks.length = 0
    this.headOffset = 0
    this.queued = 0
  }
}

function clampBacklog(domain: NetDomainValue, backlog: number): number {
  const max = domain === NetDomain.UNIX ? MAX_UNIX_BACKLOG : MAX_TCP_BACKLOG
  if (backlog < 0) return max
  return Math.max(1, Math.min(max, backlog))
}

function clampSockBuf(size: number): number {
  return Math.max(MIN_SOCKBUF, Math.min(SOCKET_RECEIVE_WINDOW, size))
}

// Option payloads mirror the guest's C types in the Waffle wasi-libc (wasm32, little-endian).
const INT_BYTES = Int32Array.BYTES_PER_ELEMENT
const I64_BYTES = BigInt64Array.BYTES_PER_ELEMENT
/** `struct linger { int l_onoff; int l_linger; }`. */
const Linger = { OnOff: 0, Seconds: INT_BYTES, Bytes: 2 * INT_BYTES } as const
/** `struct timeval { time_t tv_sec; suseconds_t tv_usec; }`, both 64-bit. */
const Timeval = { Sec: 0, Usec: I64_BYTES, Bytes: 2 * I64_BYTES } as const

function encodeOptionInt32(value: number): Uint8Array {
  const out = new Uint8Array(INT_BYTES)
  new DataView(out.buffer).setInt32(0, value | 0, true)
  return out
}

/** The `int` an option payload holds, or undefined when it is not exactly one. */
function decodeOptionInt32(payload: Uint8Array): number | undefined {
  if (payload.byteLength !== INT_BYTES) return undefined
  return new DataView(payload.buffer, payload.byteOffset, INT_BYTES).getInt32(0, true)
}

function encodeOptionLinger(onoff: boolean, lingerSec: number): Uint8Array {
  const out = new Uint8Array(Linger.Bytes)
  const view = new DataView(out.buffer)
  view.setInt32(Linger.OnOff, onoff ? 1 : 0, true)
  view.setInt32(Linger.Seconds, lingerSec | 0, true)
  return out
}

function encodeOptionTimeval(sec: bigint, usec: bigint): Uint8Array {
  const out = new Uint8Array(Timeval.Bytes)
  const view = new DataView(out.buffer)
  view.setBigInt64(Timeval.Sec, sec, true)
  view.setBigInt64(Timeval.Usec, usec, true)
  return out
}

function mapTcpConnectStatus(status: number): number {
  if (status === BACKLOG_FULL || status === TCP_REFUSED) return ECONNREFUSED
  if (status === TCP_IN_USE) return EADDRINUSE
  if (status === TCP_INVALID) return EINVAL
  return ECONNREFUSED
}

function peerAddrToKernel(domain: NetDomainValue, addr: PeerAddr): KernelSocketAddr {
  if (domain === NetDomain.INET4) {
    const v4Address = addr.address.startsWith("::ffff:") ? addr.address.slice(7) : addr.address
    return { domain: 1, address: v4Address, port: addr.port }
  }
  const v6Address = addr.family === IpFamily.V4 ? `::ffff:${addr.address}` : addr.address
  return { domain: 2, address: v6Address, port: addr.port, scopeId: 0 }
}

function normalizeLoopbackConnectHost(domain: NetDomainValue, address: string): string | undefined {
  if (domain === NetDomain.INET4 && address.includes(":")) return undefined
  if (domain === NetDomain.INET6 && !address.includes(":")) return undefined
  const parsed = tcpAddress(address)
  if (!parsed) return undefined
  if (parsed.address === "0.0.0.0") return "127.0.0.1"
  if (parsed.address === "::") return "::1"
  return parsed.address
}

function normalizeBindHost(
  domain: NetDomainValue,
  address: string,
): Omit<PeerAddr, "port"> | undefined {
  if (domain === NetDomain.INET4 && address.includes(":")) return undefined
  const parsed = tcpAddress(address)
  if (!parsed) return undefined
  if (domain === NetDomain.INET4 && parsed.family !== IpFamily.V4) return undefined
  if (domain === NetDomain.INET6 && parsed.family !== IpFamily.V6) return undefined
  return parsed
}

/** The one protocol each supported domain and type carries. */
function socketProtocol(domain: number, type: number): number {
  if (domain === NetDomain.UNIX) return NetProtocol.DEFAULT
  return type === NetType.DGRAM ? NetProtocol.UDP : NetProtocol.TCP
}

/**
 * Runtime-wide Page-owned POSIX socket endpoint.
 * Lives independently of individual Worker processes so inherited sockets outlive their creator
 * until the fs-kernel fires `onLastFdClosed` (waking parked waiters) and `onLastRef` (destruction).
 */
export class KernelSocketEndpoint {
  readonly id: number
  readonly domain: NetDomainValue
  readonly type: number
  readonly protocol: number
  /** UDP state of a DGRAM socket; undefined for stream sockets. */
  readonly datagram: DatagramSocket | undefined

  state: KernelSocketState = SocketState.Unbound
  localAddr: KernelSocketAddr | undefined
  peerAddr: KernelSocketAddr | undefined

  reuseAddr = false
  keepAlive = false
  sndBuf = SOCKET_RECEIVE_WINDOW
  rcvBuf = SOCKET_RECEIVE_WINDOW
  lingerOn = false
  lingerSec = 0
  rcvTimeoSec = 0n
  rcvTimeoUsec = 0n
  sndTimeoSec = 0n
  sndTimeoUsec = 0n
  tcpNoDelay = false
  v6only = false

  shutRd = false
  shutWr = false
  peerEnded = false
  /**
   * A TCP connect failed after returning, which shuts both directions until the next connect
   * reports it, as Linux's connect leaves a socket whose SYN drew a reset.
   */
  connectFailed = false
  /**
   * A shutdown after a failed connect, as Linux's `inet_shutdown` moves a connecting socket to
   * `SS_DISCONNECTING`: every later connect fails `EINVAL`, and the failure stays in `SO_ERROR`.
   */
  connectShut = false
  peerReset = false
  /**
   * The peer closed its socket. A Unix stream peer's close shuts both directions here; a TCP
   * peer's close leaves this end open until a write draws the peer's reset, as in Linux.
   */
  peerClosed = false
  /** A connection whose listener closed before accepting it; its close resets the peer. */
  abandoned = false
  fdsClosed = false
  destroyed = false

  readonly pendingAccepts: PendingAcceptEntry[] = []
  private readonly waitingOnListeners = new Set<WaitingOnListener>()

  private readonly backlogQueue = new BacklogWaitQueue()
  private readonly recvQueue = new ReceiveQueue()
  private readonly observers = new Set<() => void>()
  private transport: ActiveTransport | undefined
  private outboundAttemptGen = 0
  private activeConnectAttempt: ConnectAttempt | undefined
  private registration: ListenerRegistration | undefined
  private soError = 0
  private backlogLimit = 0

  constructor(
    private readonly table: KernelSocketTable,
    id: number,
    domain: NetDomainValue,
    type: number,
    protocol: number,
  ) {
    this.id = id
    this.domain = domain
    this.type = type
    this.protocol = protocol
    if (type !== NetType.DGRAM) return
    this.datagram = new DatagramSocket(this, table.namespace)
    this.sndBuf = DATAGRAM_BUFFER
    this.rcvBuf = DATAGRAM_BUFFER
  }

  /** Record the state and the addresses `getsockname` and `getpeername` report. */
  publishAddresses(
    state: KernelSocketState,
    local: KernelSocketAddr | undefined,
    peer: KernelSocketAddr | undefined,
  ): void {
    this.state = state
    this.localAddr = local
    this.peerAddr = peer
  }

  get queuedBytes(): number {
    return this.recvQueue.length
  }

  /** Monotonic stream byte offset of the first currently-queued unread byte. */
  get recvHeadOffset(): number {
    return this.recvQueue.streamHeadOffset
  }

  /** Monotonic stream byte offset immediately past the last currently-queued unread byte. */
  get recvTailOffset(): number {
    return this.recvQueue.streamTailOffset
  }

  get currentBacklogLimit(): number {
    return this.backlogLimit
  }

  /** A failed TCP attempt still owns the socket after SO_ERROR is read. Only connect can
   * acknowledge it, and shutdown after refusal prevents reuse altogether (Linux inet_listen). */
  canListen(): boolean {
    if (this.connectFailed || this.connectShut) return false
    return (
      this.state === SocketState.Unbound ||
      this.state === SocketState.Bound ||
      this.state === SocketState.Listening
    )
  }

  /** Atomically return and clear sticky pending `SO_ERROR`. */
  takeSoError(): number {
    const err = this.soError
    this.soError = 0
    return err
  }

  /**
   * The pending error a send reports before it writes. A TCP send reports it once, as Linux's
   * sk_stream_error and sk_stream_wait_connect do; a Unix stream send never takes it, leaving it
   * for the read, as unix_stream_sendmsg does.
   */
  takeSendError(): number {
    if (this.domain === NetDomain.UNIX) return 0
    return this.takeSoError()
  }

  peekSoError(): number {
    return this.soError
  }

  setSoError(errno: number): void {
    if (errno !== 0 && this.soError === 0) this.soError = errno
  }

  /**
   * `SO_SNDBUF` bounds only the datagram egress queue. A change that gives it usable room wakes
   * parked senders and `POLLOUT` waiters; one that adds none (the same size, a smaller one, or a
   * queue whose records are all taken) wakes nobody, as Linux's `sock_setsockopt` calls
   * `sk_write_space`, which wakes only when `sock_writeable`.
   */
  setBufferSize(which: "snd" | "rcv", size: number): void {
    const clamped = clampSockBuf(size)
    if (which === "rcv") {
      this.rcvBuf = clamped
      this.datagram?.limit(clamped)
      return
    }
    const previous = this.sndBuf
    this.sndBuf = clamped
    if (this.datagram?.sendRoomGrew(previous)) this.notifyChange()
  }

  setV6Only(enabled: boolean): number {
    if (this.domain !== NetDomain.INET6) return ENOPROTOOPT
    if (this.state !== SocketState.Unbound) return EINVAL
    this.v6only = enabled
    return 0
  }

  /** Read a POSIX socket option payload for `runtime_net.getsockopt` (`undefined` = `ENOPROTOOPT`). */
  getOption(level: number, optname: number): Uint8Array | undefined {
    if (level === NET_SOL_SOCKET) return this.getSolSocketOption(optname)
    if (level === NET_SOL_TCP && optname === NET_TCP_NODELAY && this.isTcp()) {
      return encodeOptionInt32(this.tcpNoDelay ? 1 : 0)
    }
    if (level === NET_SOL_IPV6 && optname === NET_IPV6_V6ONLY && this.domain === NetDomain.INET6) {
      return encodeOptionInt32(this.v6only ? 1 : 0)
    }
    return undefined
  }

  /** Write a POSIX socket option payload for `runtime_net.setsockopt` (returns WASI errno). */
  setOption(level: number, optname: number, payload: Uint8Array): number {
    if (level === NET_SOL_SOCKET) return this.setSolSocketOption(optname, payload)
    if (level === NET_SOL_TCP && optname === NET_TCP_NODELAY) {
      if (!this.isTcp()) return ENOPROTOOPT
      const value = decodeOptionInt32(payload)
      if (value === undefined) return EINVAL
      this.tcpNoDelay = value !== 0
      return 0
    }
    if (level === NET_SOL_IPV6 && optname === NET_IPV6_V6ONLY) {
      if (this.domain !== NetDomain.INET6) return ENOPROTOOPT
      const value = decodeOptionInt32(payload)
      if (value === undefined) return EINVAL
      return this.setV6Only(value !== 0)
    }
    return ENOPROTOOPT
  }

  private isTcp(): boolean {
    return this.domain !== NetDomain.UNIX && this.type === NetType.STREAM
  }

  private getSolSocketOption(optname: number): Uint8Array | undefined {
    switch (optname) {
      case NET_SO_BROADCAST:
        return this.datagram ? encodeOptionInt32(0) : undefined
      case NET_SO_TYPE:
        return encodeOptionInt32(this.type)
      case NET_SO_DOMAIN:
        return encodeOptionInt32(this.domain)
      case NET_SO_PROTOCOL:
        return encodeOptionInt32(this.protocol)
      case NET_SO_ACCEPTCONN:
        return encodeOptionInt32(this.state === SocketState.Listening ? 1 : 0)
      case NET_SO_ERROR:
        return encodeOptionInt32(this.takeSoError())
      case NET_SO_REUSEADDR:
        return encodeOptionInt32(this.reuseAddr ? 1 : 0)
      case NET_SO_KEEPALIVE:
        return encodeOptionInt32(this.keepAlive ? 1 : 0)
      case NET_SO_SNDBUF:
        return encodeOptionInt32(this.sndBuf)
      case NET_SO_RCVBUF:
        return encodeOptionInt32(this.rcvBuf)
      case NET_SO_LINGER:
        return encodeOptionLinger(this.lingerOn, this.lingerSec)
      case NET_SO_RCVTIMEO:
        return encodeOptionTimeval(this.rcvTimeoSec, this.rcvTimeoUsec)
      case NET_SO_SNDTIMEO:
        return encodeOptionTimeval(this.sndTimeoSec, this.sndTimeoUsec)
      default:
        return undefined
    }
  }

  private setSolSocketOption(optname: number, payload: Uint8Array): number {
    switch (optname) {
      case NET_SO_BROADCAST:
        return this.setBroadcast(payload)
      case NET_SO_TYPE:
      case NET_SO_DOMAIN:
      case NET_SO_PROTOCOL:
      case NET_SO_ACCEPTCONN:
      case NET_SO_ERROR:
        return ENOPROTOOPT
      case NET_SO_REUSEADDR:
      case NET_SO_KEEPALIVE:
      case NET_SO_SNDBUF:
      case NET_SO_RCVBUF: {
        const val = decodeOptionInt32(payload)
        if (val === undefined) return EINVAL
        if (optname === NET_SO_REUSEADDR) this.reuseAddr = val !== 0
        else if (optname === NET_SO_KEEPALIVE) this.keepAlive = val !== 0
        else if (optname === NET_SO_SNDBUF) this.setBufferSize("snd", val)
        else this.setBufferSize("rcv", val)
        return 0
      }
      case NET_SO_LINGER: {
        if (payload.byteLength !== Linger.Bytes) return EINVAL
        const view = new DataView(payload.buffer, payload.byteOffset, Linger.Bytes)
        this.lingerOn = view.getInt32(Linger.OnOff, true) !== 0
        this.lingerSec = Math.max(0, view.getInt32(Linger.Seconds, true))
        return 0
      }
      case NET_SO_RCVTIMEO:
      case NET_SO_SNDTIMEO: {
        if (payload.byteLength !== Timeval.Bytes) return EINVAL
        const view = new DataView(payload.buffer, payload.byteOffset, Timeval.Bytes)
        const sec = view.getBigInt64(Timeval.Sec, true)
        const usec = view.getBigInt64(Timeval.Usec, true)
        if (sec < 0n || usec < 0n || usec >= 1_000_000n) return EINVAL
        if (optname === NET_SO_RCVTIMEO) {
          this.rcvTimeoSec = sec
          this.rcvTimeoUsec = usec
        } else {
          this.sndTimeoSec = sec
          this.sndTimeoUsec = usec
        }
        return 0
      }
      default:
        return ENOPROTOOPT
    }
  }

  /** Loopback has no broadcast domain: turning `SO_BROADCAST` on is refused. */
  private setBroadcast(payload: Uint8Array): number {
    if (!this.datagram) return ENOPROTOOPT
    const value = decodeOptionInt32(payload)
    if (value === undefined) return EINVAL
    return value !== 0 ? ENOTSUP : 0
  }

  /** Subscribe to any readiness or lifecycle transition on this endpoint. */
  onStateChange(listener: () => void): () => void {
    this.observers.add(listener)
    return () => {
      this.observers.delete(listener)
    }
  }

  notifyChange(): void {
    for (const listener of Array.from(this.observers)) {
      listener()
    }
  }

  readiness(): KernelSocketReadiness {
    if (this.fdsClosed || this.state === SocketState.Closed) {
      return { readable: true, writable: true, hangup: true, error: this.soError !== 0 }
    }
    if (this.datagram) return this.datagram.readiness()
    if (this.state === SocketState.Listening) {
      const hasUnclaimed = this.pendingAccepts.some((entry) => entry.claimedBy === undefined)
      return { readable: hasUnclaimed, writable: false, hangup: false, error: this.soError !== 0 }
    }
    if (this.state === SocketState.Connecting) {
      return { readable: false, writable: false, hangup: false, error: this.soError !== 0 }
    }
    if (this.state !== SocketState.Connected) {
      // Linux's tcp_poll and unix_poll for a closed stream socket: writable and hung up, and
      // readable too once a TCP connect failed, which shut both directions, or an error waits.
      const hasError = this.soError !== 0
      return {
        readable: hasError || this.connectFailed,
        writable: true,
        hangup: true,
        error: hasError,
      }
    }
    // Linux's tcp_poll and unix_poll: readable once receives are shut, writable once sends are
    // shut, and hung up when both are, a reset or a Unix stream peer's close shutting both.
    const recvShut = this.peerEnded || this.shutRd || this.bothShut()
    const sendShut = this.sendsShut()
    const readable = this.recvQueue.length > 0 || recvShut || this.soError !== 0
    // unix_writable looks only at send room, where tcp_poll also reports OUT once sends are shut.
    const shutWritable = sendShut && this.domain !== NetDomain.UNIX
    const writable = shutWritable || this.transportWritableNow() || this.soError !== 0
    const hangup = recvShut && sendShut
    return { readable, writable, hangup, error: this.soError !== 0 }
  }

  /** A reset, or a Unix stream peer's close, shuts both directions, as Linux's SHUTDOWN_MASK. */
  private bothShut(): boolean {
    return this.peerReset || (this.peerClosed && this.domain === NetDomain.UNIX)
  }

  /** Sends are shut, by `SHUT_WR` or by both directions shutting: Linux's SEND_SHUTDOWN. */
  sendsShut(): boolean {
    return this.shutWr || this.bothShut()
  }

  private transportWritableNow(): boolean {
    if (!this.transport) return false
    return this.transport.socket.writableNow()
  }

  /** Attach an established loopback transport and wire receive/EOF/writable/reset notifications. */
  attachLoopback(
    socket: LoopbackSocket,
    local: KernelSocketAddr | undefined,
    peer: KernelSocketAddr | undefined,
  ): void {
    this.transport = { kind: "loopback", socket }
    this.localAddr = local
    this.peerAddr = peer
    this.state = SocketState.Connected
    socket.receive(this.createLoopbackSink())
    this.notifyChange()
  }

  /** Create a `SocketSink` wired to this endpoint's shared receive queue. */
  createLoopbackSink(): SocketSink {
    return {
      data: (bytes) => {
        if (this.fdsClosed || this.shutRd) {
          this.transport?.socket.consumed(bytes.byteLength)
          return
        }
        this.recvQueue.push(bytes)
        this.notifyChange()
      },
      end: () => {
        if (this.peerEnded) return
        this.peerEnded = true
        this.notifyChange()
      },
      writable: () => {
        this.notifyChange()
      },
      reset: () => {
        this.peerReset = true
        this.setSoError(ECONNRESET)
        this.notifyChange()
      },
      peerClosed: (reset) => {
        this.peerClosed = true
        if (reset) this.resetByPeer()
        this.notifyChange()
      },
    }
  }

  /**
   * The peer's reset: Linux's tcp_reset and unix_release_sock shut both directions and leave
   * `ECONNRESET` pending, or `EPIPE` for a TCP socket that had already received the peer's FIN.
   * A TCP connection already shut both ways is closed, and tcp_reset ignores a reset there.
   */
  private resetByPeer(): void {
    const tcp = this.domain !== NetDomain.UNIX
    if (tcp && this.peerEnded && this.shutWr) return
    this.peerReset = true
    this.setSoError(tcp && this.peerEnded ? EPIPE : ECONNRESET)
  }

  /** Create an `OutboundSink` wired to this endpoint's shared receive queue and `SO_ERROR`. */
  createOutboundSink(shouldAbortConnect?: () => boolean): {
    readonly sink: OutboundSink
    readonly attempt: ConnectAttempt
  } {
    const attemptGen = ++this.outboundAttemptGen
    const attempt: ConnectAttempt = { outcome: { kind: ConnectOutcome.Pending } }
    this.activeConnectAttempt = attempt
    let pendingLocal: PeerAddr | undefined
    let pendingPeer: PeerAddr | undefined
    const stale = () => attemptGen !== this.outboundAttemptGen
    const sink: OutboundSink = {
      open: (local, peer) => {
        if (stale() || this.fdsClosed || this.state !== SocketState.Connecting) return
        if (shouldAbortConnect?.()) {
          this.abortPendingConnect()
          return
        }
        pendingLocal = local
        pendingPeer = peer
      },
      ready: () => {
        if (stale() || this.fdsClosed || this.state !== SocketState.Connecting) return
        if (shouldAbortConnect?.()) {
          this.abortPendingConnect()
          return
        }
        if (!this.localAddr && pendingLocal) {
          this.localAddr = peerAddrToKernel(this.domain, pendingLocal)
        }
        if (pendingPeer) {
          this.peerAddr = peerAddrToKernel(this.domain, pendingPeer)
        }
        this.state = SocketState.Connected
        if (attempt.outcome.kind === ConnectOutcome.Pending) {
          attempt.outcome = { kind: SocketState.Connected }
        }
        this.notifyChange()
      },
      data: (bytes) => {
        if (stale()) return
        if (this.fdsClosed || this.shutRd) {
          this.transport?.socket.consumed(bytes.byteLength)
          return
        }
        this.recvQueue.push(bytes)
        this.notifyChange()
      },
      end: () => {
        if (stale() || this.peerEnded) return
        this.peerEnded = true
        this.notifyChange()
      },
      writable: () => {
        if (stale()) return
        this.notifyChange()
      },
      error: (failure: NetError) => {
        if (stale()) return
        const errno = netErrorErrno(failure.code)
        this.setSoError(errno)
        if (this.state === SocketState.Connecting) {
          this.state = this.registration ? SocketState.Bound : SocketState.Unbound
          this.connectFailed = true
          this.transport = undefined
          if (attempt.outcome.kind === ConnectOutcome.Pending) {
            attempt.outcome = { kind: ConnectOutcome.Failed, errno }
          }
        } else {
          this.peerReset = true
        }
        this.notifyChange()
      },
    }
    return { sink, attempt }
  }

  /**
   * A loopback connect the namespace refused. Linux's connect sends a SYN and the reset comes back
   * after it returns, so the attempt fails as an outbound one does: a nonblocking connect returns
   * `EINPROGRESS` with the error in `SO_ERROR` and both directions shut, and a blocking one takes
   * the error back through `disconnectFailedConnect`.
   */
  refuseConnect(errno: number): ConnectResult {
    this.setSoError(errno)
    this.connectFailed = true
    this.notifyChange()
    const attempt: ConnectAttempt = { outcome: { kind: ConnectOutcome.Failed, errno } }
    return { kind: ConnectOutcome.Pending, attempt }
  }

  /**
   * Linux's `tcp_disconnect` after a failed connect: take the pending error and reopen both
   * directions, leaving a socket that was never connected.
   */
  disconnectFailedConnect(): number {
    this.connectFailed = false
    return this.takeSoError()
  }

  /** Abort and disarm an in-flight blocking outbound connect attempt (I10 cancel-before-effect). */
  abortPendingConnect(): void {
    if (this.state !== SocketState.Connecting) return
    this.outboundAttemptGen++
    if (this.activeConnectAttempt?.outcome.kind === ConnectOutcome.Pending) {
      this.activeConnectAttempt.outcome = { kind: ConnectOutcome.Cancelled }
    }
    this.activeConnectAttempt = undefined
    const active = this.transport
    this.transport = undefined
    this.state = this.registration ? SocketState.Bound : SocketState.Unbound
    active?.socket.close()
    this.notifyChange()
  }

  setTransport(transport: ActiveTransport | undefined): void {
    this.transport = transport
  }

  setRegistration(registration: ListenerRegistration | undefined, backlogLimit = 0): void {
    this.registration = registration
    this.backlogLimit = backlogLimit
  }

  getRegistration(): ListenerRegistration | undefined {
    return this.registration
  }

  /** Number of pending accepted connections (unclaimed + claimed-uncommitted). */
  pendingCount(): number {
    return this.pendingAccepts.length
  }

  /** Enqueue a newly accepted peer endpoint onto this listener. */
  enqueueAccepted(peerEndpointId: number): void {
    if (this.fdsClosed || this.state !== SocketState.Listening) {
      this.table.onLastRef(peerEndpointId)
      return
    }
    this.pendingAccepts.push({ endpointId: peerEndpointId })
    this.notifyChange()
  }

  /**
   * Claim the first unclaimed pending accepted connection in place without removing it from
   * `pendingAccepts` (so `pendingCount()` still respects `backlog` until `commitClaimedAccept`).
   */
  claimNextAccept(claimId: number): KernelSocketEndpoint | undefined {
    if (this.fdsClosed || this.state !== SocketState.Listening) return undefined
    for (let i = 0; i < this.pendingAccepts.length; i++) {
      const entry = this.pendingAccepts[i]!
      if (entry.claimedBy !== undefined) continue
      entry.claimedBy = claimId
      return this.table.get(entry.endpointId)
    }
    return undefined
  }

  /** Commit a claimed accept after `commitSocketSlot` published the peer fd in the fs kernel. */
  commitClaimedAccept(claimId: number): boolean {
    const idx = this.pendingAccepts.findIndex((entry) => entry.claimedBy === claimId)
    if (idx < 0) return false
    this.pendingAccepts.splice(idx, 1)
    if (this.pendingCount() < this.backlogLimit) {
      this.backlogQueue.wake(1)
    }
    this.notifyChange()
    return true
  }

  /**
   * Release a claimed accept back in place on `EMFILE`, cancellation, or rollback so the exact
   * same peer stays at the front of the queue for the next `accept4`. If the listener closed in
   * the meantime, destroy the stranded peer cleanly instead.
   */
  releaseClaimedAccept(claimId: number): boolean {
    const idx = this.pendingAccepts.findIndex((entry) => entry.claimedBy === claimId)
    if (idx < 0) return false
    const entry = this.pendingAccepts[idx]!
    if (this.fdsClosed || this.state !== SocketState.Listening) {
      this.pendingAccepts.splice(idx, 1)
      this.abandonAccept(entry.endpointId)
      return true
    }
    entry.claimedBy = undefined
    this.notifyChange()
    return true
  }

  /** Number of parked FIFO backlog waiters on this listener endpoint. */
  backlogWaiterCount(): number {
    return this.backlogQueue.size
  }

  /** Subscribe to backlog space or listener close notifications on this listener endpoint. */
  waitForBacklogSpace(wake: (outcome: BacklogWake) => void): () => void {
    return this.backlogQueue.wait(wake)
  }

  /** Wake up to `count` FIFO backlog waiters when capacity increases (e.g. re-listen). */
  wakeBacklogWaiters(count: number): void {
    if (count > 0) this.backlogQueue.wake(count)
  }

  /** Park this connecting `AF_UNIX` endpoint on any `PathListener` (POSIX or `NetHelper`). */
  parkOnBacklogListener(
    listener: PathListener,
    wake: (reason: BacklogOutcome) => void,
  ): () => void {
    let settled = false
    const unsubscribe = listener.waitForBacklogSpace?.((outcome) => {
      if (settled) return
      settled = true
      this.waitingOnListeners.delete(handle)
      wake(outcome)
    })
    const handle: WaitingOnListener = {
      cancel: (notifyOutcome: BacklogOutcome | undefined) => {
        if (settled) return
        settled = true
        this.waitingOnListeners.delete(handle)
        unsubscribe?.()
        if (notifyOutcome !== undefined) wake(notifyOutcome)
      },
    }
    this.waitingOnListeners.add(handle)
    return () => {
      handle.cancel(undefined)
    }
  }

  /** Number of active backlog waiters parked on behalf of this connecting endpoint. */
  waitingOnListenerCount(): number {
    return this.waitingOnListeners.size
  }

  cancelWaitingOnListener(notifyEbadf = false): void {
    this.settleWaitingOnListeners(notifyEbadf ? BacklogOutcome.Ebadf : undefined)
  }

  wakeWaitingOnListeners(): void {
    this.settleWaitingOnListeners(BacklogOutcome.Space)
  }

  private settleWaitingOnListeners(notifyOutcome: BacklogOutcome | undefined): void {
    if (this.waitingOnListeners.size === 0) return
    const waiters = Array.from(this.waitingOnListeners)
    this.waitingOnListeners.clear()
    for (const waiter of waiters) {
      waiter.cancel(notifyOutcome)
    }
  }

  /** Capture an immutable contiguous peek snapshot without removing bytes or releasing credit. */
  peekBytes(maxLen: number): Uint8Array {
    return this.recvQueue.peekSnapshot(maxLen)
  }

  /** Consume up to `maxLen` bytes from the receive queue and release transport credit. */
  consumeBytes(maxLen: number): Uint8Array {
    const data = this.recvQueue.consume(maxLen)
    if (data.byteLength > 0) {
      this.transport?.socket.consumed(data.byteLength)
    }
    return data
  }

  /** Write bytes to the underlying transport (synchronous non-blocking step). */
  writeBytes(bytes: Uint8Array): SendResult {
    if (this.fdsClosed || this.state === SocketState.Closed)
      return { kind: SocketCallResult.Error, errno: EBADF }
    if (this.state !== SocketState.Connected || !this.transport)
      return { kind: SocketCallResult.Error, errno: ENOTCONN }
    // A pending error went first, through takeSendError; a socket whose sends are shut fails EPIPE.
    if (this.sendsShut()) return { kind: SocketCallResult.Error, errno: EPIPE }
    // A TCP peer that closed takes the bytes and answers with a reset, as Linux's peer does.
    if (this.peerClosed && this.domain !== NetDomain.UNIX) {
      this.resetByPeer()
      this.notifyChange()
      return { kind: SocketCallResult.Sent, count: bytes.byteLength }
    }
    const written = this.transport.socket.write(bytes)
    if (written === AGAIN) return { kind: SocketCallResult.Again }
    if (written === TCP_PIPE) return { kind: SocketCallResult.Error, errno: EPIPE }
    if (written === TCP_RESET) {
      this.peerReset = true
      return { kind: SocketCallResult.Error, errno: ECONNRESET }
    }
    if (written < 0) return { kind: SocketCallResult.Error, errno: ECONNRESET }
    return { kind: SocketCallResult.Sent, count: written }
  }

  shutdown(how: number): number {
    if (this.fdsClosed || this.state === SocketState.Closed) return EBADF
    if (how !== NetShutdownHow.RD && how !== NetShutdownHow.WR && how !== NetShutdownHow.RDWR) {
      return EINVAL
    }
    if (this.connectFailed) this.connectShut = true
    if (this.state !== SocketState.Connected) return ENOTCONN
    if (how === NetShutdownHow.RD || how === NetShutdownHow.RDWR) {
      this.shutRd = true
      const dropped = this.recvQueue.length
      this.recvQueue.clear()
      if (dropped > 0) this.transport?.socket.consumed(dropped)
    }
    if (how === NetShutdownHow.WR || how === NetShutdownHow.RDWR) {
      this.shutWr = true
      this.transport?.socket.shutdown()
    }
    this.notifyChange()
    return 0
  }

  /**
   * Fired immediately when the fs-kernel drops the last open descriptor (`onLastFdClosed`).
   * Unregisters listeners, fails parked backlog waiters with `ECONNREFUSED`, cancels any
   * `waitingOnListener` back-pointer with `EBADF`, closes unclaimed accepted peers and active
   * transport, and wakes all local waiters — even while a Page pin still defers `onLastRef`.
   */
  markLastFdClosed(namespace: NetNamespace): void {
    if (this.fdsClosed) return
    this.fdsClosed = true
    this.state = SocketState.Closed
    if (this.activeConnectAttempt?.outcome.kind === ConnectOutcome.Pending) {
      this.activeConnectAttempt.outcome = { kind: ConnectOutcome.Retired }
    }
    this.activeConnectAttempt = undefined
    this.cancelWaitingOnListener(true)
    this.unregisterListener(namespace)
    this.backlogQueue.close()
    this.closeUnclaimedAccepts()
    const transport = this.transport
    this.transport = undefined
    if (transport?.kind === "loopback") transport.socket.close(this.closeResets())
    else transport?.socket.close()
    this.datagram?.close()
    this.notifyChange()
  }

  /**
   * Whether closing resets the peer: Linux's tcp_close sends RST when received bytes are unread or
   * `SO_LINGER` is on with no time, unix_release_sock resets for unread bytes alone, and both reset
   * a connection the listener never accepted.
   */
  private closeResets(): boolean {
    if (this.abandoned || this.recvQueue.length > 0) return true
    return this.domain !== NetDomain.UNIX && this.lingerOn && this.lingerSec === 0
  }

  /** Fired when the fs-kernel drops the final reference (`onLastRef`, after all pins release). */
  destroy(namespace: NetNamespace): void {
    if (this.destroyed) return
    this.markLastFdClosed(namespace)
    this.destroyed = true
    // Any still-claimed accept entries belong to a dead owner, which never accepted them.
    const remaining = this.pendingAccepts.splice(0)
    for (let i = 0; i < remaining.length; i++) this.abandonAccept(remaining[i]!.endpointId)
    this.recvQueue.clear()
    this.observers.clear()
  }

  private unregisterListener(namespace: NetNamespace): void {
    const reg = this.registration
    if (!reg) return
    this.registration = undefined
    if (reg.kind === "tcp") {
      namespace.unlisten(this.table, this.id)
      return
    }
    if (reg.kind === "unix-path") {
      namespace.unlistenPath(this.table, this.id)
      return
    }
    namespace.unlistenAbstract(this.table, this.id)
  }

  /**
   * Closes a connection this listener never accepted. Linux resets its peer, TCP through
   * inet_csk_listen_stop and Unix streams through unix_release_sock.
   */
  private abandonAccept(endpointId: number): void {
    const accepted = this.table.get(endpointId)
    if (accepted) accepted.abandoned = true
    this.table.onLastRef(endpointId)
  }

  private closeUnclaimedAccepts(): void {
    const kept: PendingAcceptEntry[] = []
    for (let i = 0; i < this.pendingAccepts.length; i++) {
      const entry = this.pendingAccepts[i]!
      if (entry.claimedBy !== undefined) {
        kept.push(entry)
        continue
      }
      this.abandonAccept(entry.endpointId)
    }
    this.pendingAccepts.length = 0
    for (let i = 0; i < kept.length; i++) this.pendingAccepts.push(kept[i]!)
  }
}

/**
 * Runtime-wide Page-owned table of canonical POSIX socket endpoints layered directly on top of
 * `NetNamespace` and `OutboundSocket`.
 */
export class KernelSocketTable {
  private readonly endpoints = new Map<number, KernelSocketEndpoint>()
  private nextEndpointId = 1
  private disposed = false

  constructor(readonly namespace: NetNamespace) {}

  get(endpointId: number): KernelSocketEndpoint | undefined {
    return this.endpoints.get(endpointId)
  }

  get size(): number {
    return this.endpoints.size
  }

  /** Allocate a new unbound POSIX stream socket endpoint (`endpointId` is monotonic & never reused). */
  createSocket(
    domain: number,
    type: number,
    protocol: number,
  ): KernelSocketEndpoint | { readonly error: number } {
    if (this.disposed) return { error: ENOBUFS }
    if (domain !== NetDomain.INET4 && domain !== NetDomain.INET6 && domain !== NetDomain.UNIX) {
      return { error: EAFNOSUPPORT }
    }
    if (type !== NetType.STREAM && type !== NetType.DGRAM) return { error: ENOTSUP }
    if (type === NetType.DGRAM && domain === NetDomain.UNIX) return { error: ENOTSUP }
    const effectiveProtocol = socketProtocol(domain, type)
    if (protocol !== NetProtocol.DEFAULT && protocol !== effectiveProtocol) {
      return { error: EPROTONOSUPPORT }
    }
    const ep = new KernelSocketEndpoint(
      this,
      this.nextEndpointId++,
      domain,
      type,
      effectiveProtocol,
    )
    this.endpoints.set(ep.id, ep)
    return ep
  }

  /** Allocate two connected `AF_UNIX` stream endpoints backed by one `NetNamespace` loopback pair. */
  createSocketPair(
    domain: number,
    type: number,
    protocol: number,
  ): readonly [KernelSocketEndpoint, KernelSocketEndpoint] | { readonly error: number } {
    if (this.disposed) return { error: ENOBUFS }
    if (domain !== NetDomain.UNIX) return { error: EAFNOSUPPORT }
    if (type !== NetType.STREAM) return { error: ENOTSUP }
    if (protocol !== NetProtocol.DEFAULT) return { error: EPROTONOSUPPORT }
    const epA = new KernelSocketEndpoint(
      this,
      this.nextEndpointId++,
      NetDomain.UNIX,
      NetType.STREAM,
      NetProtocol.DEFAULT,
    )
    const epB = new KernelSocketEndpoint(
      this,
      this.nextEndpointId++,
      NetDomain.UNIX,
      NetType.STREAM,
      NetProtocol.DEFAULT,
    )
    const pair = this.namespace.createPair(epA.createLoopbackSink(), epB.createLoopbackSink())
    if (typeof pair === "number") return { error: pair }
    const unnamed: KernelSocketAddr = { domain: 3, path: "" }
    epA.setTransport({ kind: "loopback", socket: pair[0] })
    epA.localAddr = unnamed
    epA.peerAddr = unnamed
    epA.state = SocketState.Connected
    epB.setTransport({ kind: "loopback", socket: pair[1] })
    epB.localAddr = unnamed
    epB.peerAddr = unnamed
    epB.state = SocketState.Connected
    this.endpoints.set(epA.id, epA)
    this.endpoints.set(epB.id, epB)
    return [epA, epB]
  }

  /** Bind a TCP (`INET4`/`INET6`) socket; port is reserved without publishing `generation` until `listen()`. */
  bindTcp(endpoint: KernelSocketEndpoint, addr: KernelSocketAddr): number {
    if (this.disposed || endpoint.fdsClosed) return EBADF
    if (endpoint.domain === NetDomain.UNIX || addr.domain !== endpoint.domain) return EINVAL
    if (endpoint.state !== SocketState.Unbound) return EINVAL
    const host = normalizeBindHost(endpoint.domain, addr.address)
    if (!host) return EADDRNOTAVAIL
    if (!Number.isInteger(addr.port) || addr.port < 0 || addr.port > 65535) return EINVAL
    const boundPort = this.namespace.listen(addr.port, {
      owner: this,
      handle: endpoint.id,
      local: { ...host, port: addr.port },
      pending: () => endpoint.pendingCount(),
      v6only: endpoint.v6only,
      accept: (peer, local, socket) => {
        this.acceptTcpPeer(endpoint, peer, local, socket)
      },
    })
    if (boundPort < 0) return mapTcpConnectStatus(boundPort)
    const local = this.namespace.address(boundPort)
    if (!local) return EADDRINUSE
    endpoint.localAddr = peerAddrToKernel(endpoint.domain, local)
    endpoint.setRegistration({ kind: "tcp", local }, 0)
    endpoint.state = SocketState.Bound
    return 0
  }

  /** Bind an `AF_UNIX` abstract-namespace socket (`accepting = false` until `listen()`). */
  bindUnixAbstract(endpoint: KernelSocketEndpoint, name: string, pathBytes?: Uint8Array): number {
    if (this.disposed || endpoint.fdsClosed) return EBADF
    if (endpoint.domain !== NetDomain.UNIX) return EINVAL
    if (endpoint.state !== SocketState.Unbound) return EINVAL
    const err = abstractInputError(name, pathBytes)
    if (err !== 0) return err
    const localAddr: KernelSocketAddr = pathBytes
      ? { domain: 3, path: name, pathBytes }
      : { domain: 3, path: name }
    const listener = this.createPathListener(endpoint, localAddr)
    const bound = this.namespace.listenAbstract(name, listener)
    if (bound !== 0) return bound
    endpoint.localAddr = localAddr
    endpoint.setRegistration({ kind: "unix-abstract", listener }, 0)
    endpoint.state = SocketState.Bound
    return 0
  }

  /**
   * Bind an `AF_UNIX` pathname socket using a pre-reserved listener slot (`reservePathListener`)
   * and mount-disambiguated `SocketKey` from `bindProcessSocketPath`.
   */
  bindUnixPath(
    endpoint: KernelSocketEndpoint,
    key: SocketKey,
    displayPath: string,
    pathBytes?: Uint8Array,
  ): number {
    if (this.disposed || endpoint.fdsClosed) {
      this.namespace.releasePathListener()
      return EBADF
    }
    if (endpoint.domain !== NetDomain.UNIX || endpoint.state !== SocketState.Unbound) {
      this.namespace.releasePathListener()
      return EINVAL
    }
    const localAddr: KernelSocketAddr = pathBytes
      ? { domain: 3, path: displayPath, pathBytes }
      : { domain: 3, path: displayPath }
    const listener = this.createPathListener(endpoint, localAddr)
    const bound = this.namespace.listenPath(key, listener)
    if (bound !== 0) return bound
    endpoint.localAddr = localAddr
    endpoint.setRegistration({ kind: "unix-path", listener }, 0)
    endpoint.state = SocketState.Bound
    return 0
  }

  /** Transition a bound socket to listening (`generation` committed on TCP; `accepting = true` on Unix). */
  listen(endpoint: KernelSocketEndpoint, backlog: number): number {
    if (this.disposed || endpoint.fdsClosed) return EBADF
    if (endpoint.datagram) return ENOTSUP
    if (!endpoint.canListen()) return EINVAL
    if (endpoint.state === SocketState.Unbound) {
      if (endpoint.domain === NetDomain.UNIX) return EINVAL
      const autoBindAddr: KernelSocketAddr =
        endpoint.domain === NetDomain.INET4
          ? { domain: 1, address: "0.0.0.0", port: 0 }
          : { domain: 2, address: "::", port: 0, scopeId: 0 }
      const err = this.bindTcp(endpoint, autoBindAddr)
      if (err !== 0) return err
    }
    const reg = endpoint.getRegistration()
    if (!reg) return EINVAL
    const limit = clampBacklog(endpoint.domain, backlog)
    if (reg.kind === "tcp") {
      this.namespace.updateListener(reg.local, {
        backlogLimit: limit,
        v6only: endpoint.v6only,
      })
      if (!this.namespace.commitListener(reg.local)) return EINVAL
      endpoint.setRegistration(reg, limit)
      endpoint.state = SocketState.Listening
      return 0
    }
    reg.listener.backlogLimit = limit
    reg.listener.accepting = true
    endpoint.setRegistration(reg, limit)
    endpoint.state = SocketState.Listening
    const capacity = limit - endpoint.pendingCount()
    if (capacity > 0) endpoint.wakeBacklogWaiters(capacity)
    return 0
  }

  /** Connect a TCP (`INET4`/`INET6`) socket to a loopback listener or external `NetConnect` target. */
  connectTcp(
    endpoint: KernelSocketEndpoint,
    addr: KernelSocketAddr,
    egress?: NetworkEgress,
    shouldAbortConnect?: () => boolean,
  ): ConnectResult {
    if (this.disposed || endpoint.fdsClosed) return { kind: SocketCallResult.Error, errno: EBADF }
    if (endpoint.domain === NetDomain.UNIX || addr.domain !== endpoint.domain) {
      return { kind: SocketCallResult.Error, errno: EINVAL }
    }
    if (endpoint.state === SocketState.Connected)
      return { kind: SocketCallResult.Error, errno: EISCONN }
    if (endpoint.state === SocketState.Connecting)
      return { kind: SocketCallResult.Error, errno: EALREADY }
    if (endpoint.state === SocketState.Listening || endpoint.connectShut)
      return { kind: SocketCallResult.Error, errno: EINVAL }
    // Linux's __inet_stream_connect: a connect after a failed attempt reports that failure, or
    // ECONNABORTED once SO_ERROR took it, and leaves the socket unconnected for the next connect.
    if (endpoint.connectFailed) {
      return {
        kind: SocketCallResult.Error,
        errno: endpoint.disconnectFailedConnect() || ECONNABORTED,
      }
    }
    if (!Number.isInteger(addr.port) || addr.port < 0 || addr.port > 65535) {
      return { kind: SocketCallResult.Error, errno: ECONNREFUSED }
    }
    if (
      endpoint.domain === NetDomain.INET6 &&
      endpoint.v6only &&
      isIpv4MappedAddress(addr.address)
    ) {
      return { kind: SocketCallResult.Error, errno: ENETUNREACH }
    }
    const boundReg = endpoint.getRegistration()
    const sourceLocal = boundReg?.kind === "tcp" ? boundReg.local : undefined
    const loopbackHost = normalizeLoopbackConnectHost(endpoint.domain, addr.address)
    if (loopbackHost !== undefined) {
      if (
        endpoint.domain === NetDomain.INET6 &&
        sourceLocal?.address === "::1" &&
        loopbackHost === "127.0.0.1"
      ) {
        return { kind: SocketCallResult.Error, errno: EADDRNOTAVAIL }
      }
      const connected = this.namespace.connect(
        addr.port,
        endpoint.createLoopbackSink(),
        loopbackHost,
        sourceLocal,
        egress,
      )
      // A closed port's reset, port zero's included, comes after connect returns. A full backlog
      // refuses at once, so a retry connects as soon as the listener has room.
      if (connected === TCP_REFUSED) return endpoint.refuseConnect(ECONNREFUSED)
      if (typeof connected === "number") {
        return { kind: SocketCallResult.Error, errno: mapTcpConnectStatus(connected) }
      }
      endpoint.setTransport({ kind: "loopback", socket: connected.socket })
      endpoint.localAddr = peerAddrToKernel(endpoint.domain, connected.local)
      endpoint.peerAddr = peerAddrToKernel(endpoint.domain, connected.peer)
      endpoint.state = SocketState.Connected
      endpoint.notifyChange()
      return { kind: SocketState.Connected }
    }
    if (addr.port === 0) return { kind: SocketCallResult.Error, errno: ECONNREFUSED }
    const outboundConnect = egress?.connect
    if (!outboundConnect) return { kind: SocketCallResult.Error, errno: ENETUNREACH }
    // External NetConnect has no source-bind contract; refuse bound outbound connects honestly
    // instead of reporting a local address/port the connector cannot honor.
    if (sourceLocal) return { kind: SocketCallResult.Error, errno: EADDRNOTAVAIL }
    const { sink, attempt } = endpoint.createOutboundSink(shouldAbortConnect)
    const names = () => this.namespace.nameHints.names(egress, addr.address)
    const outbound = new OutboundSocket(
      { host: addr.address, port: addr.port },
      sink,
      () => {},
      names,
    )
    endpoint.setTransport({ kind: "outbound", socket: outbound })
    endpoint.state = SocketState.Connecting
    outbound.start(outboundConnect)
    return { kind: ConnectOutcome.Pending, attempt }
  }

  /** Connect an `AF_UNIX` endpoint to a resolved pathname `SocketKey`. */
  connectUnixPath(
    endpoint: KernelSocketEndpoint,
    key: SocketKey,
    displayPath: string,
    pathBytes?: Uint8Array,
  ): ConnectResult {
    return this.connectUnixTarget(
      endpoint,
      () => this.namespace.connectPath(key, endpoint.createLoopbackSink()),
      () => this.namespace.getPathListener(key),
      pathBytes ? { domain: 3, path: displayPath, pathBytes } : { domain: 3, path: displayPath },
    )
  }

  /** Connect an `AF_UNIX` endpoint to an abstract-namespace name. */
  connectUnixAbstract(
    endpoint: KernelSocketEndpoint,
    name: string,
    pathBytes?: Uint8Array,
  ): ConnectResult {
    const invalid = abstractInputError(name, pathBytes)
    if (invalid !== 0) return { kind: SocketCallResult.Error, errno: invalid }
    return this.connectUnixTarget(
      endpoint,
      () => this.namespace.connectAbstract(name, endpoint.createLoopbackSink()),
      () => this.namespace.getAbstractListener(name),
      pathBytes ? { domain: 3, path: name, pathBytes } : { domain: 3, path: name },
    )
  }

  private connectUnixTarget(
    endpoint: KernelSocketEndpoint,
    tryConnect: () => LoopbackSocket | number,
    lookupListener: () => PathListener | undefined,
    peerAddr: KernelSocketAddr,
  ): ConnectResult {
    if (this.disposed || endpoint.fdsClosed) return { kind: SocketCallResult.Error, errno: EBADF }
    if (endpoint.domain !== NetDomain.UNIX) return { kind: SocketCallResult.Error, errno: EINVAL }
    if (endpoint.state === SocketState.Connected)
      return { kind: SocketCallResult.Error, errno: EISCONN }
    if (endpoint.state === SocketState.Connecting)
      return { kind: SocketCallResult.Error, errno: EALREADY }
    if (endpoint.state === SocketState.Listening)
      return { kind: SocketCallResult.Error, errno: EINVAL }
    const result = tryConnect()
    if (typeof result !== "number") {
      endpoint.setTransport({ kind: "loopback", socket: result })
      endpoint.peerAddr = peerAddr
      endpoint.state = SocketState.Connected
      endpoint.wakeWaitingOnListeners()
      endpoint.notifyChange()
      return { kind: SocketState.Connected }
    }
    if (result === BACKLOG_FULL) {
      const pathListener = lookupListener()
      if (pathListener?.waitForBacklogSpace) {
        return { kind: SocketCallResult.BacklogFull, listener: pathListener }
      }
      return { kind: SocketCallResult.Error, errno: EAGAIN }
    }
    return { kind: SocketCallResult.Error, errno: result }
  }

  /** Invoked when the fs-kernel closes the last open fd for `endpointId` (I1). */
  onLastFdClosed(endpointId: number): void {
    const ep = this.endpoints.get(endpointId)
    if (!ep) return
    ep.markLastFdClosed(this.namespace)
  }

  /** Invoked when the fs-kernel drops the final reference (including all pins) for `endpointId` (I1/I3). */
  onLastRef(endpointId: number): void {
    const ep = this.endpoints.get(endpointId)
    if (!ep) return
    this.endpoints.delete(endpointId)
    ep.destroy(this.namespace)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const id of Array.from(this.endpoints.keys())) {
      this.onLastRef(id)
    }
  }

  private createPathListener(
    listenerEndpoint: KernelSocketEndpoint,
    localAddr: KernelSocketAddr,
  ): PathListener {
    return {
      owner: this,
      handle: listenerEndpoint.id,
      accepting: false,
      backlogLimit: MAX_UNIX_BACKLOG,
      pending: () => listenerEndpoint.pendingCount(),
      waitForBacklogSpace: (wake) => listenerEndpoint.waitForBacklogSpace(wake),
      accept: (socket) => {
        const peer = new KernelSocketEndpoint(
          this,
          this.nextEndpointId++,
          NetDomain.UNIX,
          NetType.STREAM,
          NetProtocol.DEFAULT,
        )
        this.endpoints.set(peer.id, peer)
        peer.attachLoopback(socket, localAddr, { domain: 3, path: "" })
        listenerEndpoint.enqueueAccepted(peer.id)
      },
    }
  }

  private acceptTcpPeer(
    listenerEndpoint: KernelSocketEndpoint,
    peerAddr: PeerAddr,
    localAddr: PeerAddr,
    socket: LoopbackSocket,
  ): void {
    const peer = new KernelSocketEndpoint(
      this,
      this.nextEndpointId++,
      listenerEndpoint.domain,
      NetType.STREAM,
      NetProtocol.TCP,
    )
    this.endpoints.set(peer.id, peer)
    peer.attachLoopback(
      socket,
      peerAddrToKernel(listenerEndpoint.domain, localAddr),
      peerAddrToKernel(listenerEndpoint.domain, peerAddr),
    )
    listenerEndpoint.enqueueAccepted(peer.id)
  }
}

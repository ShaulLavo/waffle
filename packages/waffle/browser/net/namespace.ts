import {
  NetModuleError,
  TCP_IN_USE,
  TCP_REFUSED,
  TCP_PIPE,
  TCP_INVALID,
  TCP_RESET,
} from "./tcp-status.js"
import {
  BacklogOutcome,
  IpFamily,
  TcpReplyCell,
  TcpReplyDone,
  type BacklogWake,
} from "./net-constants.js"
import { AGAIN, ERROR, UNSUPPORTED, type PeerAddr } from "./protocol.js"
import {
  loadBufferNetworkModule,
  NetworkOwnerFailure,
  type BufferNetworkModule as NetworkModule,
} from "./buffer-module.js"
import {
  acceptedAddress,
  loopbackAddress,
  moduleAddress as address,
  tcpAddress,
} from "./address.js"
import { ECONNREFUSED, EADDRINUSE, ENOBUFS } from "./unix-status.js"
import { EINVAL, ENETDOWN } from "../../core/control/errno.js"
import { DatagramPort, type DatagramReceiver } from "./datagram-port.js"
import { NameHints } from "./name-hints.js"
import type { NetworkEgress } from "./outbound.js"

export { TCP_IN_USE, TCP_REFUSED, TCP_PIPE, TCP_INVALID, TCP_RESET }
/** Shared pre-allocation backlog exhaustion sentinel (distinct from TCP_REFUSED / ECONNREFUSED). */
export const BACKLOG_FULL = -15

// Keep module evaluation synchronous. A suspended network compile can expose uninitialized
// class bindings to concurrent dynamic imports on affected module loaders.
let compilation: ReturnType<typeof loadBufferNetworkModule> | undefined
export interface SocketSink {
  data(bytes: Uint8Array): void
  end(): void
  writable?(): void
  /** The network module failed: bytes not yet delivered are lost. Called at most once. */
  reset?(): void
  /**
   * The peer closed its socket, after the bytes it sent were delivered. Unlike the `end()` a
   * write half-close also gives, nothing written back can be read any more. A peer that `reset`
   * its end, by closing with received bytes unread or lingering zero seconds, delivers no `end()`:
   * as with Linux's RST, the reset takes the FIN's place.
   */
  peerClosed?(reset: boolean): void
}
/** Runs a module operation; a terminal failure retires the namespace and yields `failed`. */
type Guard = <T>(operation: () => T, failed: T) => T
export interface TcpListener {
  owner: object
  handle: number
  local: PeerAddr
  /** Connections pending acceptance on this listener (including claimed-uncommitted entries). */
  pending?(): number
  /** Maximum pending queue depth enforced before allocating a loopback pair. */
  backlogLimit?: number
  /** When true on a wildcard IPv6 bind (`::`), IPv4 connects are refused before `net_connect`. */
  v6only?: boolean
  /** `egress` is the record of the process whose `connect` made the connection, if any. */
  accept(
    peer: PeerAddr,
    local: PeerAddr,
    socket: LoopbackSocket,
    egress: NetworkEgress | undefined,
  ): void
}
type ListenerBinding = TcpListener & { generation?: number }
/** Backend node identity of a socket, scoped by the root of the path scope and mount key. */
export interface SocketKey {
  readonly rootIno: number
  readonly mountKey: number
  readonly ino: number
}
/** FIFO waiter queue shared by `KernelSocketEndpoint` and `NetHelper` Unix listeners. */
export class BacklogWaitQueue {
  private readonly waiters: Array<{
    readonly wake: (outcome: BacklogWake) => void
    settled: boolean
  }> = []

  get size(): number {
    return this.waiters.length
  }

  wait(wake: (outcome: BacklogWake) => void): () => void {
    const entry = { wake, settled: false }
    this.waiters.push(entry)
    return () => {
      if (entry.settled) return
      entry.settled = true
      const idx = this.waiters.indexOf(entry)
      if (idx >= 0) this.waiters.splice(idx, 1)
    }
  }

  wake(count: number): void {
    this.drain(BacklogOutcome.Space, count)
  }

  close(): void {
    this.drain(BacklogOutcome.Closed, Number.POSITIVE_INFINITY)
  }

  private drain(outcome: BacklogWake, limit: number): void {
    let woken = 0
    while (woken < limit && this.waiters.length > 0) {
      const entry = this.waiters.shift()!
      if (entry.settled) continue
      entry.settled = true
      entry.wake(outcome)
      woken++
    }
  }
}

export interface PathListener {
  owner: object
  handle: number
  /** False while bound before `listen()`; omitted defaults to true for NetHelper listeners. */
  accepting?: boolean
  /** Max pending queue depth (clamped 1..64); omitted defaults to PATH_BACKLOG (64). */
  backlogLimit?: number
  /** Connections announced to the guest and not accepted yet (including claimed-uncommitted). */
  pending(): number
  accept(socket: LoopbackSocket): void
  /** Subscribe to backlog space or listener close notifications (returns unsubscribe callback). */
  waitForBacklogSpace?(wake: (outcome: BacklogWake) => void): () => void
}
/** The kernel DNS forwarder's port on 127.0.0.1, reserved for UDP and TCP at creation. */
export const DNS_PORT = 53
const DNS_HOST = { address: "127.0.0.1", family: IpFamily.V4 } as const

/**
 * The forwarder behind the reserved DNS port. The first socket lane installs it; until then a
 * datagram to the port is dropped and a connection to it closed.
 */
export interface DnsService {
  /** One datagram from `binding`, sent by a process holding `egress`. */
  datagram(
    source: PeerAddr,
    bytes: Uint8Array,
    binding: DatagramPort,
    egress: NetworkEgress | undefined,
  ): void
  /** One connection, made by a process holding `egress`. */
  accept(socket: LoopbackSocket, egress: NetworkEgress | undefined): void
  /**
   * One query from inside the kernel, under `egress`: its response, or a SERVFAIL reply. Rejects
   * with the signal's reason once `signal` aborts, and when the forwarder is disposed.
   */
  query(
    message: Uint8Array,
    egress: NetworkEgress | undefined,
    signal: AbortSignal,
  ): Promise<Uint8Array>
  dispose(): void
}

/** Runtime-wide caps shared by pathname and abstract sockets. Unaccepted connections count as
 * pairs. */
const PATH_LISTENERS = 128
const PATH_PAIRS = 128
const PATH_BACKLOG = 64
const bindingKey = (key: SocketKey) => `${key.rootIno}:${key.mountKey}:${key.ino}`
function status(value: number): number {
  switch (value) {
    case NetModuleError.WouldBlock:
      return AGAIN
    case NetModuleError.InvalidInput:
      return TCP_INVALID
    case NetModuleError.AddrInUse:
      return TCP_IN_USE
    case NetModuleError.ConnectionRefused:
      return TCP_REFUSED
    case NetModuleError.BrokenPipe:
      return TCP_PIPE
    case NetModuleError.Unsupported:
      return UNSUPPORTED
    default:
      return value < 0 ? ERROR : value
  }
}
function kind(local: Omit<PeerAddr, "port">): number {
  if (local.family === IpFamily.V4) return local.address === "0.0.0.0" ? 40 : 4
  return local.address === "::" ? 60 : 6
}
function target(host: string | undefined, local: PeerAddr): number {
  if (host === undefined) return local.family === IpFamily.V4 ? 4 : 6
  const address = tcpAddress(host)
  if (!address) return 0
  return address.family === IpFamily.V4 ? 4 : 6
}
// Cancelling a virtual stream withdraws its receiver immediately. Only a socket close
// leaves TCP able to send once into the closed peer.
const CloseKind = { Socket: "socket", Cancelled: "cancelled" } as const
type CloseKind = (typeof CloseKind)[keyof typeof CloseKind]

/** Event/ring edge only. Rust owns bytes, credit, half-close and token validity. */
export class LoopbackSocket {
  private peer: LoopbackSocket | null = null
  private sink: SocketSink | null = null
  private closed?: CloseKind
  private ended = false
  /** The peer closed with a reset, which takes the place of this end's `end()`. */
  private resetByPeer = false
  /** Set once by a terminal module failure. The socket then never calls the module. */
  private failed = false
  private writers = new Set<() => void>()
  constructor(
    private module: NetworkModule,
    private id: number,
    private release: () => void,
    private guard: Guard,
    private reset: (sink: SocketSink) => void,
  ) {}
  pair(peer: LoopbackSocket): void {
    this.peer = peer
  }
  receive(sink: SocketSink): void {
    if (this.failed) return this.reset(sink)
    this.sink = sink
    this.drain()
  }
  private take(): Uint8Array | number {
    return this.guard(() => this.module.read("net_take", this.id, this.module.capacity), 0)
  }
  private drain(): void {
    if (this.closed || this.failed || !this.sink) return
    for (;;) {
      const bytes = this.take()
      if (typeof bytes === "number" || bytes.length === 0) break
      this.sink.data(bytes)
      if (this.closed || !this.sink) return
    }
    if (this.failed || this.ended || this.resetByPeer) return
    if (!this.guard(() => this.module.call("net_ended", this.id), 0)) return
    this.ended = true
    this.sink.end()
  }
  /** Module failure: a reset, not an end. Unblocks writers so they observe TCP_RESET. */
  fail(): SocketSink | null {
    if (this.closed || this.failed) return null
    this.failed = true
    const sink = this.sink
    this.sink = null
    this.wakeWriters()
    return sink
  }
  /** A clean TCP close accepts one nonempty write and answers with a reset after FIN.
   * A half-closed peer is still open and receives the bytes normally. */
  writeTcp(bytes: Uint8Array): number {
    if (this.closed || this.failed || this.peer?.closed !== CloseKind.Socket || !bytes.length)
      return this.write(bytes)
    if (this.resetByPeer) return this.ended ? TCP_PIPE : TCP_RESET
    this.resetByPeer = true
    this.closedByPeer(true)
    return bytes.length
  }

  write(bytes: Uint8Array): number {
    if (this.closed) return TCP_PIPE
    if (this.failed) return TCP_RESET
    let count = 0
    while (count < bytes.length) {
      if (this.failed) return count || TCP_RESET
      const chunk = bytes.subarray(count, count + this.module.capacity)
      const written = this.guard(
        () => status(this.module.write("net_write", this.id, chunk)),
        TCP_RESET,
      )
      if (written < 0) return count || written
      count += written
      this.peer?.drain()
    }
    return count
  }
  consumed(bytes: number): void {
    if (this.closed || this.failed) return
    if (!this.guard(() => this.module.call("net_consumed", this.id, bytes), 0)) return
    this.peer?.wakeWriters()
    this.peer?.sink?.writable?.()
  }
  /** A failed socket reports writable so its next write returns the sticky TCP_RESET. */
  writableNow(): boolean {
    if (this.closed) return false
    return this.failed || Boolean(this.guard(() => this.module.call("net_writable", this.id), 1))
  }
  writable(): Promise<void> {
    if (this.closed || this.writableNow()) return Promise.resolve()
    return new Promise((resolve) => this.writers.add(resolve))
  }
  private wakeWriters(): void {
    for (const resolve of this.writers) resolve()
    this.writers.clear()
  }
  shutdown(): void {
    if (this.closed || this.failed) return
    this.guard(() => this.module.call("net_shutdown", this.id), 0)
    this.peer?.drain()
  }
  /**
   * Closes this end. `reset` resets the peer in place of ending it, as when the owner holds
   * received bytes it never read.
   */
  close(reset = false): void {
    this.finish(CloseKind.Socket, reset)
  }
  cancel(): void {
    this.finish(CloseKind.Cancelled, false)
  }
  private finish(kind: CloseKind, reset: boolean): void {
    if (this.closed) return
    this.closed = kind
    this.release()
    if (!this.failed) this.guard(() => this.module.call("net_close", this.id), 0)
    if (reset && this.peer) this.peer.resetByPeer = true
    try {
      this.peer?.drain()
    } finally {
      this.sink = null
      this.wakeWriters()
      this.peer?.wakeWriters()
    }
    this.peer?.closedByPeer(reset)
  }
  private closedByPeer(reset: boolean): void {
    if (this.closed || this.failed) return
    this.sink?.peerClosed?.(reset)
  }
}
export interface NetNamespaceOptions {
  /** The monotonic millisecond clock name hints expire on; defaults to `performance.now`. */
  readonly now?: () => number
}

/** One module instance per namespace; JS retains only callbacks and owner identity. */
export class NetNamespace {
  static async create(
    assertActive: () => void = () => {},
    options: NetNamespaceOptions = {},
  ): Promise<NetNamespace> {
    const compiled = await (compilation ??= loadBufferNetworkModule())
    assertActive()
    const namespace = new NetNamespace(compiled.create(), new NameHints(options.now))
    namespace.reserveDns()
    return namespace
  }

  /**
   * `nameHints`: each egress record's address → name hints. The DNS forwarder writes them; TCP
   * connects and external datagrams read them.
   */
  private constructor(
    private readonly module: NetworkModule,
    readonly nameHints: NameHints,
  ) {}
  private failure: NetworkOwnerFailure | undefined
  /** The terminal module failure, if any. The namespace is never revived or recreated. */
  failed(): NetworkOwnerFailure | undefined {
    return this.failure
  }
  private readonly guard: Guard = (operation, failed) => {
    if (this.failure) return failed
    try {
      return operation()
    } catch (error) {
      if (!(error instanceof NetworkOwnerFailure)) throw error
      this.retire(error)
      return failed
    }
  }
  /** Runs once. Resets every live socket and forgets every listener; calls no module code. */
  private retire(failure: NetworkOwnerFailure): void {
    if (this.failure) return
    this.failure = failure
    this.clearListeners()
    this.serviceListeners.clear()
    this.dns?.dispose()
    this.bindings.clear()
    this.abstract.clear()
    const sinks = Array.from(this.sockets, (socket) => socket.fail())
    for (const port of this.datagrams.values()) port.fail()
    this.datagrams.clear()
    for (const sink of sinks) if (sink) this.reset(sink)
    for (const watcher of Array.from(this.retireWatchers)) this.reset(watcher)
    this.retireWatchers.clear()
  }
  /**
   * Tell `watcher` once when the namespace retires, bound or not, so state that does not live in
   * the module (a parked receive, readiness) turns terminal. Returns the unsubscribe.
   */
  watchRetire(watcher: { reset(): void }): () => void {
    if (this.failure) return () => {}
    this.retireWatchers.add(watcher)
    return () => this.retireWatchers.delete(watcher)
  }
  private retireWatchers = new Set<{ reset(): void }>()
  private readonly reset = (sink: { reset?(): void }): void => {
    try {
      sink.reset?.()
    } catch (error) {
      this.failure?.callbackErrors.push(error)
    }
  }
  private listeners = new Map<number, ListenerBinding>()
  /** Kernel services' TCP listeners: reachable, never in snapshots or previews. */
  private serviceListeners = new Map<number, ListenerBinding>()
  private dns: DnsService | undefined
  /**
   * Take UDP and TCP port 53 before any guest or helper can bind, so every bind of it on any
   * loopback alias, family or wildcard gets `EADDRINUSE`.
   */
  private reserveDns(): void {
    const receiver: DatagramReceiver = {
      sourceFor: (family, port) => {
        const seen = acceptedAddress(DNS_HOST, loopbackAddress({ address: "", family }))
        return seen && { ...seen, port }
      },
      readable: () => {},
      serve: (source, bytes, binding, egress) => this.dns?.datagram(source, bytes, binding, egress),
    }
    const owner = {}
    const udp = this.bindDatagram(DNS_HOST, DNS_PORT, receiver)
    const tcp = this.guard(
      () => status(this.module.call("net_listen", kind(DNS_HOST), DNS_PORT)),
      ERROR,
    )
    if (typeof udp === "number" || tcp !== DNS_PORT)
      throw new Error("The network namespace could not reserve the DNS port")
    this.serviceListeners.set(DNS_PORT, {
      owner,
      handle: DNS_PORT,
      local: Object.freeze({ ...DNS_HOST, port: DNS_PORT }),
      generation: 0,
      accept: (_peer, _local, socket, egress) => {
        if (this.dns) this.dns.accept(socket, egress)
        else socket.close()
      },
    })
  }
  /** Install the forwarder that serves the reserved DNS port. Once per namespace. */
  installDns(service: DnsService): void {
    if (this.dns) throw new Error("The DNS forwarder is already installed")
    this.dns = service
  }
  private nextListenerGeneration = 0
  private listenerRevision = 0
  private listenerObservationStopped = false
  private listenerEvents: EventTarget | undefined
  private listenerUpdateQueued = false
  private sockets = new Set<LoopbackSocket>()
  /** Bound UDP records by module id. The module owns the port table. */
  private datagrams = new Map<number, DatagramPort>()
  private bindings = new Map<string, PathListener>()
  /** Abstract names, keyed by the exact string with its leading NUL. */
  private abstract = new Map<string, PathListener>()
  /** Listener slots promised to binds still waiting on the filesystem. */
  private reservedListeners = 0
  private pathPairs = 0
  /** Take a listener slot before any FS work, so a refused bind creates nothing. */
  reservePathListener(): boolean {
    if (this.failure || this.listenerSlots() >= PATH_LISTENERS) return false
    this.reservedListeners++
    return true
  }
  private listenerSlots(): number {
    return this.bindings.size + this.abstract.size + this.reservedListeners
  }
  releasePathListener(): void {
    this.reservedListeners--
  }
  /** Consumes one reservation. The FS created the node exclusively, so a live key is a bug. */
  listenPath(key: SocketKey, listener: PathListener): number {
    this.reservedListeners--
    if (this.failure) return ENOBUFS
    const name = bindingKey(key)
    if (this.bindings.has(name)) return EADDRINUSE
    this.bindings.set(name, listener)
    return 0
  }
  unlistenPath(owner: object, handle: number): void {
    for (const [name, listener] of this.bindings)
      if (listener.owner === owner && listener.handle === handle) this.bindings.delete(name)
  }
  /** Synchronous: no filesystem work, so no reservation. */
  listenAbstract(name: string, listener: PathListener): number {
    if (this.failure) return ENOBUFS
    if (this.abstract.has(name)) return EADDRINUSE
    if (this.listenerSlots() >= PATH_LISTENERS) return ENOBUFS
    this.abstract.set(name, listener)
    return 0
  }
  /** The name is free again at once: abstract names leave nothing stale. */
  unlistenAbstract(owner: object, handle: number): void {
    for (const [name, listener] of this.abstract)
      if (listener.owner === owner && listener.handle === handle) this.abstract.delete(name)
  }
  connectPath(key: SocketKey, sink: SocketSink): LoopbackSocket | number {
    return this.connectListener(this.bindings.get(bindingKey(key)), sink)
  }
  connectAbstract(name: string, sink: SocketSink): LoopbackSocket | number {
    return this.connectListener(this.abstract.get(name), sink)
  }
  getPathListener(key: SocketKey): PathListener | undefined {
    return this.bindings.get(bindingKey(key))
  }
  getAbstractListener(name: string): PathListener | undefined {
    return this.abstract.get(name)
  }
  /** Allocate a connected loopback socket pair (used by POSIX `socketpair(AF_UNIX, SOCK_STREAM)`). */
  createPair(
    sinkA: SocketSink,
    sinkB: SocketSink,
  ): readonly [LoopbackSocket, LoopbackSocket] | number {
    if (this.failure) return ENOBUFS
    if (this.pathPairs >= PATH_PAIRS) return ENOBUFS
    const ids = this.guard(() => this.open(() => this.module.call("net_pair")), ENOBUFS)
    if (typeof ids === "number") return ENOBUFS
    this.pathPairs++
    let open = 2
    const closed = () => {
      if (--open === 0) this.pathPairs--
    }
    const [a, b] = this.pair(ids, closed)
    a.receive(sinkA)
    b.receive(sinkB)
    return [a, b]
  }
  /** Atomic: refusals and exhaustion allocate nothing. */
  private connectListener(
    listener: PathListener | undefined,
    sink: SocketSink,
  ): LoopbackSocket | number {
    if (!listener || listener.accepting === false) return ECONNREFUSED
    const limit = listener.backlogLimit ?? PATH_BACKLOG
    if (listener.pending() >= limit) return BACKLOG_FULL
    if (this.pathPairs >= PATH_PAIRS) return ENOBUFS
    // A failed namespace refuses like one with no listener; a full one has no buffers.
    const ids = this.guard(() => this.open(() => this.module.call("net_pair")), ECONNREFUSED)
    if (typeof ids === "number") return ids === ECONNREFUSED ? ECONNREFUSED : ENOBUFS
    this.pathPairs++
    let open = 2
    const closed = () => {
      if (--open === 0) this.pathPairs--
    }
    const [client, server] = this.pair(ids, closed)
    client.receive(sink)
    listener.accept(server)
    return client
  }
  /** One guarded step: create a pair and learn its peer, or the refusal status. */
  private open(create: () => number): [number, number] | number {
    const id = status(create())
    if (id < 0) return id
    return [id, this.module.call("net_peer", id)]
  }
  private pair([id, peer]: [number, number], closed: () => void): [LoopbackSocket, LoopbackSocket] {
    const client = new LoopbackSocket(
      this.module,
      id,
      () => {
        this.sockets.delete(client)
        closed()
      },
      this.guard,
      this.reset,
    )
    const server = new LoopbackSocket(
      this.module,
      peer,
      () => {
        this.sockets.delete(server)
        closed()
      },
      this.guard,
      this.reset,
    )
    client.pair(server)
    server.pair(client)
    this.sockets.add(client)
    this.sockets.add(server)
    return [client, server]
  }
  listen(port: number, listener: TcpListener): number {
    if (!Number.isInteger(port) || port < 0 || port > 65535) return TCP_INVALID
    const bound = this.guard(
      () => status(this.module.call("net_listen", kind(listener.local), port)),
      ERROR,
    )
    if (bound < 0) return bound
    const local = Object.freeze({ ...listener.local, port: bound })
    this.listeners.set(bound, { ...listener, local })
    return bound
  }
  updateListener(
    local: PeerAddr,
    patch: { readonly backlogLimit?: number; readonly v6only?: boolean },
  ): boolean {
    const listener = this.listeners.get(local.port)
    if (listener?.local !== local) return false
    if (patch.backlogLimit !== undefined) listener.backlogLimit = patch.backlogLimit
    if (patch.v6only !== undefined) listener.v6only = patch.v6only
    return true
  }
  commitListener(local: PeerAddr): boolean {
    const listener = this.listeners.get(local.port)
    if (listener?.local !== local) return false
    if (listener.generation !== undefined) return true
    listener.generation = ++this.nextListenerGeneration
    this.listenersChanged()
    return true
  }
  activeListener(port: number) {
    if (this.listenerObservationStopped) return
    const listener = this.listeners.get(port)
    return listener?.generation === undefined ? undefined : listener
  }
  *activeListeners() {
    if (this.listenerObservationStopped) return
    for (const { owner, local, generation } of this.listeners.values())
      if (generation !== undefined) yield { owner, local, generation }
  }
  get revision(): number {
    return this.listenerRevision
  }
  subscribeListeners(callback: () => void): () => void {
    const events = (this.listenerEvents ??= new EventTarget())
    const listener = () => callback()
    events.addEventListener("change", listener)
    return () => events.removeEventListener("change", listener)
  }
  private listenersChanged(): void {
    if (!this.listenerObservationStopped) this.publishListenerChange()
  }
  stopListenerObservation(): void {
    if (this.listenerObservationStopped) return
    const published = !this.activeListeners().next().done
    this.listenerObservationStopped = true
    if (published) this.publishListenerChange()
  }
  private publishListenerChange(): void {
    this.listenerRevision++
    const events = this.listenerEvents
    if (!events || this.listenerUpdateQueued) return
    this.listenerUpdateQueued = true
    queueMicrotask(() => {
      this.listenerUpdateQueued = false
      events.dispatchEvent(new Event("change"))
    })
  }
  private removeListener(port: number, listener: ListenerBinding): void {
    this.guard(() => this.module.call("net_unlisten", port), 0)
    if (this.listeners.delete(port) && listener.generation !== undefined) this.listenersChanged()
  }
  private clearListeners(): void {
    const hasActive = !this.activeListeners().next().done
    this.listeners.clear()
    if (hasActive) this.listenersChanged()
  }
  unlisten(owner: object, handle: number): void {
    for (const [port, listener] of this.listeners) {
      if (listener.owner !== owner || listener.handle !== handle) continue
      this.removeListener(port, listener)
    }
  }
  release(owner: object): void {
    for (const [port, listener] of this.listeners) {
      if (listener.owner !== owner) continue
      this.removeListener(port, listener)
    }
    for (const [name, listener] of this.bindings)
      if (listener.owner === owner) this.bindings.delete(name)
    for (const [name, listener] of this.abstract)
      if (listener.owner === owner) this.abstract.delete(name)
  }
  has(port: number): boolean {
    return this.listeners.get(port)?.generation !== undefined
  }
  address(port: number): PeerAddr | undefined {
    return this.listeners.get(port)?.local
  }
  private openBoundLoopbackPair(
    listener: ListenerBinding,
    targetKind: number,
    port: number,
    sourceLocal: PeerAddr,
  ):
    | {
        readonly ids: [number, number]
        readonly local: PeerAddr
        readonly remote: PeerAddr
        readonly accepted: PeerAddr
        readonly peer: PeerAddr
      }
    | number {
    if (this.listeners.get(sourceLocal.port)?.local !== sourceLocal) return TCP_INVALID
    if (targetKind !== 4 && targetKind !== 6) return TCP_REFUSED
    const targetAddr =
      targetKind === 4
        ? ({ address: "127.0.0.1", family: IpFamily.V4 } as const)
        : ({ address: "::1", family: IpFamily.V6 } as const)
    const acceptedIp = acceptedAddress(listener.local, targetAddr)
    if (!acceptedIp) return TCP_REFUSED
    const ids = this.guard(() => this.open(() => this.module.call("net_pair")), TCP_REFUSED)
    if (typeof ids === "number") return ids
    return {
      ids,
      local: { ...targetAddr, port: sourceLocal.port },
      remote: { ...acceptedIp, port: sourceLocal.port },
      accepted: { ...acceptedIp, port },
      peer: { ...targetAddr, port },
    }
  }

  /** `egress` is the connecting process's record, handed to the listener with the connection. */
  connect(
    port: number,
    sink: SocketSink,
    host?: string,
    sourceLocal?: PeerAddr,
    egress?: NetworkEgress,
  ): { socket: LoopbackSocket; port: number; local: PeerAddr; peer: PeerAddr } | number {
    const listener = this.listeners.get(port) ?? this.serviceListeners.get(port)
    if (!listener || listener.generation === undefined) return TCP_REFUSED
    const targetKind = target(host, listener.local)
    if (listener.v6only && listener.local.address === "::" && targetKind === 4) {
      return TCP_REFUSED
    }
    if (
      listener.pending &&
      listener.backlogLimit !== undefined &&
      listener.pending() >= listener.backlogLimit
    ) {
      return BACKLOG_FULL
    }
    const opened = sourceLocal
      ? this.openBoundLoopbackPair(listener, targetKind, port, sourceLocal)
      : this.guard(() => {
          const ids = this.open(() => this.module.call("net_connect", targetKind, port))
          if (typeof ids === "number") return ids
          const [id, peer] = ids
          const accepted = address(this.module.address(peer))
          return {
            ids,
            local: address(this.module.address(id)),
            remote: address(this.module.address(peer, true)),
            accepted,
            peer: accepted,
          }
        }, TCP_REFUSED)
    if (typeof opened === "number") return opened
    const [client, server] = this.pair(opened.ids, () => {})
    client.receive(sink)
    listener.accept(opened.remote, opened.accepted, server, egress)
    return { socket: client, port: opened.local.port, local: opened.local, peer: opened.peer }
  }
  /**
   * Bind a UDP port, strict across loopback aliases, wildcards and families; port 0 picks an
   * ephemeral port. Returns the port or a WASI errno.
   */
  bindDatagram(
    local: Omit<PeerAddr, "port">,
    port: number,
    receiver: DatagramReceiver,
  ): DatagramPort | number {
    if (this.failure) return ENETDOWN
    if (!Number.isInteger(port) || port < 0 || port > 65535) return EINVAL
    const id = this.guard(() => this.module.call("net_udp_bind", kind(local), port), ERROR)
    if (this.failure) return ENETDOWN
    if (id === NetModuleError.QuotaExceeded) return ENOBUFS
    // AddrNotAvailable is ephemeral exhaustion, which Linux reports as EADDRINUSE too.
    if (id === NetModuleError.AddrInUse || id === NetModuleError.AddrNotAvailable) return EADDRINUSE
    if (id < 0) return EINVAL
    const bound = this.guard(
      () => address(this.module.addressOf("net_udp_local", id).bytes),
      undefined,
    )
    if (!bound) return ENETDOWN
    const datagram = new DatagramPort(
      this.module,
      id,
      Object.freeze({ ...local, port: bound.port }),
      receiver,
      this.guard,
      () => this.datagrams.delete(id),
    )
    this.datagrams.set(id, datagram)
    return datagram
  }
  /** The UDP binding that loopback traffic to `port` reaches, if any. */
  datagramTo(port: number): DatagramPort | undefined {
    const id = this.guard(() => this.module.call("net_udp_receiver", port), ERROR)
    if (id < 0) return undefined
    return this.datagrams.get(id)
  }
  dispose(): void {
    try {
      this.dns?.dispose()
      for (const socket of this.sockets) socket.close()
      for (const port of Array.from(this.datagrams.values())) port.close()
    } finally {
      this.sockets.clear()
      this.datagrams.clear()
      this.clearListeners()
      this.serviceListeners.clear()
      this.listenerEvents = undefined
      this.bindings.clear()
      this.abstract.clear()
      this.module.dispose()
    }
  }
}

/** Reply cells are private to one synchronous host call, never guest memory. */
export function tcpReply(reply: SharedArrayBuffer, status: number, value = 0): void {
  const cells = new Int32Array(reply)
  Atomics.store(cells, TcpReplyCell.Status, status)
  Atomics.store(cells, TcpReplyCell.Value, value)
  Atomics.store(cells, TcpReplyCell.Done, TcpReplyDone.Ready)
  Atomics.notify(cells, TcpReplyCell.Done)
}

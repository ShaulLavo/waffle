// The I/O side of the networking bridge. One NetHelper per guest worker. It lives on a thread
// that has an event loop, receives the
// worker's NetRequests, performs real `fetch`es, runs virtual preview connections, and writes every
// result into the worker's ring.

import {
  type ParsedResponseSink,
  type ResponseHead,
  type ResponseSink,
  ResponseParser,
  type PreviewRequest,
  serializeRequest,
} from "./http1.js"
import {
  CONN_BASE,
  AGAIN,
  BADF,
  FETCH,
  FETCH_WINDOW,
  type FetchHead,
  Kind,
  NetRequestType,
  MAX_RECORD,
  type NetError,
  type NetRequest,
  type NewConn,
  type PeerAddr,
  ERROR,
  UNSUPPORTED,
  OK,
  TCP_PENDING,
  type SocketAddr,
  READ_COUNT_BYTES,
  advanceReadCount,
  type TcpRequest,
  UNIX_FAMILY,
} from "./protocol.js"
import { HttpMethod } from "./net-constants.js"
import {
  abstractNameError,
  errnoOf,
  isAbstractName,
  socketPathError,
  type HelperPaths,
  type SocketLease,
  type SocketScope,
} from "./unix-paths.js"
import { EBADF, ECANCELED, ECONNREFUSED, EINVAL, ENOBUFS, ENOTCAPABLE } from "./unix-status.js"
import { RingWriter } from "./ring.js"
import { TCP_INVALID, TCP_REFUSED } from "./tcp-status.js"
import type { NetConnect } from "./outbound.js"
import { OutboundSocket, ringOutboundSink } from "./outbound-socket.js"
import {
  acceptedAddress,
  loopbackAddress,
  tcpAddress,
  LookupErrorCode,
  RuntimeNetworkLookupError,
  type NetLookupOptions,
  type RuntimeNetworkLookupResult,
} from "./address.js"
import {
  type NetNamespace,
  type LoopbackSocket,
  type SocketKey,
  BACKLOG_FULL,
  BacklogWaitQueue,
  tcpReply,
} from "./namespace.js"
export { NetNamespace } from "./namespace.js"

const encoder = new TextEncoder()
const json = (value: unknown) => encoder.encode(JSON.stringify(value))
/** What a guest reads from a loopback socket whose network module failed. */
const SOCKET_RESET: NetError = {
  name: "Error",
  message: "socket ECONNRESET",
  code: "ECONNRESET",
  syscall: "read",
}

type FetchRequest = NetRequest & { type: typeof FETCH }
type UnixRequest = TcpRequest & {
  type:
    | typeof NetRequestType.UNIX_LISTEN
    | typeof NetRequestType.UNIX_CONNECT
    | typeof NetRequestType.UNIX_CLOSE
}
type UnixConnect = UnixRequest & { type: typeof NetRequestType.UNIX_CONNECT }
type UnixOpen = UnixRequest & {
  type: typeof NetRequestType.UNIX_LISTEN | typeof NetRequestType.UNIX_CONNECT
}
interface PathBinding {
  scope: SocketScope
  lease: SocketLease
  unlink: boolean
}
interface FetchResponse {
  head: FetchHead
  body: ReadableStream<Uint8Array<ArrayBuffer>> | null
  encodings: string[]
}
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

interface FetchJob {
  controller: AbortController
  /** Body bytes sent minus bytes the guest has read. */
  inFlight: number
  /** Resolves a pump waiting for the guest to catch up. */
  wake: (() => void) | null
}

/** Raw duplex stream for upgraded preview connections, including WebSockets. */
export interface PreviewConnection {
  write(bytes: Uint8Array): void
  close(): void
}

/** A connection whose `cancel` ends it without sending what was written but not sent yet. */
interface CancellableConnection {
  write(bytes: Uint8Array): void
  close(options: { drain: boolean }): void
  cancel(): void
}

const PreviewState = {
  Open: "open",
  Draining: "draining",
  Closed: "closed",
} as const
type PreviewState = (typeof PreviewState)[keyof typeof PreviewState]

export interface ConnectionSink {
  /** Completion releases receive credit; an omitted receipt means synchronous consumption. */
  data(bytes: Uint8Array): void | Promise<void>
  end(): void
  error(message: string): void
}

/** A connection sink the helper delivers guest bytes to; it owns any receipt `data` returns. */
interface DeliverySink {
  data(bytes: Uint8Array): void
  end(): void
  error(message: string): void
}

/** External network policy. Honor manual redirects and return already-decoded Fetch bodies. */
export type NetFetch = (url: string, options: RequestInit) => Promise<Response>
export type {
  NetConnect,
  NetConnectErrorCode,
  NetOutboundStream,
  NetOutboundTarget,
} from "./outbound.js"

/**
 * The helper invokes the runtime's name lookup on its responsive I/O thread. `signal` aborts when
 * the guest closes the handle or the helper is disposed.
 */
export type NetLookup = (
  hostname: string,
  options: NetLookupOptions,
  signal: AbortSignal,
) => RuntimeNetworkLookupResult[] | PromiseLike<RuntimeNetworkLookupResult[]>

/** A helper built without the runtime's lookup has no name service. */
const noNameService: NetLookup = (hostname) => {
  throw new RuntimeNetworkLookupError(
    LookupErrorCode.Fail,
    hostname,
    `This network helper has no name service: ${hostname}`,
  )
}

export interface NetHelperHooks {
  /** A guest server started listening on `port`. */
  listening?(port: number, host: string): void
  /** That server stopped (closed, or its worker ended). */
  stopped?(port: number): void
}

/** Streams a preview response back to whoever asked (the service worker, a test). */
export type PreviewSink = ResponseSink

/** What the caller of a preview request may add to it. */
export interface PreviewRequestOptions {
  /** Ends this one request: aborting it closes the guest's connection and silences the sink. */
  readonly signal?: AbortSignal
}

export class NetHelper {
  private ring: RingWriter
  private fetches = new Map<number, FetchJob>()
  private lookups = new Map<number, AbortController>()
  private listeners = new Map<number, PeerAddr>()
  private sharedListeners = new Set<number>()
  private connections = new Map<number, DeliverySink>()
  private nextConn = CONN_BASE
  private disposed = false
  private sockets = new Map<number, LoopbackSocket>()
  /** A loopback stream resets its peer on close if delivery ran ahead of the guest's reads. */
  private reads = new Map<number, ReadAccount>()
  private outbound = new Map<number, OutboundSocket>()
  private pending = new Map<number, Set<number>>()
  private pathListeners = new Map<number, PathBinding>()
  /** Abstract listener handle -> name. The namespace holds the binding; nothing to unlink. */
  private abstractListeners = new Map<number, string>()
  /** Shared backlog waiter queues for Unix pathname and abstract listeners. */
  private pathBacklog = new Map<number, BacklogWaitQueue>()
  /** Path requests in flight, by guest handle. Close or disposal drops the token. */
  private pathOperations = new Map<number, object>()
  private fileWrites: Promise<void> = Promise.resolve()

  constructor(
    sab: SharedArrayBuffer,
    private fetchRequest: NetFetch,
    private hooks: NetHelperHooks = {},
    private namespace: NetNamespace,
    private assertOwnerLive: () => void = () => {},
    private lookupRequest: NetLookup = noNameService,
    private paths?: HelperPaths,
    private connectRequest?: NetConnect,
  ) {
    if (connectRequest !== undefined && typeof connectRequest !== "function")
      throw new TypeError("Network connect policy must be a function")
    this.ring = new RingWriter(sab)
  }

  handle(request: NetRequest): void {
    const req = snapshotRequest(request)
    if ("reply" in req) return this.tcp(req)
    if (!this.live()) return
    switch (req.type) {
      case NetRequestType.LOOKUP:
        void this.lookup(req)
        return
      case FETCH:
        void this.fetch(req)
        return
      case NetRequestType.ACK:
        this.ack(req.id, req.bytes)
        return
      case NetRequestType.CLOSE:
        this.close(req.id)
        return
      case NetRequestType.LISTEN:
        if (!this.claimed(req.id)) this.listen(req.id, req.port, req.host)
        return
      case NetRequestType.TCP_ACCEPT:
        // Only standalone hosts accept without registering a read count.
        if (!this.pathBacklog.has(req.listener)) this.pending.get(req.listener)?.delete(req.id)
        return
      case NetRequestType.TCP_READ:
        this.sockets.get(req.id)?.consumed(req.bytes)
        this.outbound.get(req.id)?.consumed(req.bytes)
        return
      case NetRequestType.SHUTDOWN:
        if (this.sockets.has(req.id)) this.sockets.get(req.id)!.shutdown()
        else if (this.outbound.has(req.id)) this.outbound.get(req.id)!.shutdown()
        else this.close(req.id)
        return
      case NetRequestType.WRITE:
        this.connections.get(req.id)?.data(req.data)
        return
    }
  }

  /** The worker ended: abort fetches, fail open preview requests, forget listeners. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.ring.dispose()
    this.namespace.release(this)
    // A worker that exits with a connection open closes it as its last close would.
    const sockets = Array.from(this.sockets, ([id, socket]) => this.retireSocket(id, socket))
    const outbound = Array.from(this.outbound.values())
    const fetches = Array.from(this.fetches.values())
    const connections = Array.from(this.connections.values())
    const ports = Array.from(this.listeners.values(), ({ port }) => port)
    const bindings = Array.from(this.pathListeners.values())
    const backlogs = Array.from(this.pathBacklog.values())
    this.pathListeners.clear()
    this.abstractListeners.clear()
    this.pathBacklog.clear()
    this.pathOperations.clear()
    this.outbound.clear()
    this.pending.clear()
    this.fetches.clear()
    const lookups = Array.from(this.lookups.values())
    this.lookups.clear()
    for (const job of lookups) job.abort()
    this.connections.clear()
    this.listeners.clear()
    this.sharedListeners.clear()
    const failures: unknown[] = []
    const attempt = (operation: () => void) => {
      try {
        operation()
      } catch (error) {
        failures.push(error)
      }
    }
    for (const { socket, reset } of sockets) attempt(() => socket.close(reset))
    for (const socket of outbound) attempt(() => socket.reset())
    for (const job of fetches) {
      attempt(() => job.controller.abort())
      job.wake?.()
    }
    for (const conn of connections) attempt(() => conn.error("the server stopped"))
    for (const port of ports) attempt(() => this.hooks.stopped?.(port))
    for (const queue of backlogs) attempt(() => queue.close())
    // The runtime owner retains and joins these; helper disposal itself stays synchronous.
    for (const { scope, lease, unlink } of bindings)
      attempt(() => void this.paths?.cleanup.unbind(scope, lease, unlink))
    attempt(() => this.paths?.retire())
    if (failures.length) throw new AggregateError(failures, "Network helper disposal failed")
  }

  /** The listener handle for `port`, if this worker is serving it. */
  listenerFor(port: number): number | undefined {
    for (const [id, local] of this.listeners) if (local.port === port) return id
    return undefined
  }

  /**
   * Delivers `req` to the guest server on `port` as a new connection and streams the parsed response
   * into `sink`. Returns false when nothing listens there.
   *
   * Aborting `options.signal` cancels that connection: request bytes not yet sent are dropped,
   * the guest server sees its client go away, and `sink` hears nothing more. A signal that is
   * already aborted once the caller's request has been read sends nothing; the result then says
   * only whether a server in this runtime listens on `port`.
   */
  request(
    port: number,
    req: PreviewRequest,
    sink: PreviewSink,
    options: PreviewRequestOptions = {},
    expected?: PeerAddr,
  ): boolean {
    const signal = options.signal
    if (!signal) return this.requestConnection(port, req, sink, undefined, expected) !== null
    // Caller data is read once, before the abort is checked: a getter that aborts counts.
    const captured = snapshotPreviewRequest(req)
    const target = snapshotSink(sink)
    if (signal.aborted) {
      const local = expected
        ? this.namespace.activeListener(port)?.local
        : this.namespace.address(port)
      return Boolean(local) && (!expected || local === expected) && this.live()
    }
    let connection: CancellableConnection | null = null
    let abandoned = false
    const abort = () => {
      abandoned = true
      connection?.cancel()
    }
    const settled = () => signal.removeEventListener("abort", abort)
    // Armed before dispatch, so an abort during it is not missed.
    signal.addEventListener("abort", abort, { once: true })
    try {
      const guarded: PreviewSink = {
        head: (head) => {
          if (!abandoned) target.head(head)
        },
        data: (chunk) => (abandoned ? undefined : target.data(chunk)),
        end: () => {
          settled()
          if (!abandoned) target.end()
        },
        error: (message) => {
          settled()
          if (!abandoned) target.error(message)
        },
      }
      connection = this.requestConnection(port, captured, guarded, undefined, expected)
    } catch (error) {
      settled()
      throw error
    }
    if (!connection) {
      settled()
      return false
    }
    // Aborted while the connection was being opened: it is cancelled now that it exists.
    if (abandoned) connection.cancel()
    return true
  }

  private requestConnection(
    port: number,
    req: PreviewRequest,
    sink: PreviewSink,
    host?: string,
    expected?: PeerAddr,
  ): CancellableConnection | null {
    const captured = snapshotPreviewRequest(req)
    const request = serializeRequest(captured, `localhost:${port}`)
    const isHead = captured.method === HttpMethod.Head
    const sinkHead = sink.head.bind(sink),
      data = sink.data.bind(sink)
    const end = sink.end.bind(sink),
      error = sink.error.bind(sink)
    let delivered: Promise<void> | undefined
    let connection: CancellableConnection | null = null
    let finished = false
    const finish: ParsedResponseSink = {
      head: (head: ResponseHead) => sinkHead(head),
      data: (chunk) => {
        const receipt = data(chunk)
        if (receipt) delivered = Promise.all([delivered, receipt]).then(() => {})
      },
      end: () => {
        if (finished) return
        finished = true
        // An early final response can leave the upload blocked on a server that stopped reading.
        connection?.close({ drain: false })
        end()
      },
      error: (message) => {
        if (finished) return
        finished = true
        connection?.cancel()
        error(message)
      },
    }
    const parser = new ResponseParser(finish, isHead)
    connection = this.openConnection(
      port,
      {
        data: (bytes) => {
          parser.push(bytes)
          return delivered
        },
        end: () => parser.end(),
        error: (message) => finish.error(message),
      },
      host,
      expected,
    )
    if (!connection) return null
    connection.write(request)
    return connection
  }

  /** Wake a running guest after a shared-filesystem write has completed. No bytes are reapplied:
   * an older notification must not overwrite a newer save already visible to the guest.
   */
  notifyFileChanged(path: string): Promise<void> {
    if (!path.startsWith("/") || path.includes("\0"))
      return Promise.reject(new TypeError("Expected an absolute guest path"))
    this.fileWrites = this.fileWrites.then(async () => {
      if (this.disposed) throw new Error("The server stopped")
      await this.ring.write(0, Kind.FileChanged, json({ path }))
      if (this.disposed) throw new Error("The server stopped")
    })
    return this.fileWrites
  }

  /** Replace a running worker's file, even while wasm blocks its event loop. For callers that
   * have not already written to its shared filesystem; editor saves use notifyFileChanged instead.
   */
  changeFile(path: string, contents: string | Uint8Array): Promise<void> {
    if (!path.startsWith("/") || path.includes("\0"))
      return Promise.reject(new TypeError("Expected an absolute guest path"))
    const bytes = typeof contents === "string" ? encoder.encode(contents) : new Uint8Array(contents)
    this.fileWrites = this.fileWrites.then(() => this.sendFile(path, bytes))
    return this.fileWrites
  }

  private async sendFile(path: string, bytes: Uint8Array): Promise<void> {
    if (this.disposed) throw new Error("The server stopped")
    await this.ring.write(0, Kind.FileStart, json({ path, length: bytes.length }))
    for (let at = 0; at < bytes.length; at += MAX_RECORD) {
      if (this.disposed) throw new Error("The server stopped")
      await this.ring.write(0, Kind.FileData, bytes.subarray(at, at + MAX_RECORD))
    }
    if (this.disposed) throw new Error("The server stopped")
    await this.ring.write(0, Kind.FileEnd)
  }

  /** Connects a host-side byte stream to the guest without HTTP response framing. */
  connect(
    port: number,
    sink: ConnectionSink,
    host?: string,
    expected?: PeerAddr,
  ): PreviewConnection | null {
    const connection = this.openConnection(port, sink, host, expected)
    if (!connection) return null
    return {
      write: (bytes) => connection.write(bytes),
      close: () => connection.close({ drain: true }),
    }
  }

  /** `connect`, plus a `cancel` that drops the bytes not yet sent before the end. */
  private openConnection(
    port: number,
    sink: ConnectionSink,
    host?: string,
    expected?: PeerAddr,
  ): CancellableConnection | null {
    const captured: ConnectionSink = {
      data: sink.data.bind(sink),
      end: sink.end.bind(sink),
      error: sink.error.bind(sink),
    }
    if (expected && this.namespace.activeListener(port)?.local !== expected) return null
    const listener = this.listenerFor(port)
    if (!this.live()) return null
    if (listener === undefined || this.sharedListeners.has(listener))
      return this.connectNamespace(port, captured, host)
    sink = captured
    const bind = this.namespace.address(port)
    if (!bind) return null
    const target = host === undefined ? loopbackAddress(bind) : tcpAddress(host)
    if (!target) return null
    const address = acceptedAddress(bind, target)
    if (!address) return null
    const local = { ...address, port }
    const conn = this.nextConn++
    const owner = sink
    this.connections.set(conn, {
      data: (bytes) => {
        const receipt = owner.data(bytes)
        // The ring consumes guest bytes as they arrive. A failed receipt ends the connection, as a
        // namespace socket's does.
        if (receipt) void receipt.then(undefined, (error: unknown) => fail(error))
      },
      end: () => owner.end(),
      error: (message) => owner.error(message),
    })
    this.pending.get(listener)?.add(conn)
    const announce: NewConn = {
      conn,
      peer: { ...local, port: 40000 + (conn % 20000) },
      local,
    }
    let sending = this.ring.write(listener, Kind.Conn, json(announce))
    let cancelled = false
    const unsent = () => !cancelled
    const close = () => {
      if (!this.connections.delete(conn)) return
      sending = sending.then(() => this.ring.write(conn, Kind.End))
    }
    const cancel = () => {
      cancelled = true
      close()
    }
    const fail = (error: unknown) => {
      if (!this.connections.has(conn)) return
      cancel()
      owner.error(String(error))
    }
    return {
      write: (bytes) => {
        if (!this.connections.has(conn)) return
        const owned = new Uint8Array(bytes)
        sending = sending.then(() => this.writeChunks(conn, owned, unsent))
      },
      // A close sends what was written first; a cancel goes straight to the end.
      close,
      cancel,
    }
  }

  private connectNamespace(
    port: number,
    sink: ConnectionSink,
    host?: string,
  ): CancellableConnection | null {
    let socket: LoopbackSocket | undefined
    const id = this.nextConn++
    let sending: Promise<void> | undefined
    let state: PreviewState = PreviewState.Open
    const close = (reset: boolean) => {
      if (state === PreviewState.Closed) return
      state = PreviewState.Closed
      sending = undefined
      this.connections.delete(id)
      const current = socket
      socket = undefined
      current?.close(reset)
    }
    const fail = (message: string) => {
      if (state === PreviewState.Closed) return
      close(true)
      sink.error(message)
    }
    const end = () => {
      if (state === PreviewState.Open) sink.end()
    }
    const connected = this.namespace.connect(
      port,
      {
        data: (bytes) => {
          const receipt = state === PreviewState.Open ? sink.data(bytes) : undefined
          if (!receipt) socket?.consumed(bytes.length)
          else
            void receipt.then(
              () => socket?.consumed(bytes.length),
              (error: unknown) => fail(String(error)),
            )
        },
        end,
        reset: () => fail("the network stopped"),
        // A server that resets sends no end: the request fails in its place.
        peerClosed: (reset) => {
          if (reset) fail("the server reset the connection")
        },
      },
      host,
    )
    if (typeof connected === "number") return null
    if (state !== PreviewState.Open || this.disposed) {
      connected.socket.close(true)
      return null
    }
    socket = connected.socket
    // The preview client has one owner. Disposal withdraws its sink through fail().
    this.connections.set(id, { data: () => {}, end, error: fail })
    const live = () => state !== PreviewState.Closed && !this.disposed
    const write = (bytes: Uint8Array) => {
      if (state !== PreviewState.Open || this.disposed) return
      const owned = new Uint8Array(bytes)
      const next = (sending ?? Promise.resolve()).then(() => {
        if (socket) return this.sendSocket(socket, owned, live, fail)
      })
      sending = next
      void next.then(
        () => {
          // A later write owns the drain, or cancellation already detached the socket.
          if (sending !== next) return
          sending = undefined
          if (state === PreviewState.Draining) close(false)
        },
        (error: unknown) => fail(String(error)),
      )
    }
    return {
      write,
      close: ({ drain }) => {
        if (state !== PreviewState.Open) return
        if (drain && sending) state = PreviewState.Draining
        else close(false)
      },
      cancel: () => close(true),
    }
  }

  private async sendSocket(
    socket: LoopbackSocket,
    bytes: Uint8Array,
    live: () => boolean,
    fail: (message: string) => void,
  ): Promise<void> {
    let at = 0
    while (live() && at < bytes.length) {
      const count = socket.write(bytes.subarray(at))
      if (count === AGAIN) {
        await socket.writable()
        continue
      }
      if (count < 0) {
        fail("the server stopped")
        return
      }
      at += count
    }
  }

  private live(): boolean {
    this.assertOwnerLive()
    return !this.disposed
  }

  private listen(id: number, port: number, host: string, shared = false): number {
    const listening = this.hooks.listening
    if (!this.live()) return ERROR
    const address = tcpAddress(host)
    if (!address) return UNSUPPORTED
    const bound = this.namespace.listen(port, {
      owner: this,
      handle: id,
      local: { ...address, port },
      accept: (peer, local, socket) => this.acceptSocket(id, peer, local, socket),
    })
    if (bound < 0) return bound
    const local = this.namespace.address(bound)
    if (!local) return ERROR
    this.listeners.set(id, local)
    this.pending.set(id, new Set())
    if (shared) this.sharedListeners.add(id)
    try {
      listening?.call(this.hooks, local.port, host)
      if (this.live() && this.namespace.commitListener(local)) return local.port
    } catch (error) {
      if (this.listeners.get(id) === local) this.close(id)
      throw error
    }
    if (this.listeners.get(id) === local) this.close(id)
    return ERROR
  }

  private socketSink(id: number, account: ReadAccount) {
    let sending = Promise.resolve()
    return {
      data: (bytes: Uint8Array) => {
        account.delivered = advanceReadCount(account.delivered, bytes.byteLength)
        sending = sending.then(() => this.writeChunks(id, bytes))
      },
      end: () => {
        sending = sending.then(() => this.ring.write(id, Kind.End))
      },
      writable: () => {
        void this.ring.write(id, Kind.Writable)
      },
      // After any bytes already handed over, as an outbound stream failure is reported.
      reset: () => {
        sending = sending.then(() => this.ring.write(id, Kind.Error, json(SOCKET_RESET)))
      },
      // A peer that reset its end sent no end: the guest reads the reset in its place.
      peerClosed: (reset: boolean) => {
        if (!reset) return
        sending = sending.then(() => this.ring.write(id, Kind.Error, json(SOCKET_RESET)))
      },
    }
  }

  private acceptSocket(
    listener: number,
    peer: SocketAddr,
    local: SocketAddr,
    socket: LoopbackSocket,
  ): void {
    const conn = this.nextConn++
    this.sockets.set(conn, socket)
    const backlog = this.pending.get(listener)
    // Bytes can arrive before accept registers the guest's cell.
    const account = { family: peer.family, delivered: 0, backlog }
    this.reads.set(conn, account)
    backlog?.add(conn)
    void this.ring.write(listener, Kind.Conn, json({ conn, peer, local } satisfies NewConn))
    socket.receive(this.socketSink(conn, account))
  }

  private tcp(req: TcpRequest): void {
    if (
      req.type === NetRequestType.UNIX_LISTEN ||
      req.type === NetRequestType.UNIX_CONNECT ||
      req.type === NetRequestType.UNIX_CLOSE
    )
      return this.unix(req)
    this.tcpReply(req)
  }

  private tcpReply(req: Exclude<TcpRequest, UnixRequest>): void {
    let result: [number, number] = [ERROR, 0]
    try {
      if (this.live()) result = this.executeTcp(req)
    } finally {
      tcpReply(req.reply, result[0], result[1])
    }
  }

  /** The reply cell always completes: errors become ECANCELED rather than a stuck guest. */
  private unix(req: UnixRequest): void {
    let work: Promise<number>
    try {
      work = this.executeUnix(req)
    } catch {
      work = Promise.resolve(ECANCELED)
    }
    void work.catch(errnoOf).then((errno) => tcpReply(req.reply, errno ? ERROR : OK, errno))
  }

  private executeUnix(req: UnixRequest): Promise<number> {
    if (req.type === NetRequestType.UNIX_CLOSE) return this.closeUnix(req.id)
    if (!this.live()) return Promise.resolve(ECANCELED)
    if (isAbstractName(req.path)) return Promise.resolve(this.executeAbstract(req))
    const invalid = socketPathError(req.path)
    if (invalid) return Promise.resolve(invalid)
    const paths = this.paths
    if (!paths) return Promise.resolve(ENOTCAPABLE)
    if (this.claimed(req.id)) return Promise.resolve(EBADF)
    const release = paths.cleanup.admit()
    if (!release) return Promise.resolve(ENOBUFS)
    const operation = {}
    this.pathOperations.set(req.id, operation)
    return this.withScope(paths, req, operation).finally(() => {
      release()
      if (this.pathOperations.get(req.id) === operation) this.pathOperations.delete(req.id)
    })
  }

  /** Every allocating request checks this: a handle id names at most one listener, socket,
   * connection or pending path operation, so no request can overwrite another's resource. */
  private claimed(id: number): boolean {
    return (
      this.pathOperations.has(id) ||
      this.pathListeners.has(id) ||
      this.abstractListeners.has(id) ||
      this.sockets.has(id) ||
      this.outbound.has(id) ||
      this.listeners.has(id) ||
      this.connections.has(id)
    )
  }

  /** The operation still owns its handle: not closed, not disposed. */
  private current(id: number, operation: object): boolean {
    return this.open() && this.pathOperations.get(id) === operation
  }

  private closeUnix(id: number): Promise<number> {
    if (this.closeAbstract(id)) return Promise.resolve(0)
    const closing = this.closePath(id)
    if (closing) return closing
    return Promise.resolve(this.pathOperations.delete(id) ? 0 : EBADF)
  }

  private async withScope(paths: HelperPaths, req: UnixOpen, operation: object): Promise<number> {
    const scope = await paths.scope()
    if (typeof scope === "number") return scope
    if (!this.current(req.id, operation)) return ECANCELED
    if (req.type === NetRequestType.UNIX_LISTEN)
      return paths.cleanup.use(scope, () => this.listenPath(paths, scope, req, operation))
    return paths.cleanup.use(scope, () => this.connectPath(scope, req, operation))
  }

  private open(): boolean {
    try {
      return this.live()
    } catch {
      return false
    }
  }

  private async listenPath(
    paths: HelperPaths,
    scope: SocketScope,
    req: UnixRequest & { type: typeof NetRequestType.UNIX_LISTEN },
    operation: object,
  ): Promise<number> {
    if (!this.namespace.reservePathListener()) return ENOBUFS
    let lease: SocketLease | number
    try {
      lease = await scope.bind(req.path)
    } catch (error) {
      this.namespace.releasePathListener()
      throw error
    }
    if (typeof lease === "number") {
      this.namespace.releasePathListener()
      return this.current(req.id, operation) ? lease : ECANCELED
    }
    if (!this.current(req.id, operation)) {
      // Late bind after close or disposal: the node was never handed out; roll back by lease.
      this.namespace.releasePathListener()
      void paths.cleanup.unbind(scope, lease, true)
      return ECANCELED
    }
    const id = req.id
    const local: SocketAddr = { family: "Unix", path: lease.path }
    const backlog = new BacklogWaitQueue()
    const bound = this.namespace.listenPath(lease.key, {
      owner: this,
      handle: id,
      pending: () => this.pending.get(id)?.size ?? 0,
      accept: (socket) => this.acceptSocket(id, { family: "Unix", path: null }, local, socket),
      waitForBacklogSpace: (wake) => backlog.wait(wake),
    })
    if (bound) {
      void paths.cleanup.unbind(scope, lease, true)
      return bound
    }
    this.pathListeners.set(id, { scope, lease, unlink: req.unlinkOnClose })
    this.pathBacklog.set(id, backlog)
    this.pending.set(id, new Set())
    return 0
  }

  private async connectPath(
    scope: SocketScope,
    req: UnixConnect,
    operation: object,
  ): Promise<number> {
    const key = await scope.target(req.path)
    if (!this.current(req.id, operation)) return ECANCELED
    if (typeof key === "number") return key
    return this.connectUnix(req, key)
  }

  /** Stop routing at once; the unlink settles through the runtime-retained cleanup. */
  private closePath(id: number): Promise<number> | undefined {
    const binding = this.pathListeners.get(id)
    if (!binding || !this.paths) return undefined
    this.pathListeners.delete(id)
    this.namespace.unlistenPath(this, id)
    this.pathBacklog.get(id)?.close()
    this.pathBacklog.delete(id)
    this.endPending(id)
    return this.paths.cleanup.unbind(binding.scope, binding.lease, binding.unlink)
  }

  /** Abstract names never reach the path scope or the filesystem: one synchronous namespace step.
   * `unlinkOnClose` is accepted and ignored, as Linux has nothing to unlink. */
  private executeAbstract(req: UnixOpen): number {
    const invalid = abstractNameError(req.path)
    if (invalid) return invalid
    if (this.claimed(req.id)) return EBADF
    if (req.type === NetRequestType.UNIX_CONNECT) return this.connectUnix(req, req.path)
    const id = req.id
    const local: SocketAddr = { family: "Unix", path: req.path }
    const backlog = new BacklogWaitQueue()
    const bound = this.namespace.listenAbstract(req.path, {
      owner: this,
      handle: id,
      pending: () => this.pending.get(id)?.size ?? 0,
      accept: (socket) => this.acceptSocket(id, { family: "Unix", path: null }, local, socket),
      waitForBacklogSpace: (wake) => backlog.wait(wake),
    })
    if (bound) return bound
    this.abstractListeners.set(id, req.path)
    this.pathBacklog.set(id, backlog)
    this.pending.set(id, new Set())
    return 0
  }

  private connectUnix(req: UnixConnect, target: SocketKey | string): number {
    const read = readCountCell(req.read)
    if (!read) return EINVAL
    const account: ReadAccount = { family: UNIX_FAMILY, delivered: 0, read }
    const sink = this.socketSink(req.id, account)
    const socket =
      typeof target === "string"
        ? this.namespace.connectAbstract(target, sink)
        : this.namespace.connectPath(target, sink)
    if (typeof socket === "number") return socket === BACKLOG_FULL ? ECONNREFUSED : socket
    this.sockets.set(req.id, socket)
    this.reads.set(req.id, account)
    return 0
  }

  /** The name is free for a new bind as soon as this returns. */
  private closeAbstract(id: number): boolean {
    if (!this.abstractListeners.delete(id)) return false
    this.namespace.unlistenAbstract(this, id)
    this.pathBacklog.get(id)?.close()
    this.pathBacklog.delete(id)
    this.endPending(id)
    return true
  }

  /** Peers the listener announced but the guest never accepted are reset, as in Linux. */
  private endPending(listener: number): void {
    const backlog = this.pending.get(listener)
    if (!backlog) return
    this.pending.delete(listener)
    for (const conn of backlog) this.close(conn, backlog)
  }

  private writeStream(id: number, data: Uint8Array): number {
    const socket = this.sockets.get(id)
    // A Unix write fails immediately with EPIPE even after a clean close.
    if (socket)
      return this.reads.get(id)?.family === UNIX_FAMILY ? socket.write(data) : socket.writeTcp(data)
    const outbound = this.outbound.get(id)
    if (outbound) return outbound.write(data)
    const sink = this.connections.get(id)
    if (!sink) return ERROR
    sink.data(data)
    return data.length
  }

  private executeTcp(req: Exclude<TcpRequest, UnixRequest>): [number, number] {
    if (req.type === NetRequestType.TCP_ACCEPT) {
      const account = this.reads.get(req.id)
      const read = readCountCell(req.read)
      if (!account || !read || !this.pending.get(req.listener)?.delete(req.id))
        return [TCP_INVALID, 0]
      account.read = read
      this.pathBacklog.get(req.listener)?.wake(1)
      return [OK, 0]
    }
    if (req.type === NetRequestType.UNIX_SHUTDOWN_READ) {
      const socket = this.sockets.get(req.id)
      if (!socket || this.reads.get(req.id)?.family !== UNIX_FAMILY) return [BADF, 0]
      socket.shutdownRead()
      return [OK, 0]
    }
    if (req.type === NetRequestType.TCP_READY) {
      const socket = this.sockets.get(req.id) ?? this.outbound.get(req.id)
      if (socket) return [Number(socket.writableNow()), 0]
      return [this.connections.has(req.id) ? 1 : BADF, 0]
    }
    if (req.type !== NetRequestType.TCP_WRITE && this.claimed(req.id)) return [TCP_INVALID, 0]
    if (req.type === NetRequestType.TCP_LISTEN) {
      const port = this.listen(req.id, req.port, req.host, true)
      return [port < 0 ? port : 0, port]
    }
    if (req.type === NetRequestType.TCP_WRITE) return [this.writeStream(req.id, req.data), 0]
    if (!this.live()) return [ERROR, 0]
    const loopback = tcpAddress(req.host)
    if (loopback) {
      const account = { family: loopback.family, delivered: 0, read: readCountCell(req.read) }
      const connected = this.namespace.connect(req.port, this.socketSink(req.id, account), req.host)
      if (typeof connected === "number")
        return [connected === BACKLOG_FULL ? TCP_REFUSED : connected, 0]
      this.sockets.set(req.id, connected.socket)
      this.reads.set(req.id, account)
      return [0, connected.port]
    }
    if (!this.connectRequest) return [UNSUPPORTED, 0]
    if (!Number.isInteger(req.port) || req.port < 1 || req.port > 65535) return [TCP_INVALID, 0]
    const socket = new OutboundSocket(
      { host: req.host, port: req.port },
      ringOutboundSink(req.id, this.ring),
      () => {
        if (this.outbound.get(req.id) === socket) this.outbound.delete(req.id)
      },
    )
    this.outbound.set(req.id, socket)
    socket.start(this.connectRequest)
    return [TCP_PENDING, 0]
  }

  // ---------- fetch ----------

  private async lookup(req: NetRequest & { type: typeof NetRequestType.LOOKUP }): Promise<void> {
    const job = new AbortController()
    this.lookups.set(req.id, job)
    try {
      await Promise.resolve()
      if (!this.lookupLive(req.id, job)) return
      const lookupRequest = this.lookupRequest
      const results = await lookupRequest(req.hostname, req.options, job.signal)
      if (!this.lookupLive(req.id, job)) return
      const payload = json(results)
      if (payload.length === 0) throw new TypeError("Lookup result is not JSON serializable")
      await this.publishLookup(req.id, job, Kind.LookupHead, payload)
    } catch (error) {
      if (this.lookupLive(req.id, job))
        await this.publishLookup(req.id, job, Kind.Error, json(lookupError(error)))
    } finally {
      if (this.lookups.get(req.id) === job) this.lookups.delete(req.id)
    }
  }

  private async publishLookup(
    id: number,
    job: AbortController,
    kind: typeof Kind.LookupHead | typeof Kind.Error,
    payload: Uint8Array,
  ): Promise<void> {
    for (let at = 0; at < payload.length; at += MAX_RECORD) {
      if (!this.lookupLive(id, job)) return
      const end = Math.min(at + MAX_RECORD, payload.length)
      await this.ring.write(
        id,
        end === payload.length ? kind : Kind.Data,
        payload.subarray(at, end),
      )
    }
  }

  private lookupLive(id: number, job: AbortController): boolean {
    if (this.disposed || this.lookups.get(id) !== job) return false
    try {
      this.assertOwnerLive()
      return true
    } catch {
      this.lookups.delete(id)
      job.abort()
      return false
    }
  }

  private async fetch(req: FetchRequest): Promise<void> {
    const job: FetchJob = { controller: new AbortController(), inFlight: 0, wake: null }
    this.fetches.set(req.id, job)
    try {
      const response = await this.followRedirects({ ...req, url: new URL(req.url).href }, job)
      if (!this.fetches.has(req.id)) {
        await response.body?.cancel()
        return
      }
      await this.ring.write(req.id, Kind.Head, json(response.head))
      await this.pumpBody(req.id, job, decodedBody(response))
    } catch (err) {
      await this.failFetch(req.id, err)
    }
  }

  private async followRedirects(req: FetchRequest, job: FetchJob): Promise<FetchResponse> {
    const requested = req.url
    for (let count = 0; ; count++) {
      job.controller.signal.throwIfAborted()
      const response = await this.fetchHop(req, job, requested)
      response.head.redirected ||= count > 0
      const location = response.head.headers.find(
        ([name]) => name.toLowerCase() === "location",
      )?.[1]
      if (!REDIRECT_STATUSES.has(response.head.status) || req.redirect === "manual") return response
      if (req.redirect !== "error" && location === undefined) return response
      await response.body?.cancel()
      // Bun rejects every redirect status under "error", with or without a Location.
      if (req.redirect === "error") throw fetchFailure("UnexpectedRedirect", requested)
      if (location === undefined) return response
      if (count === 20) throw new TypeError("Fetch redirect limit exceeded")
      req = redirectRequest(req, response.head, location, requested)
    }
  }

  private async fetchHop(
    req: FetchRequest,
    job: FetchJob,
    requested: string,
  ): Promise<FetchResponse> {
    const port = this.loopbackPort(req.url)
    if (port !== undefined) return this.loopback(req, port, job.controller.signal)
    // Browser fetch can require its global receiver; do not bind it to this helper.
    const fetchRequest = this.fetchRequest
    const response = await fetchRequest(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body as BodyInit | null,
      redirect: "manual",
      signal: job.controller.signal,
    })
    if (response.type === "opaqueredirect" && req.redirect !== "manual") {
      await response.body?.cancel()
      if (req.redirect === "error") throw fetchFailure("UnexpectedRedirect", requested)
      throw new TypeError("Network policy hides the redirect destination")
    }
    const targetURL = response.url || req.url
    return {
      head: {
        status: response.status,
        statusText: response.statusText,
        url: targetURL,
        redirected: response.redirected,
        headers: Array.from(response.headers),
      },
      body: response.body,
      encodings: [],
    }
  }

  private async pumpBody(
    id: number,
    job: FetchJob,
    body: ReadableStream<Uint8Array> | null,
  ): Promise<void> {
    const reader = body?.getReader()
    const cancel = () => {
      void reader?.cancel().catch(() => {})
    }
    job.controller.signal.addEventListener("abort", cancel, { once: true })
    try {
      for (;;) {
        if (!reader) break
        await this.waitForWindow(id, job)
        if (!this.fetches.has(id)) return
        const { done, value } = await reader.read()
        if (done) break
        if (!this.fetches.has(id)) return
        await this.pumpChunk(id, job, value)
      }
    } catch (err) {
      await this.failFetch(id, err)
      return
    } finally {
      job.controller.signal.removeEventListener("abort", cancel)
      await reader?.cancel().catch(() => {})
      reader?.releaseLock()
    }
    if (!this.fetches.has(id)) return
    this.fetches.delete(id)
    await this.ring.write(id, Kind.End)
  }

  private async pumpChunk(id: number, job: FetchJob, value: Uint8Array): Promise<void> {
    for (let at = 0; at < value.length; at += MAX_RECORD) {
      const piece = value.subarray(at, at + MAX_RECORD)
      await this.waitForWindow(id, job)
      if (!this.fetches.has(id)) return
      job.inFlight += piece.length
      await this.ring.write(id, Kind.Data, piece)
    }
  }

  /** The port when `url` addresses one of this worker's own servers, by the rule `connect` uses. */
  private loopbackPort(url: string): number | undefined {
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" || !tcpAddress(parsed.hostname)) return undefined
    const port = Number(parsed.port || 80)
    return this.namespace.has(port) ? port : undefined
  }

  /** Adapt a virtual HTTP response to a bounded stream without publishing an intermediate head. */
  private loopback(req: FetchRequest, port: number, signal: AbortSignal): Promise<FetchResponse> {
    const result = Promise.withResolvers<FetchResponse>()
    const stream = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>()
    const writer = stream.writable.getWriter()
    const url = new URL(req.url)
    let connection: CancellableConnection | null = null
    let sending = Promise.resolve()
    const cancel = () => {
      signal.removeEventListener("abort", abort)
      connection?.cancel()
    }
    const fail = (error: unknown) => {
      result.reject(error)
      void sending.then(() => writer.abort(error)).catch(() => {})
      cancel()
    }
    const abort = () => fail(signal.reason)
    // Cancelling a redirect body must close its virtual peer even if the server never ends it.
    void writer.closed.catch(cancel)
    connection = this.requestConnection(
      port,
      {
        method: req.method,
        target: url.pathname + url.search,
        headers: req.headers,
        body: req.body,
      },
      {
        head: (head) =>
          result.resolve({
            head: { ...head, url: req.url, redirected: false },
            body: stream.readable,
            encodings:
              req.method === HttpMethod.Head || head.status === 204 || head.status === 304
                ? []
                : head.headers
                    .filter(([name]) => name === "content-encoding")
                    .flatMap(([, value]) => value.split(","))
                    .map((value) => value.trim().toLowerCase())
                    .filter((value) => value !== "identity"),
          }),
        data: (chunk) => {
          sending = sending.then(() => writer.write(chunk))
          return sending.catch(cancel)
        },
        end: () => {
          signal.removeEventListener("abort", abort)
          void sending.then(() => writer.close()).catch(() => {})
        },
        error: (message) => fail(new TypeError(message)),
      },
      url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname,
    )
    if (!connection) fail(new TypeError(`connect ECONNREFUSED ${url.host}`))
    else signal.addEventListener("abort", abort, { once: true })
    return result.promise
  }

  /** Backpressure: don't send more than FETCH_WINDOW bytes ahead of what the guest has read. */
  private async waitForWindow(id: number, job: FetchJob): Promise<void> {
    while (job.inFlight >= FETCH_WINDOW && this.fetches.has(id)) {
      await new Promise<void>((resolve) => (job.wake = resolve))
    }
  }

  private ack(id: number, bytes: number): void {
    const job = this.fetches.get(id)
    if (!job) return
    job.inFlight -= bytes
    const wake = job.wake
    job.wake = null
    wake?.()
  }

  private async failFetch(id: number, err: unknown): Promise<void> {
    if (!this.fetches.has(id)) return // closed by the guest: the abort is expected
    const job = this.fetches.get(id)!
    this.fetches.delete(id)
    job.controller.abort()
    job.wake?.()
    // Pass the engine's own wording through ("Failed to fetch" in Chromium, "Load failed" in WebKit).
    const error: NetError =
      err instanceof Error
        ? { name: err.name || "TypeError", message: err.message, code: fetchFailureCode(err) }
        : { name: "TypeError", message: String(err) }
    await this.ring.write(id, Kind.Error, json(error))
  }

  // ---------- listeners and connections ----------

  /** Detach before callbacks. A listener owns each child until accept removes it from the set. */
  private retireSocket(id: number, socket: LoopbackSocket, backlog?: Set<number>) {
    const account = this.reads.get(id)
    this.sockets.delete(id)
    this.reads.delete(id)
    if ((backlog ?? account?.backlog)?.delete(id)) return { socket, reset: true }
    const read = account?.read ? Atomics.load(account.read, 0) : 0
    return { socket, reset: account !== undefined && account.delivered !== read }
  }

  private close(id: number, backlog?: Set<number>): void {
    const lookup = this.lookups.get(id)
    if (lookup) {
      this.lookups.delete(id)
      lookup.abort()
      return
    }
    if (this.pathOperations.delete(id)) return
    if (this.closePath(id) || this.closeAbstract(id)) return
    const socket = this.sockets.get(id)
    if (socket) {
      const { reset } = this.retireSocket(id, socket, backlog)
      socket.close(reset)
      return
    }
    const outbound = this.outbound.get(id)
    if (outbound) {
      outbound.close()
      return
    }
    const job = this.fetches.get(id)
    if (job) {
      this.fetches.delete(id)
      job.controller.abort()
      job.wake?.()
      return
    }
    const local = this.listeners.get(id)
    if (local) {
      this.listeners.delete(id)
      this.sharedListeners.delete(id)
      this.namespace.unlisten(this, id)
      this.endPending(id)
      this.hooks.stopped?.(local.port)
      return
    }
    const conn = this.connections.get(id)
    if (conn) {
      this.connections.delete(id)
      conn.end()
    }
  }

  /** Data records for `bytes`, split to fit the ring's record size. */
  private async writeChunks(
    handle: number,
    bytes: Uint8Array,
    live?: () => boolean,
  ): Promise<void> {
    const dropped = live && (() => !live())
    for (let at = 0; at < bytes.length; at += MAX_RECORD) {
      if (dropped?.()) return
      // A chunk still waiting for ring space is dropped too when the stream stops.
      await this.ring.write(handle, Kind.Data, bytes.subarray(at, at + MAX_RECORD), dropped)
    }
  }
}

/** A preview request's caller fields, each read once. */
function snapshotPreviewRequest(req: PreviewRequest): PreviewRequest {
  return { method: req.method, target: req.target, headers: req.headers, body: req.body }
}

/** A preview sink's callbacks, each read once and bound to the caller's sink. */
function snapshotSink(sink: PreviewSink): PreviewSink {
  return {
    head: sink.head.bind(sink),
    data: sink.data.bind(sink),
    end: sink.end.bind(sink),
    error: sink.error.bind(sink),
  }
}

/** A loopback stream's bytes put on the ring, and the guest's shared count of read ones. */
interface ReadAccount {
  readonly family: SocketAddr["family"]
  /** The listener's actual pending set. Registration removes the child from it. */
  readonly backlog?: Set<number>
  delivered: number
  read?: Int32Array
}

/** A shared read count must hold at least one complete counter. */
function readCountCell(value: unknown): Int32Array | undefined {
  if (!(value instanceof SharedArrayBuffer) || value.byteLength < READ_COUNT_BYTES) return
  return new Int32Array(value, 0, 1)
}

/** Read caller accessors once, before the final admission check or any allocation. */
function snapshotRequest(req: NetRequest): NetRequest {
  const type = req.type,
    id = req.id
  switch (type) {
    case NetRequestType.LOOKUP: {
      const hostname = req.hostname
      const options = req.options
      return { type, id, hostname, options: { family: options.family, hints: options.hints } }
    }
    case NetRequestType.TCP_LISTEN:
      return { type, id, reply: req.reply, port: req.port, host: req.host }
    case NetRequestType.TCP_CONNECT:
      return { type, id, reply: req.reply, port: req.port, host: req.host, read: req.read }
    case NetRequestType.TCP_WRITE:
      return { type, id, reply: req.reply, data: req.data }
    case NetRequestType.UNIX_SHUTDOWN_READ:
    case NetRequestType.TCP_READY:
      return { type, id, reply: req.reply }
    case NetRequestType.UNIX_LISTEN: {
      // The request crossed a message boundary; only the literal `false` turns unlinking off.
      const unlinkOnClose: unknown = req.unlinkOnClose
      return { type, id, reply: req.reply, path: req.path, unlinkOnClose: unlinkOnClose !== false }
    }
    case NetRequestType.UNIX_CONNECT:
      return { type, id, reply: req.reply, path: req.path, read: req.read }
    case NetRequestType.UNIX_CLOSE:
      return { type, id, reply: req.reply }
    case NetRequestType.LISTEN:
      return { type, id, port: req.port, host: req.host }
    case FETCH:
      return {
        type,
        id,
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: req.body,
        redirect: req.redirect,
      }
    case NetRequestType.WRITE:
      return { type, id, data: req.data }
    case NetRequestType.TCP_ACCEPT:
      if ("reply" in req)
        return { type, id, listener: req.listener, read: req.read, reply: req.reply }
      return { type, id, listener: req.listener }
    case NetRequestType.ACK:
    case NetRequestType.TCP_READ:
      return { type, id, bytes: req.bytes }
    case NetRequestType.CLOSE:
    case NetRequestType.SHUTDOWN:
      return { type, id }
  }
}

function lookupError(error: unknown): NetError {
  try {
    return inspectLookupError(error)
  } catch {
    return { name: "Error", message: "Lookup failed" }
  }
}

function inspectLookupError(error: unknown): NetError {
  if (!error || typeof error !== "object") return { name: "Error", message: String(error) }
  const name = "name" in error ? error.name : undefined
  const message = "message" in error ? error.message : undefined
  const code = "code" in error ? error.code : undefined
  const syscall = "syscall" in error ? error.syscall : undefined
  const hostname = "hostname" in error ? error.hostname : undefined
  return {
    name: typeof name === "string" ? name : "Error",
    message: typeof message === "string" ? message : "Lookup failed",
    code: typeof code === "string" ? code : undefined,
    syscall: typeof syscall === "string" ? syscall : undefined,
    hostname: typeof hostname === "string" ? hostname : undefined,
  }
}

/** A fetch failure Bun reports by code, worded as Bun words it for `requested`. */
function fetchFailure(code: string, requested: string): TypeError {
  const message = `${code} fetching "${requested}". For more information, pass \`verbose: true\` in the second argument to fetch()`
  return Object.assign(new TypeError(message), { code })
}

function fetchFailureCode(err: Error): string | undefined {
  const code = "code" in err ? err.code : undefined
  return typeof code === "string" ? code : undefined
}

function redirectURL(location: string, base: string): URL {
  try {
    return new URL(location, base)
  } catch {
    const message = "RedirectURLInvalid: Redirect URL in Location header is invalid."
    throw Object.assign(new TypeError(message), { code: "RedirectURLInvalid" })
  }
}

function redirectRequest(
  req: FetchRequest,
  head: FetchHead,
  location: string,
  requested: string,
): FetchRequest {
  const previous = new URL(req.url)
  const url = redirectURL(location, head.url)
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw fetchFailure("UnsupportedRedirectProtocol", requested)
  if (url.username || url.password) throw new TypeError("Fetch redirect contains credentials")
  if (!location.includes("#")) url.hash = previous.hash
  const headers = new Headers(req.headers)
  if (url.origin !== previous.origin) {
    headers.delete("authorization")
    headers.delete("proxy-authorization")
    headers.delete("cookie")
    headers.delete("cookie2")
  }
  const discardBody =
    ((head.status === 301 || head.status === 302) && req.method === "POST") ||
    (head.status === 303 && req.method !== HttpMethod.Get && req.method !== HttpMethod.Head)
  if (!discardBody) return { ...req, url: url.href, headers: Array.from(headers) }
  for (const name of [
    "content-encoding",
    "content-language",
    "content-location",
    "content-type",
    "content-length",
  ])
    headers.delete(name)
  return {
    ...req,
    url: url.href,
    method: HttpMethod.Get,
    body: null,
    headers: Array.from(headers),
  }
}

function decodedBody(response: FetchResponse): ReadableStream<Uint8Array<ArrayBuffer>> | null {
  if (!response.body || response.encodings.length === 0) return response.body
  try {
    const decoders = response.encodings.toReversed().map(contentDecoder)
    return decoders.reduce((body, decoder) => {
      void body.pipeTo(decoder.writable).catch(() => {})
      return decoder.readable
    }, response.body)
  } catch (error) {
    void response.body.cancel().catch(() => {})
    throw error
  }
}

function contentDecoder(encoding: string): DecompressionStream {
  let format = encoding
  if (encoding === "br") format = "brotli"
  else if (encoding === "x-gzip") format = "gzip"
  if (!["gzip", "deflate", "brotli", "zstd"].includes(format))
    throw new TypeError(`Unsupported content encoding: ${encoding}`)
  // Browser codec support varies. Construction rejects unsupported codecs before any body read.
  const decoder: unknown = Reflect.construct(DecompressionStream, [format])
  if (!(decoder instanceof DecompressionStream)) throw new TypeError("Invalid content decoder")
  return decoder
}

import { encodeBytePath } from "../bytes.js";
import type { RetainedDirRef, VfsEngine } from "../engine.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { BytePath, CallerContext, InodeId } from "../types.js";
import type {
  AncillaryDescriptor,
  CanonicalOfd,
  FdSlotReservation,
  KernelSocketResource,
} from "./ofd.js";
import { PollEvent, ReadinessNotifier } from "./readiness.js";

const DEFAULT_SOCKET_BUFFER_BYTES = 65_536;
const DEFAULT_LISTEN_BACKLOG = 128;
const MAX_RECV_QUEUE_CHUNKS = 1024;
export const SCM_MAX_FD = 64;

export interface UnixSocketMessage {
  readonly data: Uint8Array;
  readonly ancillary: readonly AncillaryDescriptor[];
}

export const SocketShutdownHow = {
  RD: 0,
  WR: 1,
  RDWR: 2,
} as const;

export type UnixSocketState =
  | "unbound"
  | "binding"
  | "bound"
  | "listening"
  | "connecting"
  | "connected"
  | "closed";

interface QueuedChunk {
  data: Uint8Array;
  offset: number;
  ancillary: AncillaryDescriptor[];
}

interface BoundInodeKey {
  readonly fsId: string;
  readonly ino: InodeId;
}

function makeSocketKey(key: BoundInodeKey): string {
  return `${key.fsId}\0${key.ino.toString(16)}`;
}

let nextSocketId = 1n;

/**
 * Authoritative AF_UNIX socket registry indexing active listening sockets by `(fsId, ino)`
 * and running Linux `net/unix/garbage.c`-style mark-sweep collection for abandoned
 * `SCM_RIGHTS` reference cycles (Spec §14 K9).
 */
export class UnixSocketRegistry {
  private readonly listeners = new Map<string, UnixSocketEndpoint>();
  private readonly allSockets = new Set<UnixSocketEndpoint>();
  private gcRunning = false;
  private gcPending = false;

  createSocket(socketType: "stream" | "dgram" = "stream"): UnixSocketEndpoint {
    return new UnixSocketEndpoint(this, socketType);
  }

  createSocketPair(
    socketType: "stream" | "dgram" = "stream",
  ): readonly [UnixSocketEndpoint, UnixSocketEndpoint] {
    const a = new UnixSocketEndpoint(this, socketType);
    const b = new UnixSocketEndpoint(this, socketType);
    a.attachPeer(b);
    b.attachPeer(a);
    return [a, b];
  }

  trackSocket(endpoint: UnixSocketEndpoint): void {
    this.allSockets.add(endpoint);
  }

  untrackSocket(endpoint: UnixSocketEndpoint): void {
    this.allSockets.delete(endpoint);
  }

  registerListener(key: BoundInodeKey, endpoint: UnixSocketEndpoint): void {
    const k = makeSocketKey(key);
    if (this.listeners.has(k)) {
      throw new VfsErrnoError(Errno.EADDRINUSE, "Address already in use");
    }
    this.listeners.set(k, endpoint);
  }

  unregisterListener(key: BoundInodeKey, endpoint: UnixSocketEndpoint): void {
    const k = makeSocketKey(key);
    if (this.listeners.get(k) === endpoint) {
      this.listeners.delete(k);
    }
  }

  lookupListener(key: BoundInodeKey): UnixSocketEndpoint | undefined {
    return this.listeners.get(makeSocketKey(key));
  }

  /**
   * Mark-sweep collector for unreachable `SCM_RIGHTS` cycles: any live socket with zero
   * external FD references that is not reachable from externally referenced sockets has its
   * unread receive queue discarded so all cyclic socket & VFS OFDs drop cleanly.
   */
  async collectCycles(): Promise<void> {
    if (this.allSockets.size === 0) return;
    if (this.gcRunning) {
      this.gcPending = true;
      return;
    }
    this.gcRunning = true;
    try {
      do {
        this.gcPending = false;
        await this.runCollectionPass();
      } while (this.gcPending && this.allSockets.size > 0);
    } finally {
      this.gcRunning = false;
      this.gcPending = false;
    }
  }

  private async runCollectionPass(): Promise<void> {
    const reachable = this.findReachableSockets();
    const unreachable: UnixSocketEndpoint[] = [];
    for (const sock of this.allSockets) {
      if (!reachable.has(sock) && sock.hasQueuedItems()) {
        unreachable.push(sock);
      }
    }
    for (const sock of unreachable) {
      await sock.discardUnreadQueue(true);
    }
  }

  private findReachableSockets(): Set<UnixSocketEndpoint> {
    const reachable = new Set<UnixSocketEndpoint>();
    const queue: UnixSocketEndpoint[] = [];
    for (const sock of this.allSockets) {
      if (!sock.hasExternalRef()) continue;
      reachable.add(sock);
      queue.push(sock);
    }
    while (queue.length > 0) {
      const cur = queue.pop()!;
      for (const child of cur.referencedSockets()) {
        if (reachable.has(child)) continue;
        reachable.add(child);
        queue.push(child);
      }
    }
    return reachable;
  }
}

/**
 * Canonical AF_UNIX socket endpoint supporting serialized `bind`/`listen`/`connect`/`accept`/`socketpair`,
 * `sendMsg`/`recvMsg` with `SCM_RIGHTS` OFD retention & cycle collection, `shutdown`, and
 * lost-wake-safe `ReadinessNotifier` (Spec §14 K9).
 */
export class UnixSocketEndpoint implements KernelSocketResource {
  readonly socketId: bigint = nextSocketId++;
  readonly socketType: "stream" | "dgram";
  readonly readinessNotifier = new ReadinessNotifier();

  private state: UnixSocketState = "unbound";
  private ownerOfd: CanonicalOfd | undefined;
  private boundKey: BoundInodeKey | undefined;
  private peer: UnixSocketEndpoint | undefined;
  private backlogLimit = DEFAULT_LISTEN_BACKLOG;
  private readonly acceptQueue: UnixSocketEndpoint[] = [];
  private readonly recvQueue: QueuedChunk[] = [];
  private readonly closeWakeups = new Set<() => void>();
  private recvBufferedBytes = 0;
  private queuedInAccept = false;
  private readShutdown = false;
  private writeShutdown = false;

  constructor(
    private readonly registry: UnixSocketRegistry,
    socketType: "stream" | "dgram",
  ) {
    this.socketType = socketType;
    registry.trackSocket(this);
  }

  get socketState(): UnixSocketState {
    return this.state;
  }

  bindOwnerOfd(ofd: CanonicalOfd): void {
    this.ownerOfd = ofd;
  }

  collectCycles(): Promise<void> {
    return this.registry.collectCycles();
  }

  hasExternalRef(): boolean {
    if (this.queuedInAccept) return false;
    if (!this.ownerOfd) return true;
    return this.ownerOfd.refCount > this.ownerOfd.inflightRefCount;
  }

  hasQueuedItems(): boolean {
    return this.recvQueue.length > 0 || this.acceptQueue.length > 0;
  }

  referencedSockets(): UnixSocketEndpoint[] {
    const out: UnixSocketEndpoint[] = [];
    for (const pending of this.acceptQueue) out.push(pending);
    for (const chunk of this.recvQueue) {
      for (const item of chunk.ancillary) {
        if (
          item.ofd.resource.kind === "socket" &&
          item.ofd.resource.socket instanceof UnixSocketEndpoint
        ) {
          out.push(item.ofd.resource.socket);
        }
      }
    }
    return out;
  }

  /** Bind socket by creating a real `"socket"` inode at `path` inside `engine`. */
  async bind(
    engine: VfsEngine,
    caller: CallerContext,
    path: BytePath,
    cwd?: RetainedDirRef,
  ): Promise<void> {
    if (this.state !== "unbound") {
      throw new VfsErrnoError(Errno.EINVAL, "Socket is already bound, connecting, or closed");
    }
    this.state = "binding";
    try {
      const created = await engine.createSocketNode(encodeBytePath(path), caller, cwd);
      if (this.state !== "binding") {
        throw new VfsErrnoError(Errno.EBADF, "Socket closed during bind");
      }
      const key = { fsId: created.fsId, ino: created.ino };
      this.registry.registerListener(key, this);
      this.boundKey = key;
      this.state = "bound";
    } catch (err) {
      if (this.state === "binding") this.state = "unbound";
      throw err;
    }
  }

  listen(backlog = DEFAULT_LISTEN_BACKLOG): void {
    if (this.socketType !== "stream") {
      throw new VfsErrnoError(Errno.ENOTSUP, "listen() requires SOCK_STREAM");
    }
    if (this.state !== "bound" && this.state !== "listening") {
      throw new VfsErrnoError(Errno.EINVAL, "Socket must be bound before listen()");
    }
    this.backlogLimit = Math.max(1, Math.min(1024, backlog));
    this.state = "listening";
    this.readinessNotifier.notify();
  }

  /** Connect to a listening AF_UNIX socket resolved via `engine` by `(fsId, ino)`. */
  async connect(
    engine: VfsEngine,
    caller: CallerContext,
    path: BytePath,
    options?: {
      readonly nonBlock?: boolean;
      readonly signal?: AbortSignal;
      readonly cwd?: RetainedDirRef;
    },
  ): Promise<void> {
    if (this.state === "connected") {
      throw new VfsErrnoError(Errno.EISCONN, "Socket is already connected");
    }
    if (this.state === "connecting") {
      throw new VfsErrnoError(Errno.EALREADY, "Socket connection already in progress");
    }
    if (this.state !== "unbound" && this.state !== "bound") {
      throw new VfsErrnoError(Errno.EINVAL, "Socket cannot connect in current state");
    }
    const prevState = this.state;
    this.state = "connecting";
    try {
      const resolved = await engine.resolveSocketNode(encodeBytePath(path), caller, options?.cwd);
      if (this.state !== "connecting") {
        throw new VfsErrnoError(Errno.EBADF, "Socket closed during connect");
      }
      const listener = this.registry.lookupListener({ fsId: resolved.fsId, ino: resolved.ino });
      if (!listener || listener.state !== "listening") {
        throw new VfsErrnoError(Errno.ECONNREFUSED, "No active listener on socket inode");
      }
      if (listener.socketType !== this.socketType) {
        throw new VfsErrnoError(Errno.EPROTOTYPE, "Socket type mismatch with listener");
      }
      await this.enqueueConnect(listener, options);
    } catch (err) {
      if (this.state === "connecting") this.state = prevState;
      throw err;
    }
  }

  /**
   * Accept a pending incoming connection. When `reserveSlot` is provided, it runs synchronously
   * BEFORE dequeueing from `acceptQueue` so `EMFILE` or cancellation never strands a connection.
   */
  async accept(options?: {
    readonly nonBlock?: boolean;
    readonly signal?: AbortSignal;
    readonly reserveSlot?: () => FdSlotReservation;
  }): Promise<{ readonly socket: UnixSocketEndpoint; readonly slot?: FdSlotReservation }> {
    if (this.state !== "listening") {
      throw new VfsErrnoError(Errno.EINVAL, "accept() requires a listening socket");
    }
    const tryDequeue = ():
      | { readonly socket: UnixSocketEndpoint; readonly slot?: FdSlotReservation }
      | undefined => {
      if (this.state === "closed") {
        throw new VfsErrnoError(Errno.EBADF, "Listening socket closed");
      }
      if (this.acceptQueue.length === 0) return undefined;
      const slot = options?.reserveSlot?.();
      const accepted = this.acceptQueue.shift()!;
      accepted.queuedInAccept = false;
      this.readinessNotifier.notify();
      return slot ? { socket: accepted, slot } : { socket: accepted };
    };
    const immediate = tryDequeue();
    if (immediate) return immediate;
    if (options?.nonBlock) {
      throw new VfsErrnoError(Errno.EAGAIN, "No pending connection to accept");
    }
    const waited = await this.readinessNotifier.waitUntil(
      tryDequeue,
      options?.signal ? { signal: options.signal } : undefined,
    );
    if (!waited) throw new VfsErrnoError(Errno.EAGAIN, "accept() timed out");
    return waited;
  }

  /**
   * Send payload bytes + optional already-retained `SCM_RIGHTS` OFDs to the connected peer.
   * Ownership of `ancillary` retained refs transfers into the peer's receive queue; on any
   * failure before enqueue, `ancillary` refs are dropped so no OFD ever leaks.
   */
  async sendMsg(
    bytes: Uint8Array,
    ancillary: readonly AncillaryDescriptor[] = [],
    options?: { readonly nonBlock?: boolean; readonly signal?: AbortSignal },
  ): Promise<number> {
    if (ancillary.length > SCM_MAX_FD) {
      await dropAllAncillary(ancillary);
      throw new VfsErrnoError(Errno.EINVAL, `SCM_RIGHTS exceeds max ${SCM_MAX_FD} FDs`);
    }
    if (this.state !== "connected" || !this.peer) {
      await dropAllAncillary(ancillary);
      throw new VfsErrnoError(Errno.ENOTCONN, "Socket is not connected");
    }
    const peer = this.peer;
    if (this.writeShutdown || peer.readShutdown || peer.state === "closed") {
      await dropAllAncillary(ancillary);
      throw new VfsErrnoError(Errno.EPIPE, "Peer closed or shut down for reading");
    }

    const tryEnqueue = (): number | undefined => {
      if (
        this.state === "closed" ||
        this.writeShutdown ||
        peer.readShutdown ||
        peer.state === "closed"
      ) {
        throw new VfsErrnoError(Errno.EPIPE, "Peer closed or shut down");
      }
      if (peer.recvQueue.length >= MAX_RECV_QUEUE_CHUNKS) return undefined;
      const space = DEFAULT_SOCKET_BUFFER_BYTES - peer.recvBufferedBytes;
      if (this.socketType === "dgram") {
        if (bytes.byteLength > DEFAULT_SOCKET_BUFFER_BYTES) {
          throw new VfsErrnoError(Errno.EINVAL, "Datagram exceeds socket buffer");
        }
        if (bytes.byteLength > space && peer.recvQueue.length > 0) return undefined;
        markAllInflight(ancillary);
        peer.recvQueue.push({
          data: new Uint8Array(bytes),
          offset: 0,
          ancillary: Array.from(ancillary),
        });
        peer.recvBufferedBytes += bytes.byteLength;
        peer.readinessNotifier.notify();
        this.readinessNotifier.notify();
        return bytes.byteLength;
      }
      if (bytes.byteLength === 0 && ancillary.length === 0) return 0;
      if (space <= 0 && bytes.byteLength > 0) return undefined;
      const take = Math.min(bytes.byteLength, Math.max(space, 0));
      markAllInflight(ancillary);
      peer.recvQueue.push({
        data: bytes.slice(0, take),
        offset: 0,
        ancillary: Array.from(ancillary),
      });
      peer.recvBufferedBytes += take;
      peer.readinessNotifier.notify();
      this.readinessNotifier.notify();
      return take;
    };

    try {
      const immediate = tryEnqueue();
      if (immediate !== undefined) return immediate;
      if (options?.nonBlock) {
        throw new VfsErrnoError(Errno.EAGAIN, "Socket send buffer full");
      }
      const waited = await peer.readinessNotifier.waitUntil(
        tryEnqueue,
        options?.signal ? { signal: options.signal } : undefined,
      );
      if (waited === undefined) throw new VfsErrnoError(Errno.EAGAIN, "Socket send timed out");
      return waited;
    } catch (err) {
      await dropAllAncillary(ancillary);
      throw err;
    }
  }

  /** Receive payload bytes and any attached `SCM_RIGHTS` OFDs (caller takes ownership of returned OFDs). */
  async recvMsg(
    maxBytes: number,
    options?: { readonly nonBlock?: boolean; readonly signal?: AbortSignal },
  ): Promise<UnixSocketMessage> {
    if (this.state !== "connected") {
      throw new VfsErrnoError(Errno.ENOTCONN, "Socket is not connected");
    }
    const tryPop = (): UnixSocketMessage | undefined => {
      if (this.state === "closed" || this.readShutdown) {
        return { data: new Uint8Array(0), ancillary: [] };
      }
      if (this.recvQueue.length === 0) {
        if (!this.peer || this.peer.state === "closed" || this.peer.writeShutdown) {
          return { data: new Uint8Array(0), ancillary: [] };
        }
        return undefined;
      }
      const out = this.drainRecvQueue(maxBytes);
      this.readinessNotifier.notify();
      this.peer?.readinessNotifier.notify();
      return out;
    };

    const immediate = tryPop();
    if (immediate) return immediate;
    if (options?.nonBlock) {
      throw new VfsErrnoError(Errno.EAGAIN, "Socket recv would block");
    }
    const waited = await this.readinessNotifier.waitUntil(
      tryPop,
      options?.signal ? { signal: options.signal } : undefined,
    );
    return waited ?? { data: new Uint8Array(0), ancillary: [] };
  }

  async read(
    into: Uint8Array,
    options?: { readonly nonBlock?: boolean; readonly signal?: AbortSignal },
  ): Promise<number> {
    if (into.byteLength === 0) return 0;
    while (true) {
      const msg = await this.recvMsg(into.byteLength, options);
      // Plain read() discards unread ancillary OFDs safely; on stream sockets skip 0-byte
      // ancillary-only chunks rather than mistaking them for EOF when payload follows.
      if (msg.ancillary.length > 0) await dropAllAncillary(msg.ancillary);
      if (msg.data.byteLength > 0) {
        into.set(msg.data, 0);
        return msg.data.byteLength;
      }
      if (this.socketType === "stream" && msg.ancillary.length > 0) continue;
      return 0;
    }
  }

  write(
    bytes: Uint8Array,
    options?: { readonly nonBlock?: boolean; readonly signal?: AbortSignal },
  ): Promise<number> {
    return this.sendMsg(bytes, [], options);
  }

  async shutdown(how: number): Promise<void> {
    if (
      how !== SocketShutdownHow.RD &&
      how !== SocketShutdownHow.WR &&
      how !== SocketShutdownHow.RDWR
    ) {
      throw new VfsErrnoError(Errno.EINVAL, `Invalid shutdown mode ${how}`);
    }
    if (this.state !== "connected") {
      throw new VfsErrnoError(Errno.ENOTCONN, "Socket is not connected");
    }
    if (how === SocketShutdownHow.RD || how === SocketShutdownHow.RDWR) {
      this.readShutdown = true;
      await this.discardUnreadQueue(false);
    }
    if (how === SocketShutdownHow.WR || how === SocketShutdownHow.RDWR) {
      this.writeShutdown = true;
    }
    this.readinessNotifier.notify();
    this.peer?.readinessNotifier.notify();
  }

  readiness(): number {
    if (this.state === "closed") return PollEvent.POLLHUP;
    if (this.state === "listening") {
      return this.acceptQueue.length > 0 ? PollEvent.POLLIN : 0;
    }
    if (this.state !== "connected") return 0;
    let mask = 0;
    const peerDead = !this.peer || this.peer.state === "closed" || this.peer.writeShutdown;
    if (this.recvQueue.length > 0 || peerDead || this.readShutdown) {
      mask |= PollEvent.POLLIN;
    }
    if (peerDead) {
      mask |= PollEvent.POLLRDHUP;
      if (!this.peer || this.peer.state === "closed") mask |= PollEvent.POLLHUP;
    }
    const peerWritable =
      !this.writeShutdown &&
      this.peer !== undefined &&
      this.peer.state === "connected" &&
      !this.peer.readShutdown &&
      this.peer.recvQueue.length < MAX_RECV_QUEUE_CHUNKS &&
      this.peer.recvBufferedBytes < DEFAULT_SOCKET_BUFFER_BYTES;
    if (peerWritable) mask |= PollEvent.POLLOUT;
    return mask;
  }

  subscribeReadiness(listener: () => void): () => void {
    const u1 = this.readinessNotifier.subscribe(listener);
    const u2 = this.peer?.readinessNotifier.subscribe(listener);
    return () => {
      u1();
      u2?.();
    };
  }

  async close(): Promise<void> {
    if (this.state === "closed") return;
    this.state = "closed";
    this.registry.untrackSocket(this);
    if (this.boundKey) {
      this.registry.unregisterListener(this.boundKey, this);
      this.boundKey = undefined;
    }
    for (const wake of Array.from(this.closeWakeups)) wake();
    this.closeWakeups.clear();
    const pendingAccepts = this.acceptQueue.splice(0);
    for (const sock of pendingAccepts) {
      sock.queuedInAccept = false;
      await sock.close();
    }
    await this.discardUnreadQueue(false);
    const peer = this.peer;
    this.readinessNotifier.notify();
    peer?.readinessNotifier.notify();
  }

  attachPeer(peer: UnixSocketEndpoint): void {
    this.peer = peer;
    this.state = "connected";
    this.readinessNotifier.notify();
  }

  async discardUnreadQueue(skipCycleGc: boolean): Promise<void> {
    if (skipCycleGc && this.acceptQueue.length > 0) {
      const pending = this.acceptQueue.splice(0);
      for (const sock of pending) {
        sock.queuedInAccept = false;
        await sock.discardUnreadQueue(true);
        await sock.close();
      }
    }
    const items = this.recvQueue.splice(0);
    this.recvBufferedBytes = 0;
    for (const item of items) {
      if (item.ancillary.length === 0) continue;
      unmarkAllInflight(item.ancillary);
      await dropAllAncillary(item.ancillary, skipCycleGc);
    }
  }

  private async enqueueConnect(
    listener: UnixSocketEndpoint,
    options?: { readonly nonBlock?: boolean; readonly signal?: AbortSignal },
  ): Promise<void> {
    const tryAttach = (): boolean | undefined => {
      if (this.state !== "connecting") {
        throw new VfsErrnoError(Errno.EBADF, "Socket closed during connect");
      }
      if (listener.state !== "listening") {
        throw new VfsErrnoError(Errno.ECONNREFUSED, "Listener closed during connect");
      }
      if (listener.acceptQueue.length >= listener.backlogLimit) return undefined;
      const serverSide = new UnixSocketEndpoint(this.registry, this.socketType);
      serverSide.queuedInAccept = true;
      this.attachPeer(serverSide);
      serverSide.attachPeer(this);
      listener.acceptQueue.push(serverSide);
      listener.readinessNotifier.notify();
      return true;
    };

    if (tryAttach()) return;
    if (options?.nonBlock) {
      throw new VfsErrnoError(Errno.EAGAIN, "Listener accept backlog is full");
    }
    const wakeListener = (): void => {
      listener.readinessNotifier.notify();
    };
    this.closeWakeups.add(wakeListener);
    try {
      const done = await listener.readinessNotifier.waitUntil(
        tryAttach,
        options?.signal ? { signal: options.signal } : undefined,
      );
      if (!done) throw new VfsErrnoError(Errno.EAGAIN, "connect() timed out");
    } finally {
      this.closeWakeups.delete(wakeListener);
    }
  }

  private drainRecvQueue(maxBytes: number): UnixSocketMessage {
    if (this.socketType === "dgram") {
      const head = this.recvQueue.shift()!;
      this.recvBufferedBytes -= head.data.byteLength;
      unmarkAllInflight(head.ancillary);
      const outData = head.data.byteLength > maxBytes ? head.data.slice(0, maxBytes) : head.data;
      return { data: outData, ancillary: head.ancillary };
    }
    const chunks: Uint8Array[] = [];
    let ancillary: AncillaryDescriptor[] = [];
    let total = 0;
    while (this.recvQueue.length > 0) {
      const head = this.recvQueue[0]!;
      const avail = head.data.byteLength - head.offset;
      if (total >= maxBytes && avail > 0) break;
      if (head.ancillary.length > 0 && (total > 0 || ancillary.length > 0)) break;
      if (head.ancillary.length > 0) {
        ancillary = head.ancillary;
        head.ancillary = [];
        unmarkAllInflight(ancillary);
      }
      const take = Math.min(avail, maxBytes - total);
      if (take > 0) {
        chunks.push(head.data.subarray(head.offset, head.offset + take));
        head.offset += take;
        this.recvBufferedBytes -= take;
        total += take;
      }
      if (head.offset >= head.data.byteLength) {
        this.recvQueue.shift();
      }
      if (ancillary.length > 0 || (take === 0 && avail > 0)) break;
    }
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }
    return { data: merged, ancillary };
  }
}

function markAllInflight(items: readonly AncillaryDescriptor[]): void {
  for (const item of items) item.ofd.markInflight();
}

function unmarkAllInflight(items: readonly AncillaryDescriptor[]): void {
  for (const item of items) item.ofd.unmarkInflight();
}

async function dropAllAncillary(
  items: readonly AncillaryDescriptor[],
  skipCycleGc = false,
): Promise<void> {
  for (const item of items) {
    await item.ofd.drop(skipCycleGc ? { skipCycleGc: true } : undefined).catch(() => {});
  }
}

import { encodeBytePath } from "../bytes.js";
import type { VfsEngine } from "../engine.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { BytePath, CallerContext, InodeId } from "../types.js";
import type { AncillaryDescriptor, KernelSocketResource } from "./ofd.js";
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
 * (Linux/gVisor semantics: bind creates a real VFS `"socket"` inode; unlink removes the
 * directory entry so another bind can reuse the name while existing sockets stay live).
 */
export class UnixSocketRegistry {
  private readonly listeners = new Map<string, UnixSocketEndpoint>();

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
}

/**
 * Canonical AF_UNIX socket endpoint supporting `bind`/`listen`/`connect`/`accept`/`socketpair`,
 * `sendMsg`/`recvMsg` with `SCM_RIGHTS` OFD retention & unread cleanup, `shutdown`, and
 * lost-wake-safe `ReadinessNotifier` (Spec §14 K9).
 */
export class UnixSocketEndpoint implements KernelSocketResource {
  readonly socketId: bigint = nextSocketId++;
  readonly socketType: "stream" | "dgram";
  readonly readinessNotifier = new ReadinessNotifier();

  private state: "unbound" | "bound" | "listening" | "connected" | "closed" = "unbound";
  private boundKey: BoundInodeKey | undefined;
  private peer: UnixSocketEndpoint | undefined;
  private backlogLimit = DEFAULT_LISTEN_BACKLOG;
  private readonly acceptQueue: UnixSocketEndpoint[] = [];
  private readonly recvQueue: QueuedChunk[] = [];
  private recvBufferedBytes = 0;
  private readShutdown = false;
  private writeShutdown = false;

  constructor(
    private readonly registry: UnixSocketRegistry,
    socketType: "stream" | "dgram",
  ) {
    this.socketType = socketType;
  }

  get socketState(): "unbound" | "bound" | "listening" | "connected" | "closed" {
    return this.state;
  }

  /** Bind socket by creating a real `"socket"` inode at `path` inside `engine`. */
  async bind(engine: VfsEngine, caller: CallerContext, path: BytePath): Promise<void> {
    if (this.state !== "unbound") {
      throw new VfsErrnoError(Errno.EINVAL, "Socket is already bound or connected");
    }
    const created = await engine.createSocketNode(encodeBytePath(path), caller);
    this.boundKey = { fsId: created.fsId, ino: created.ino };
    this.state = "bound";
    try {
      this.registry.registerListener(this.boundKey, this);
    } catch (err) {
      this.boundKey = undefined;
      this.state = "unbound";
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
  async connect(engine: VfsEngine, caller: CallerContext, path: BytePath): Promise<void> {
    if (this.state === "connected") {
      throw new VfsErrnoError(Errno.EISCONN, "Socket is already connected");
    }
    if (this.state !== "unbound" && this.state !== "bound") {
      throw new VfsErrnoError(Errno.EINVAL, "Socket cannot connect in current state");
    }
    const resolved = await engine.resolveSocketNode(encodeBytePath(path), caller);
    const listener = this.registry.lookupListener({ fsId: resolved.fsId, ino: resolved.ino });
    if (!listener || listener.state !== "listening") {
      throw new VfsErrnoError(Errno.ECONNREFUSED, "No active listener on socket inode");
    }
    if (listener.acceptQueue.length >= listener.backlogLimit) {
      throw new VfsErrnoError(Errno.EAGAIN, "Listener accept backlog is full");
    }
    const serverSide = new UnixSocketEndpoint(this.registry, this.socketType);
    this.attachPeer(serverSide);
    serverSide.attachPeer(this);
    listener.acceptQueue.push(serverSide);
    listener.readinessNotifier.notify();
  }

  /** Accept a pending incoming connection (lost-wake-safe & signal-interruptible). */
  async accept(options?: {
    readonly nonBlock?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<UnixSocketEndpoint> {
    if (this.state !== "listening") {
      throw new VfsErrnoError(Errno.EINVAL, "accept() requires a listening socket");
    }
    const tryDequeue = (): UnixSocketEndpoint | undefined => {
      if (this.state === "closed") {
        throw new VfsErrnoError(Errno.EBADF, "Listening socket closed");
      }
      return this.acceptQueue.shift();
    };
    const immediate = tryDequeue();
    if (immediate) {
      this.readinessNotifier.notify();
      return immediate;
    }
    if (options?.nonBlock) {
      throw new VfsErrnoError(Errno.EAGAIN, "No pending connection to accept");
    }
    const accepted = await this.readinessNotifier.waitUntil(
      tryDequeue,
      options?.signal ? { signal: options.signal } : undefined,
    );
    if (!accepted) throw new VfsErrnoError(Errno.EAGAIN, "accept() timed out");
    this.readinessNotifier.notify();
    return accepted;
  }

  /**
   * Send payload bytes + optional already-retained `SCM_RIGHTS` OFDs to the connected peer.
   * Ownership of `ancillary` retained refs transfers into the peer's receive queue; on any
   * failure before enqueue, `ancillary` refs are dropped so no OFD ever leaks!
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
    const msg = await this.recvMsg(into.byteLength, options);
    // Plain read() discards any unread ancillary OFDs safely without leaking!
    if (msg.ancillary.length > 0) await dropAllAncillary(msg.ancillary);
    into.set(msg.data, 0);
    return msg.data.byteLength;
  }

  write(
    bytes: Uint8Array,
    options?: { readonly nonBlock?: boolean; readonly signal?: AbortSignal },
  ): Promise<number> {
    return this.sendMsg(bytes, [], options);
  }

  async shutdown(how: number): Promise<void> {
    if (this.state !== "connected") {
      throw new VfsErrnoError(Errno.ENOTCONN, "Socket is not connected");
    }
    if (how === SocketShutdownHow.RD || how === SocketShutdownHow.RDWR) {
      this.readShutdown = true;
      await this.discardUnreadQueue();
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
    if (this.boundKey) {
      this.registry.unregisterListener(this.boundKey, this);
      this.boundKey = undefined;
    }
    // Close any unaccepted server-side sockets sitting in backlog
    const pendingAccepts = this.acceptQueue.splice(0);
    for (const sock of pendingAccepts) {
      await sock.close();
    }
    // Drop all unread SCM_RIGHTS ancillary OFDs so zero descriptors leak on close!
    await this.discardUnreadQueue();
    const peer = this.peer;
    this.readinessNotifier.notify();
    peer?.readinessNotifier.notify();
  }

  attachPeer(peer: UnixSocketEndpoint): void {
    this.peer = peer;
    this.state = "connected";
    this.readinessNotifier.notify();
  }

  private drainRecvQueue(maxBytes: number): UnixSocketMessage {
    if (this.socketType === "dgram") {
      const head = this.recvQueue.shift()!;
      this.recvBufferedBytes -= head.data.byteLength;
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
      // Do not coalesce a second ancillary bundle into the same recvMsg call (Linux SCM boundary)
      if (ancillary.length > 0 && head.ancillary.length > 0) break;
      if (head.ancillary.length > 0) {
        ancillary = head.ancillary;
        head.ancillary = [];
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

  private async discardUnreadQueue(): Promise<void> {
    const items = this.recvQueue.splice(0);
    this.recvBufferedBytes = 0;
    for (const item of items) {
      if (item.ancillary.length > 0) {
        await dropAllAncillary(item.ancillary);
      }
    }
  }
}

async function dropAllAncillary(items: readonly AncillaryDescriptor[]): Promise<void> {
  for (const item of items) {
    await item.ofd.drop().catch(() => {});
  }
}

import { Errno, VfsErrnoError } from "../errno.js";
import { FD_RIGHT_READ, type CanonicalOfd } from "../kernel/index.js";
import { decodePathBytes } from "../../core/path-bytes.js";
import { encodeBytePath } from "../bytes.js";
import { openNodeWatch } from "../node-watch.js";
import type { InodeId, MountId, WatchBatch } from "../types.js";
import type { Phase2DispatchHost, Phase2OpRequest } from "./kernel-ops-p2.js";
import { LANE_PAYLOAD_BYTES, StatFlagBit, VfsOpcode, wakeWatchWaiters } from "./lane-layout.js";

const utf8Encoder = new TextEncoder();
/** Unread events one guest watch holds before it reports overflow (the guest then ends it). */
const MAX_QUEUED_WATCH_EVENTS = 128;
/** JSON framing allowance around one WATCH_READ reply, one WATCH_DRAIN reply or one drain entry. */
const WATCH_REPLY_FRAME_BYTES = 64;

interface GuestWatchEvent {
  readonly type: "change" | "rename";
  readonly id: string;
  readonly name: string | null;
}

/** The watches one lane opened. Its watch cell wakes for them and WATCH_DRAIN serves them. */
interface GuestWatchSession {
  readonly ctrl: Int32Array;
  /** Watches with queued events, an overflow or an unreported end, in the order they became ready. */
  readonly ready: Set<GuestWatchSub>;
  open: number;
}

interface GuestWatchSub {
  readonly id: number;
  readonly pid: number;
  readonly controller: AbortController;
  readonly queue: GuestWatchEvent[];
  readonly session: GuestWatchSession;
  closed: boolean;
  overflowed: boolean;
  /** A kernel-side end has been returned to the guest at least once. */
  endReported: boolean;
}

export type SerializedGuestWatchBatch =
  | { readonly kind: "events"; readonly events: readonly GuestWatchEvent[] }
  | { readonly kind: "overflow"; readonly events: readonly [] }
  | { readonly kind: "closed"; readonly events: readonly [] };

export interface SerializedGuestWatchDrain {
  /** Ready watches remain that did not fit this reply. */
  readonly more: boolean;
  readonly entries: readonly ({ readonly id: number } & SerializedGuestWatchBatch)[];
}

interface TakenWatchBatch {
  readonly batch: SerializedGuestWatchBatch;
  /** Reply bytes the batch takes, framing included. */
  readonly bytes: number;
}

interface ExportedFdToken {
  readonly ofd: CanonicalOfd;
  readonly rights: bigint;
}

/** Per-dispatcher registry for guest SAB watches and cross-process FD transfers (Phase 5). */
export class WasiExtRegistry {
  private readonly watches = new Map<number, GuestWatchSub>();
  private readonly sessions = new Map<Int32Array, GuestWatchSession>();
  private readonly exports = new Map<bigint, ExportedFdToken>();
  private nextWatchId = 1;
  private nextTransferId = 1n;
  private closed = false;

  /**
   * Register a watch on the node behind `fd`. Registration that loses a race with the process's
   * exit (or dispatcher shutdown) releases its subscription and fails, so no watch outlives
   * its owner.
   */
  async openWatch(
    host: Phase2DispatchHost,
    pid: number,
    fd: number,
    recursive: boolean,
    laneCtrl: Int32Array,
  ): Promise<number> {
    const proc = host.processTable.requireProcess(pid);
    const node = watchedNode(proc.fds.require(fd, FD_RIGHT_READ).ofd);
    const controller = new AbortController();
    const batches = await openNodeWatch(host.engine, node.mountId, node.inode, proc.caller, {
      recursive,
      signal: controller.signal,
    });
    if (this.closed || !host.processTable.isIncarnationAlive(pid, proc.incarnation)) {
      controller.abort();
      throw new VfsErrnoError(Errno.ECANCELED, "Watch owner exited during registration");
    }
    const id = this.nextWatchId++;
    const session = this.sessionOf(laneCtrl);
    session.open++;
    const sub: GuestWatchSub = {
      id,
      pid,
      controller,
      queue: [],
      session,
      closed: false,
      overflowed: false,
      endReported: false,
    };
    this.watches.set(id, sub);
    void pumpWatch(sub, batches);
    return id;
  }

  /** Take queued events that fit `budget` reply bytes; a remainder re-arms the watch cell. */
  readWatch(pid: number, watchId: number, budget: number): SerializedGuestWatchBatch {
    const sub = this.watches.get(watchId);
    if (!sub || sub.pid !== pid) {
      throw new VfsErrnoError(Errno.EBADF, `Unknown watch id ${watchId}`);
    }
    // An event too large for a whole reply cannot be delivered; the watch reports lost events.
    const { batch } = takeWatchBatch(sub, budget) ?? overflowWatch(sub);
    if (watchPending(sub)) {
      wakeWatchWaiters(sub.session.ctrl);
      return batch;
    }
    sub.session.ready.delete(sub);
    return batch;
  }

  /**
   * Take the batches of the lane's ready watches that fit `budget` reply bytes, oldest ready
   * first. Costs O(ready watches); idle watches are never visited. `more` reports ready watches
   * left for the next drain, so the guest fetches them without waiting for another commit.
   */
  drainWatches(laneCtrl: Int32Array, budget: number): SerializedGuestWatchDrain {
    const entries: SerializedGuestWatchDrain["entries"][number][] = [];
    const ready = this.sessions.get(laneCtrl)?.ready;
    if (!ready) return { more: false, entries };
    let left = budget - WATCH_REPLY_FRAME_BYTES;
    for (const sub of ready) {
      if (left < WATCH_REPLY_FRAME_BYTES) return { more: true, entries };
      const taken =
        takeWatchBatch(sub, left) ?? (entries.length === 0 ? overflowWatch(sub) : undefined);
      if (!taken) return { more: true, entries };
      left -= taken.bytes;
      entries.push({ id: sub.id, ...taken.batch });
      ready.delete(sub);
      if (!watchPending(sub)) continue;
      // The reply is full; requeue the remainder behind the other ready watches.
      ready.add(sub);
      return { more: true, entries };
    }
    return { more: false, entries };
  }

  closeWatch(pid: number, watchId: number): void {
    const sub = this.watches.get(watchId);
    if (!sub || sub.pid !== pid) return;
    this.forgetWatch(sub);
  }

  closeProcessWatches(pid: number): void {
    for (const sub of Array.from(this.watches.values())) {
      if (sub.pid === pid) this.forgetWatch(sub);
    }
  }

  private sessionOf(ctrl: Int32Array): GuestWatchSession {
    const existing = this.sessions.get(ctrl);
    if (existing) return existing;
    const session: GuestWatchSession = { ctrl, ready: new Set(), open: 0 };
    this.sessions.set(ctrl, session);
    return session;
  }

  private forgetWatch(sub: GuestWatchSub): void {
    sub.closed = true;
    sub.controller.abort();
    this.watches.delete(sub.id);
    const session = sub.session;
    session.ready.delete(sub);
    if (--session.open === 0) this.sessions.delete(session.ctrl);
  }

  exportFd(host: Phase2DispatchHost, pid: number, fd: number): bigint {
    const proc = host.processTable.requireProcess(pid);
    const entry = proc.fds.require(fd);
    entry.ofd.retain();
    const id = this.nextTransferId++;
    this.exports.set(id, { ofd: entry.ofd, rights: entry.rights });
    return id;
  }

  importFd(host: Phase2DispatchHost, pid: number, transferId: bigint): number {
    const token = this.exports.get(transferId);
    if (!token) throw new VfsErrnoError(Errno.EBADF, `Invalid transfer token ${transferId}`);
    this.exports.delete(transferId);
    const proc = host.processTable.requireProcess(pid);
    const slot = proc.fds.reserveSlot(0);
    try {
      return slot.commit(token.ofd, { cloexec: false, rights: token.rights });
    } catch (err) {
      slot.release();
      void token.ofd.drop().catch(() => {});
      throw err;
    }
  }

  async discardFd(transferId: bigint): Promise<void> {
    const token = this.exports.get(transferId);
    if (!token) return;
    this.exports.delete(transferId);
    await token.ofd.drop().catch(() => {});
  }

  async readExportedFd(transferId: bigint, offset: bigint, length: number): Promise<Uint8Array> {
    const token = this.exports.get(transferId);
    if (!token || token.ofd.resource.kind !== "vfs") {
      throw new VfsErrnoError(Errno.EBADF, `Invalid exported file token ${transferId}`);
    }
    const buf = new Uint8Array(Math.max(0, length));
    const n = await token.ofd.resource.file.read(buf, { offset });
    return n === buf.byteLength ? buf : buf.subarray(0, n);
  }

  async writeExportedFd(
    transferId: bigint,
    offset: bigint,
    bytes: Uint8Array,
    append: boolean,
  ): Promise<{ readonly written: number; readonly offset: bigint }> {
    const token = this.exports.get(transferId);
    if (!token || token.ofd.resource.kind !== "vfs") {
      throw new VfsErrnoError(Errno.EBADF, `Invalid exported file token ${transferId}`);
    }
    if (append) {
      const st = await token.ofd.resource.file.stat();
      const n = await token.ofd.resource.file.write(bytes, { offset: st.size });
      return { written: n, offset: st.size + BigInt(n) };
    }
    const n = await token.ofd.resource.file.write(bytes, { offset });
    return { written: n, offset: offset + BigInt(n) };
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    for (const sub of this.watches.values()) {
      sub.closed = true;
      sub.controller.abort();
    }
    this.watches.clear();
    this.sessions.clear();
    const tokens = Array.from(this.exports.values());
    this.exports.clear();
    for (const token of tokens) {
      await token.ofd.drop().catch(() => {});
    }
  }
}

function watchedNode(ofd: CanonicalOfd): { readonly mountId: MountId; readonly inode: InodeId } {
  if (ofd.resource.kind === "vfs") {
    return { mountId: ofd.resource.file.mountId, inode: ofd.resource.file.inode };
  }
  throw new VfsErrnoError(Errno.EINVAL, "watch requires a VFS file or directory descriptor");
}

async function pumpWatch(sub: GuestWatchSub, batches: AsyncIterable<WatchBatch>): Promise<void> {
  let seq = 1n;
  const nextId = () => String(seq++);
  try {
    for await (const batch of batches) {
      if (sub.closed) break;
      if (enqueueWatchBatch(sub, batch, nextId)) markWatchReady(sub);
    }
  } catch {
    // Aborted or unmounted
  } finally {
    // A guest close or process exit already forgot the watch; only a kernel-side end (mount
    // retirement, root expiry) is news the guest must wake for.
    const ended = !sub.closed;
    sub.closed = true;
    if (ended) markWatchReady(sub);
  }
}

function markWatchReady(sub: GuestWatchSub): void {
  sub.session.ready.add(sub);
  wakeWatchWaiters(sub.session.ctrl);
}

/** The guest has something to read: events, an overflow, or a kernel-side end not yet reported. */
function watchPending(sub: GuestWatchSub): boolean {
  return sub.overflowed || sub.queue.length > 0 || (sub.closed && !sub.endReported);
}

/**
 * Queue a committed batch for the guest. Like inotify, an event identical to the newest unread
 * one merges into it; more than MAX_QUEUED_WATCH_EVENTS unread events become one overflow.
 * Returns whether the guest-visible state changed.
 */
function enqueueWatchBatch(sub: GuestWatchSub, batch: WatchBatch, nextId: () => string): boolean {
  if (batch.kind === "durable") return false;
  if (batch.kind === "gap") return markOverflow(sub);
  if (sub.overflowed) return false;
  let changed = false;
  for (const ch of batch.changes) {
    const type = ch.kind === "modify" || ch.kind === "metadata" ? "change" : "rename";
    // An in-scope rename pair reports the vacated name, then the new one.
    if (ch.from && !queueWatchEvent(sub, type, ch.from, nextId)) return markOverflow(sub);
    if (!queueWatchEvent(sub, type, ch.path, nextId)) return markOverflow(sub);
    changed = true;
  }
  return changed;
}

/** Returns false when the queue is full. */
function queueWatchEvent(
  sub: GuestWatchSub,
  type: GuestWatchEvent["type"],
  path: Uint8Array,
  nextId: () => string,
): boolean {
  const name = path.byteLength > 0 ? decodePathBytes(path) : null;
  const last = sub.queue[sub.queue.length - 1];
  if (last && last.type === type && last.name === name) return true;
  if (sub.queue.length >= MAX_QUEUED_WATCH_EVENTS) return false;
  sub.queue.push({ type, id: nextId(), name });
  return true;
}

function markOverflow(sub: GuestWatchSub): true {
  sub.queue.length = 0;
  sub.overflowed = true;
  return true;
}

const WATCH_OVERFLOW: SerializedGuestWatchBatch = { kind: "overflow", events: [] };
const WATCH_CLOSED: SerializedGuestWatchBatch = { kind: "closed", events: [] };
const WATCH_IDLE: SerializedGuestWatchBatch = { kind: "events", events: [] };

/** Take what fits `budget` reply bytes; undefined, consuming nothing, when the next event alone does not. */
function takeWatchBatch(sub: GuestWatchSub, budget: number): TakenWatchBatch | undefined {
  if (sub.overflowed) return overflowWatch(sub);
  if (sub.queue.length > 0) return takeWatchEvents(sub.queue, budget);
  if (!sub.closed) return { batch: WATCH_IDLE, bytes: WATCH_REPLY_FRAME_BYTES };
  sub.endReported = true;
  return { batch: WATCH_CLOSED, bytes: WATCH_REPLY_FRAME_BYTES };
}

function overflowWatch(sub: GuestWatchSub): TakenWatchBatch {
  sub.overflowed = false;
  sub.queue.length = 0;
  return { batch: WATCH_OVERFLOW, bytes: WATCH_REPLY_FRAME_BYTES };
}

function takeWatchEvents(queue: GuestWatchEvent[], budget: number): TakenWatchBatch | undefined {
  let used = WATCH_REPLY_FRAME_BYTES;
  let count = 0;
  while (count < queue.length) {
    const size = utf8Encoder.encode(JSON.stringify(queue[count])).byteLength + 1;
    if (used + size > budget) break;
    used += size;
    count++;
  }
  if (count === 0) return undefined;
  return { batch: { kind: "events", events: queue.splice(0, count) }, bytes: used };
}

/** Reply with `value` as JSON; callers keep it within the lane payload. */
function finishJson(host: Phase2DispatchHost, value: unknown): void {
  const encoded = utf8Encoder.encode(JSON.stringify(value));
  host.getPayloadView().set(encoded, 0);
  host.finishOk(BigInt(encoded.byteLength), encoded.byteLength);
}

/** Dispatch Phase 5 extended WASI opcodes (watches, cross-process FD transfer, socket nodes). */
export async function dispatchWasiExtOp(
  host: Phase2DispatchHost,
  ext: WasiExtRegistry,
  laneCtrl: Int32Array,
  pid: number,
  req: Phase2OpRequest,
): Promise<boolean> {
  switch (req.opcode) {
    case VfsOpcode.WATCH_OPEN: {
      const watchId = await ext.openWatch(
        host,
        pid,
        Number(req.arg0),
        (req.flags & 1) !== 0,
        laneCtrl,
      );
      host.finishOk(BigInt(watchId), 0);
      return true;
    }
    case VfsOpcode.WATCH_READ: {
      finishJson(host, ext.readWatch(pid, Number(req.arg0), LANE_PAYLOAD_BYTES));
      return true;
    }
    case VfsOpcode.WATCH_DRAIN: {
      finishJson(host, ext.drainWatches(laneCtrl, LANE_PAYLOAD_BYTES));
      return true;
    }
    case VfsOpcode.WATCH_CLOSE: {
      ext.closeWatch(pid, Number(req.arg0));
      host.finishOk(0n, 0);
      return true;
    }
    case VfsOpcode.EXPORT_FD: {
      const transferId = ext.exportFd(host, pid, Number(req.arg0));
      host.finishOk(transferId, 0);
      return true;
    }
    case VfsOpcode.IMPORT_FD: {
      const fd = ext.importFd(host, pid, req.arg0);
      host.finishOk(BigInt(fd), 0);
      return true;
    }
    case VfsOpcode.DISCARD_FD: {
      await ext.discardFd(req.arg0);
      host.finishOk(0n, 0);
      return true;
    }
    case VfsOpcode.BIND_SOCKET_AT: {
      const dirFd = Number(req.arg0);
      const proc = host.processTable.requireProcess(pid);
      const cwd =
        dirFd >= 0 ? extractVfsDirRef(proc.fds.require(dirFd, FD_RIGHT_READ).ofd) : undefined;
      const created = await host.engine.createSocketNode(req.payload, req.caller, cwd);
      host.finishOk(created.ino, 0);
      return true;
    }
    case VfsOpcode.CONNECT_SOCKET_AT: {
      const dirFd = Number(req.arg0);
      const proc = host.processTable.requireProcess(pid);
      const cwd =
        dirFd >= 0 ? extractVfsDirRef(proc.fds.require(dirFd, FD_RIGHT_READ).ofd) : undefined;
      const resolved = await host.engine.resolveSocketNode(
        encodeBytePath(req.payload),
        req.caller,
        cwd,
      );
      void (req.flags & StatFlagBit.ROOTED);
      host.finishOk(resolved.ino, 0);
      return true;
    }
    default:
      return false;
  }
}

function extractVfsDirRef(ofd: CanonicalOfd) {
  if (ofd.resource.kind === "vfs") {
    return { mountId: ofd.resource.file.mountId, dirIno: ofd.resource.file.inode };
  }
  throw new VfsErrnoError(Errno.ENOTDIR, "Descriptor is not a directory");
}

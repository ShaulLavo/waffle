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

interface GuestWatchEvent {
  readonly type: "change" | "rename";
  readonly id: string;
  readonly name: string | null;
}

/**
 * The watches one consumer opened on one lane. Several watch tables can share a lane (two WASI
 * instances over one client, possibly from different module copies), and a drain must return
 * only its caller's watches. The kernel names each group by the id of the watch that started it,
 * so no two consumers can pick the same name.
 */
interface DrainGroup {
  readonly id: number;
  readonly ready: Set<GuestWatchSub>;
  /** Registered watches; the group is reclaimed with the last one. */
  open: number;
}

interface GuestWatchSub {
  readonly id: number;
  readonly pid: number;
  readonly controller: AbortController;
  readonly queue: GuestWatchEvent[];
  /** The opener lane's control words; its watch cell wakes for this watch. */
  readonly ctrl: Int32Array;
  /**
   * The watches of the opener's drain group with queued events, an overflow or an unreported
   * end, in the order they became ready. WATCH_DRAIN serves this set.
   */
  readonly ready: Set<GuestWatchSub>;
  readonly group: DrainGroup;
  closed: boolean;
  overflowed: boolean;
  /** A kernel-side end has been returned to the guest at least once. */
  endReported: boolean;
}

/** One watch's batch: a WATCH_READ reply, and the body of a WATCH_DRAIN entry. */
export type SerializedGuestWatchBatch =
  | { readonly kind: "events"; readonly events: readonly GuestWatchEvent[] }
  | { readonly kind: "overflow"; readonly events: readonly [] }
  | { readonly kind: "closed"; readonly events: readonly [] };

/**
 * One watch's batch in a WATCH_DRAIN reply, a JSON array of entries. Kind "read" carries no
 * events: the watch's next event fits only a WATCH_READ reply of its own, so the caller reads that
 * watch by id. A drain never discards an event that WATCH_READ can deliver.
 */
export type SerializedGuestWatchEntry = { readonly id: number } & (
  | SerializedGuestWatchBatch
  | { readonly kind: "read"; readonly events: readonly [] }
);

interface SerializedGuestWatchDrain {
  /** Ready watches remain that did not fit this reply. */
  readonly more: boolean;
  readonly entries: readonly SerializedGuestWatchEntry[];
}

interface TakenWatchBatch {
  readonly batch: SerializedGuestWatchBatch;
  /** Encoded bytes of the batch inside its frame, the frame included. */
  readonly bytes: number;
}

/** The next event fits only a WATCH_READ reply of its own. */
const NEEDS_READ = "read";

const jsonBytes = (value: unknown) => utf8Encoder.encode(JSON.stringify(value)).byteLength;
/** WATCH_READ replies with one bare batch: `{"kind":"events","events":[…]}`. */
const READ_REPLY_FRAME_BYTES = jsonBytes({ kind: "events", events: [] });
/** The `[` and `]` around a WATCH_DRAIN reply's entries. */
const DRAIN_REPLY_FRAME_BYTES = 2;
/** "overflow" is the longest batch kind: two bytes more than "events" or "closed". */
const LONGEST_KIND_EXTRA_BYTES = 2;

interface ExportedFdToken {
  readonly ofd: CanonicalOfd;
  readonly rights: bigint;
}

/** Per-dispatcher registry for guest SAB watches and cross-process FD transfers (Phase 5). */
export class WasiExtRegistry {
  private readonly watches = new Map<number, GuestWatchSub>();
  /**
   * Drain groups per opener lane, keyed by its control words. A group lives while it has a watch;
   * a released lane's groups go with it.
   */
  private readonly groupsByLane = new WeakMap<Int32Array, Map<number, DrainGroup>>();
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
    drainGroup: number,
  ): Promise<number> {
    const proc = host.processTable.requireProcess(pid);
    const node = watchedNode(proc.fds.require(fd, FD_RIGHT_READ).ofd);
    const joined = drainGroup === 0 ? undefined : this.groupsByLane.get(laneCtrl)?.get(drainGroup);
    if (drainGroup !== 0 && !joined) {
      throw new VfsErrnoError(Errno.EINVAL, `Unknown drain group ${drainGroup}`);
    }
    const controller = new AbortController();
    const batches = await openNodeWatch(host.engine, node.mountId, node.inode, proc.caller, {
      recursive,
      signal: controller.signal,
    });
    if (this.closed || !host.processTable.isIncarnationAlive(pid, proc.incarnation)) {
      controller.abort();
      throw new VfsErrnoError(Errno.ECANCELED, "Watch owner exited during registration");
    }
    if (joined && this.groupsByLane.get(laneCtrl)?.get(drainGroup) !== joined) {
      controller.abort();
      throw new VfsErrnoError(Errno.EINVAL, `Drain group ${drainGroup} ended during registration`);
    }
    const id = this.nextWatchId++;
    const group = joined ?? this.startGroup(laneCtrl, id);
    group.open++;
    const sub: GuestWatchSub = {
      id,
      pid,
      controller,
      queue: [],
      ctrl: laneCtrl,
      ready: group.ready,
      group,
      closed: false,
      overflowed: false,
      endReported: false,
    };
    this.watches.set(id, sub);
    void pumpWatch(sub, batches);
    return id;
  }

  /** Take the queued events that fit one reply; a remainder re-arms the watch cell. */
  readWatch(pid: number, watchId: number): SerializedGuestWatchBatch {
    const sub = this.watches.get(watchId);
    if (!sub || sub.pid !== pid) {
      throw new VfsErrnoError(Errno.EBADF, `Unknown watch id ${watchId}`);
    }
    // A bare batch is the smallest reply: whatever it cannot carry overflows, so this always takes.
    const { batch } = takeWatchBatch(
      sub,
      READ_REPLY_FRAME_BYTES,
      LANE_PAYLOAD_BYTES,
      LANE_PAYLOAD_BYTES,
    ) as TakenWatchBatch;
    if (watchPending(sub)) {
      wakeWatchWaiters(sub.ctrl);
      return batch;
    }
    sub.ready.delete(sub);
    return batch;
  }

  /**
   * Take the entries of the drain group's ready watches that fit one reply, oldest ready first.
   * Costs O(ready watches); idle watches and other groups' watches are never visited. `more`
   * reports ready watches left for the next drain, so the guest fetches them without waiting for
   * another commit.
   */
  drainWatches(laneCtrl: Int32Array, drainGroup: number): SerializedGuestWatchDrain {
    const entries: SerializedGuestWatchEntry[] = [];
    const ready = this.groupsByLane.get(laneCtrl)?.get(drainGroup)?.ready;
    if (!ready) return { more: false, entries };
    const alone = LANE_PAYLOAD_BYTES - DRAIN_REPLY_FRAME_BYTES;
    let left = alone;
    for (const sub of ready) {
      const separator = entries.length > 0 ? 1 : 0;
      const frame = jsonBytes({ id: sub.id, kind: "events", events: [] });
      const taken = takeWatchBatch(sub, frame, left - separator, alone);
      if (!taken) return { more: true, entries };
      if (taken === NEEDS_READ) {
        // The watch stays ready until the caller's WATCH_READ takes the event.
        left -= frame + separator;
        entries.push({ id: sub.id, kind: NEEDS_READ, events: [] });
        continue;
      }
      left -= taken.bytes + separator;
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

  private startGroup(ctrl: Int32Array, id: number): DrainGroup {
    let groups = this.groupsByLane.get(ctrl);
    if (!groups) {
      groups = new Map();
      this.groupsByLane.set(ctrl, groups);
    }
    const group: DrainGroup = { id, ready: new Set(), open: 0 };
    groups.set(id, group);
    return group;
  }

  private forgetWatch(sub: GuestWatchSub): void {
    sub.closed = true;
    sub.controller.abort();
    this.watches.delete(sub.id);
    sub.ready.delete(sub);
    if (--sub.group.open === 0) this.groupsByLane.get(sub.ctrl)?.delete(sub.group.id);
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
    for (const sub of Array.from(this.watches.values())) this.forgetWatch(sub);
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
  sub.ready.add(sub);
  wakeWatchWaiters(sub.ctrl);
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

/**
 * Take what fits `budget` bytes, `frame` included. Returns undefined, consuming nothing, when it
 * does not fit, and NEEDS_READ when the next event exceeds `alone`, the room it has as the first
 * entry of this kind of reply. An event that even a bare WATCH_READ batch cannot carry is
 * discarded as an overflow, decided from its exact encoded size.
 */
function takeWatchBatch(
  sub: GuestWatchSub,
  frame: number,
  budget: number,
  alone: number,
): TakenWatchBatch | typeof NEEDS_READ | undefined {
  if (frame + LONGEST_KIND_EXTRA_BYTES > budget) return undefined;
  if (sub.overflowed) return overflowWatch(sub, frame);
  if (sub.queue.length > 0) return takeWatchEvents(sub, frame, budget, alone);
  if (!sub.closed) return { batch: { kind: "events", events: [] }, bytes: frame };
  sub.endReported = true;
  return { batch: { kind: "closed", events: [] }, bytes: frame };
}

function overflowWatch(sub: GuestWatchSub, frame: number): TakenWatchBatch {
  sub.overflowed = false;
  sub.queue.length = 0;
  return { batch: { kind: "overflow", events: [] }, bytes: frame + LONGEST_KIND_EXTRA_BYTES };
}

function takeWatchEvents(
  sub: GuestWatchSub,
  frame: number,
  budget: number,
  alone: number,
): TakenWatchBatch | typeof NEEDS_READ | undefined {
  const queue = sub.queue;
  let used = frame;
  let count = 0;
  for (; count < queue.length; count++) {
    const size = jsonBytes(queue[count]) + (count > 0 ? 1 : 0);
    if (count === 0 && READ_REPLY_FRAME_BYTES + size > LANE_PAYLOAD_BYTES) {
      return overflowWatch(sub, frame);
    }
    if (count === 0 && frame + size > alone) return NEEDS_READ;
    if (used + size > budget) break;
    used += size;
  }
  if (count === 0) return undefined;
  return { batch: { kind: "events", events: queue.splice(0, count) }, bytes: used };
}

/** Reply with `value` as JSON and `res`; callers keep it within the lane payload. */
function finishJson(
  host: Phase2DispatchHost,
  value: unknown,
  res: (length: number) => bigint,
): void {
  const encoded = utf8Encoder.encode(JSON.stringify(value));
  host.getPayloadView().set(encoded, 0);
  host.finishOk(res(encoded.byteLength), encoded.byteLength);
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
        Number(req.arg1),
      );
      host.finishOk(BigInt(watchId), 0);
      return true;
    }
    case VfsOpcode.WATCH_READ: {
      finishJson(host, ext.readWatch(pid, Number(req.arg0)), (length) => BigInt(length));
      return true;
    }
    case VfsOpcode.WATCH_DRAIN: {
      const drained = ext.drainWatches(laneCtrl, Number(req.arg0));
      finishJson(host, drained.entries, () => (drained.more ? 1n : 0n));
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

import { Errno, VfsErrnoError } from "../errno.js";
import { FD_RIGHT_READ, type CanonicalOfd } from "../kernel/index.js";
import { decodePathBytes } from "../../core/path-bytes.js";
import { encodeBytePath } from "../bytes.js";
import { openNodeWatch } from "../node-watch.js";
import { WatchChangeKind, type InodeId, type MountId, type WatchBatch } from "../types.js";
import type {
  GuestWatchEvent,
  SerializedGuestWatchBatch,
  SerializedGuestWatchEntry,
} from "./codec.js";
import type { Phase2DispatchHost, Phase2OpRequest } from "./kernel-ops-p2.js";
import { LANE_PAYLOAD_BYTES, StatFlagBit, VfsOpcode, wakeWatchWaiters } from "./lane-layout.js";
import { OfdResourceKind } from "../kernel/ofd.js";
import { WatchBatchKind, WatchDrainKind } from "../../core/watch-batch-kind.js";

const utf8Encoder = new TextEncoder();
/** Unread events one guest watch holds before it reports overflow (the guest then ends it). */
const MAX_QUEUED_WATCH_EVENTS = 128;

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
  readonly context: number;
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
  /** Callback invoked when a watch commits or closes, waking park words and mixed-poll bridges. */
  readonly onNotify?: (ctrl: Int32Array) => void;
  /** A kernel-side end has been returned to the guest at least once. */
  endReported: boolean;
}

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
const NEEDS_READ = WatchDrainKind.READ;

const jsonBytes = (value: unknown) => utf8Encoder.encode(JSON.stringify(value)).byteLength;
/** WATCH_READ replies with one bare batch: `{"kind":"events","events":[…]}`. */
const READ_REPLY_FRAME_BYTES = jsonBytes({ kind: WatchBatchKind.events, events: [] });
/** The `[` and `]` around a WATCH_DRAIN reply's entries. */
const DRAIN_REPLY_FRAME_BYTES = 2;
/** "overflow" is the longest batch kind: two bytes more than "events" or "closed". */
const LONGEST_KIND_EXTRA_BYTES = 2;

/** Per-dispatcher registry for guest SAB watches (Phase 5). */
export class WasiExtRegistry {
  private readonly watches = new Map<number, GuestWatchSub>();
  /**
   * Drain groups per opener lane, keyed by its control words. A group lives while it has a watch;
   * a released lane's groups go with it.
   */
  private readonly groupsByLane = new WeakMap<Int32Array, Map<number, DrainGroup>>();
  private nextWatchId = 1;
  private closed = false;

  constructor(private readonly onWatchNotify?: (ctrl: Int32Array) => void) {}

  /**
   * Register a watch on the node behind `fd`. Registration that loses a race with the process's
   * exit (or dispatcher shutdown) releases its subscription and fails, so no watch outlives
   * its owner.
   */
  async openWatch(
    host: Phase2DispatchHost,
    context: number,
    fd: number,
    recursive: boolean,
    laneCtrl: Int32Array,
    drainGroup: number,
  ): Promise<number> {
    const proc = host.processTable.requireProcess(context);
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
    if (this.closed || !host.processTable.isIncarnationAlive(context, proc.incarnation)) {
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
      context,
      controller,
      queue: [],
      ctrl: laneCtrl,
      ready: group.ready,
      group,
      closed: false,
      overflowed: false,
      endReported: false,
      ...(this.onWatchNotify ? { onNotify: this.onWatchNotify } : {}),
    };
    this.watches.set(id, sub);
    void pumpWatch(sub, batches);
    return id;
  }

  /** Take the queued events that fit one reply; a remainder re-arms the watch cell. */
  readWatch(context: number, watchId: number): SerializedGuestWatchBatch {
    const sub = this.watches.get(watchId);
    if (!sub || sub.context !== context) {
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
      sub.onNotify?.(sub.ctrl);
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
      const frame = jsonBytes({ id: sub.id, kind: WatchBatchKind.events, events: [] });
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

  closeWatch(context: number, watchId: number): void {
    const sub = this.watches.get(watchId);
    if (!sub || sub.context !== context) return;
    this.forgetWatch(sub);
  }

  closeProcessWatches(context: number): void {
    for (const sub of Array.from(this.watches.values())) {
      if (sub.context === context) this.forgetWatch(sub);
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

  async closeAll(): Promise<void> {
    this.closed = true;
    for (const sub of Array.from(this.watches.values())) this.forgetWatch(sub);
  }
}

function watchedNode(ofd: CanonicalOfd): { readonly mountId: MountId; readonly inode: InodeId } {
  if (ofd.resource.kind === OfdResourceKind.VFS) {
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
  sub.onNotify?.(sub.ctrl);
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
    const type =
      ch.kind === WatchChangeKind.MODIFY || ch.kind === WatchChangeKind.METADATA
        ? "change"
        : "rename";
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
  if (!sub.closed) return { batch: { kind: WatchBatchKind.events, events: [] }, bytes: frame };
  sub.endReported = true;
  return { batch: { kind: WatchBatchKind.closed, events: [] }, bytes: frame };
}

function overflowWatch(sub: GuestWatchSub, frame: number): TakenWatchBatch {
  sub.overflowed = false;
  sub.queue.length = 0;
  return {
    batch: { kind: WatchBatchKind.overflow, events: [] },
    bytes: frame + LONGEST_KIND_EXTRA_BYTES,
  };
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
  return { batch: { kind: WatchBatchKind.events, events: queue.splice(0, count) }, bytes: used };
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
  context: number,
  req: Phase2OpRequest,
): Promise<boolean> {
  switch (req.opcode) {
    case VfsOpcode.WATCH_OPEN: {
      const watchId = await ext.openWatch(
        host,
        context,
        Number(req.arg0),
        (req.flags & 1) !== 0,
        laneCtrl,
        Number(req.arg1),
      );
      host.finishOk(BigInt(watchId), 0);
      return true;
    }
    case VfsOpcode.WATCH_READ: {
      finishJson(host, ext.readWatch(context, Number(req.arg0)), (length) => BigInt(length));
      return true;
    }
    case VfsOpcode.WATCH_DRAIN: {
      const drained = ext.drainWatches(laneCtrl, Number(req.arg0));
      finishJson(host, drained.entries, () => (drained.more ? 1n : 0n));
      return true;
    }
    case VfsOpcode.WATCH_CLOSE: {
      ext.closeWatch(context, Number(req.arg0));
      host.finishOk(0n, 0);
      return true;
    }
    case VfsOpcode.BIND_SOCKET_AT: {
      const created = await withSocketDirFd(host, context, Number(req.arg0), (cwd) =>
        host.engine.createSocketNode(req.payload, req.caller, cwd),
      );
      host.finishOk(created.ino, 0);
      return true;
    }
    case VfsOpcode.CONNECT_SOCKET_AT: {
      const resolved = await withSocketDirFd(host, context, Number(req.arg0), (cwd) =>
        host.engine.resolveSocketNode(encodeBytePath(req.payload), req.caller, cwd),
      );
      void (req.flags & StatFlagBit.ROOTED);
      host.finishOk(resolved.ino, 0);
      return true;
    }
    default:
      return false;
  }
}

async function withSocketDirFd<T>(
  host: Phase2DispatchHost,
  context: number,
  dirFd: number,
  fn: (cwd: { readonly mountId: string; readonly dirIno: bigint } | undefined) => Promise<T>,
): Promise<T> {
  if (dirFd < 0) return host.processTable.withCwdRef(context, fn);
  const proc = host.processTable.requireProcess(context);
  const ofd = proc.fds.require(dirFd, FD_RIGHT_READ).ofd;
  const dirRef = extractVfsDirRef(ofd);
  ofd.pinIo();
  try {
    return await fn(dirRef);
  } finally {
    await ofd.unpinIo();
  }
}

function extractVfsDirRef(ofd: CanonicalOfd) {
  if (ofd.resource.kind === OfdResourceKind.VFS) {
    return { mountId: ofd.resource.file.mountId, dirIno: ofd.resource.file.inode };
  }
  throw new VfsErrnoError(Errno.ENOTDIR, "Descriptor is not a directory");
}

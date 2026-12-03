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
/** JSON framing allowance around the events of one WATCH_READ reply. */
const WATCH_REPLY_FRAME_BYTES = 64;

interface GuestWatchEvent {
  readonly type: "change" | "rename";
  readonly id: string;
  readonly name: string | null;
}

interface GuestWatchSub {
  readonly id: number;
  readonly pid: number;
  readonly controller: AbortController;
  readonly queue: GuestWatchEvent[];
  readonly notify: () => void;
  closed: boolean;
  overflowed: boolean;
}

export type SerializedGuestWatchBatch =
  | { readonly kind: "events"; readonly events: readonly GuestWatchEvent[] }
  | { readonly kind: "overflow"; readonly events: readonly [] }
  | { readonly kind: "closed"; readonly events: readonly [] };

/** Per-dispatcher registry for guest SAB watches (Phase 5). */
export class WasiExtRegistry {
  private readonly watches = new Map<number, GuestWatchSub>();
  private nextWatchId = 1;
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
    notifyWatchCell: () => void,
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
    const sub: GuestWatchSub = {
      id,
      pid,
      controller,
      queue: [],
      notify: notifyWatchCell,
      closed: false,
      overflowed: false,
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
    if (sub.overflowed) {
      sub.overflowed = false;
      sub.queue.length = 0;
      return { kind: "overflow", events: [] };
    }
    if (sub.queue.length > 0) {
      const events = takeWatchEvents(sub.queue, budget);
      if (sub.queue.length > 0) sub.notify();
      return { kind: "events", events };
    }
    if (sub.closed) return { kind: "closed", events: [] };
    return { kind: "events", events: [] };
  }

  closeWatch(pid: number, watchId: number): void {
    const sub = this.watches.get(watchId);
    if (!sub || sub.pid !== pid) return;
    sub.closed = true;
    sub.controller.abort();
    this.watches.delete(watchId);
  }

  closeProcessWatches(pid: number): void {
    for (const [id, sub] of Array.from(this.watches.entries())) {
      if (sub.pid !== pid) continue;
      sub.closed = true;
      sub.controller.abort();
      this.watches.delete(id);
    }
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    for (const sub of this.watches.values()) {
      sub.closed = true;
      sub.controller.abort();
    }
    this.watches.clear();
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
      if (enqueueWatchBatch(sub, batch, nextId)) sub.notify();
    }
  } catch {
    // Aborted or unmounted
  } finally {
    // A guest close or process exit already forgot the watch; only a kernel-side end (mount
    // retirement, root expiry) is news the guest must wake for.
    const ended = !sub.closed;
    sub.closed = true;
    if (ended) sub.notify();
  }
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

function takeWatchEvents(queue: GuestWatchEvent[], budget: number): GuestWatchEvent[] {
  let used = WATCH_REPLY_FRAME_BYTES;
  let count = 0;
  while (count < queue.length) {
    const size = utf8Encoder.encode(JSON.stringify(queue[count])).byteLength + 1;
    if (count > 0 && used + size > budget) break;
    used += size;
    count++;
  }
  return queue.splice(0, count);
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
      const watchId = await ext.openWatch(host, pid, Number(req.arg0), (req.flags & 1) !== 0, () =>
        wakeWatchWaiters(laneCtrl),
      );
      host.finishOk(BigInt(watchId), 0);
      return true;
    }
    case VfsOpcode.WATCH_READ: {
      const batch = ext.readWatch(pid, Number(req.arg0), LANE_PAYLOAD_BYTES);
      const encoded = utf8Encoder.encode(JSON.stringify(batch));
      if (encoded.byteLength > LANE_PAYLOAD_BYTES) {
        const overflow = utf8Encoder.encode(JSON.stringify({ kind: "overflow", events: [] }));
        host.getPayloadView().set(overflow, 0);
        host.finishOk(BigInt(overflow.byteLength), overflow.byteLength);
        return true;
      }
      host.getPayloadView().set(encoded, 0);
      host.finishOk(BigInt(encoded.byteLength), encoded.byteLength);
      return true;
    }
    case VfsOpcode.WATCH_CLOSE: {
      ext.closeWatch(pid, Number(req.arg0));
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

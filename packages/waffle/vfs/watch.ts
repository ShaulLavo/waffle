import { joinPathComponents } from "./bytes.js";
import {
  WatchChangeKind,
  type CommitReceipt,
  type FileIdentity,
  type FilesystemDriver,
  type InodeId,
  type MountId,
  type NodeKind,
  type ParentLink,
  type WatchBatch,
  type WatchChange,
} from "./types.js";

const DEFAULT_MAX_QUEUED_BATCHES = 256;
const DEFAULT_MAX_QUEUED_BYTES = 64 * 1024;
const CHANGE_FIXED_BYTES = 64;
const MAX_FANOUT_LINKS = 512;
const EMPTY_PATH = new Uint8Array(0);

export interface WatchSubscriptionOptions {
  readonly mountId: MountId;
  readonly driver: FilesystemDriver;
  readonly rootInode: InodeId;
  /**
   * `"subtree"` (default) reports entries below `rootInode` by root-relative path. `"inode"`
   * follows the `rootInode` identity itself wherever it is linked, with an empty path.
   */
  readonly target?: "subtree" | "inode";
  readonly ownerToken?: symbol;
  readonly recursive: boolean;
  readonly maxQueuedBatches?: number;
  readonly maxQueuedBytes?: number;
  readonly signal?: AbortSignal;
  readonly isCoveredInView?: (inode: InodeId) => boolean;
  readonly onWake?: () => void;
  readonly onDispose?: () => void;
}

interface WatchSubscription {
  readonly id: number;
  readonly mountId: MountId;
  readonly driver: FilesystemDriver;
  readonly rootInode: InodeId;
  readonly inodeTarget: boolean;
  readonly ownerToken: symbol | undefined;
  readonly recursive: boolean;
  readonly maxQueuedBatches: number;
  readonly maxQueuedBytes: number;
  readonly queue: WatchBatch[];
  readonly waiters: Array<(result: IteratorResult<WatchBatch>) => void>;
  readonly isCoveredInView: ((inode: InodeId) => boolean) | undefined;
  readonly onWake: (() => void) | undefined;
  readonly cleanup: () => void;
  queuedBytes: number;
  closed: boolean;
  overflowed: boolean;
}

export interface MutationWatchEvent {
  readonly mountId: MountId;
  readonly driver: FilesystemDriver;
  readonly mutation: bigint;
  readonly kind: WatchChange["kind"];
  readonly entryKind: NodeKind;
  readonly file: FileIdentity;
  readonly inode: InodeId;
  readonly parentInode?: InodeId;
  readonly name?: Uint8Array;
  readonly fromParentInode?: InodeId;
  readonly fromName?: Uint8Array;
  /** Present for rename(exchange): second moved entry (from dst -> src). */
  readonly exchanged?: {
    readonly entryKind: NodeKind;
    readonly file: FileIdentity;
    readonly inode: InodeId;
  };
}

function wakeWatch(sub: WatchSubscription): void {
  try {
    sub.onWake?.();
  } catch {
    // The batch is already available to the watcher.
  }
}

function estimateBatchBytes(batch: WatchBatch): number {
  if (batch.kind !== "changes") return 32;
  let total = 32;
  for (const ch of batch.changes) {
    total += CHANGE_FIXED_BYTES + ch.path.byteLength + (ch.from?.byteLength ?? 0);
  }
  return total;
}

/**
 * Recursive watch router (Spec Section 4.2).
 * Projects committed mutations across every active view (including bind mounts) of the
 * underlying filesystem in strict commit order, with bounded byte & batch queues and
 * lifetime binding to rooted capabilities and mounts.
 */
export class VfsWatchManager {
  private readonly subscriptions = new Map<number, WatchSubscription>();
  /** The newest durable commit emitted per volume driver. */
  private readonly durableEmitted = new WeakMap<FilesystemDriver, bigint>();
  private nextId = 1;

  /** Number of live subscriptions; every close, abort, expiry and mount retirement lowers it. */
  get size(): number {
    return this.subscriptions.size;
  }

  subscribe(options: WatchSubscriptionOptions): {
    readonly id: number;
    readonly iterable: AsyncIterable<WatchBatch>;
    readonly close: () => void;
  } {
    const id = this.nextId++;
    let disposed = false;
    const detachAndNotify = () => {
      if (disposed) return;
      disposed = true;
      options.signal?.removeEventListener("abort", onAbort);
      this.subscriptions.delete(id);
      options.onDispose?.();
    };
    const sub: WatchSubscription = {
      id,
      mountId: options.mountId,
      driver: options.driver,
      rootInode: options.rootInode,
      inodeTarget: options.target === "inode",
      ownerToken: options.ownerToken,
      recursive: options.recursive,
      maxQueuedBatches: options.maxQueuedBatches ?? DEFAULT_MAX_QUEUED_BATCHES,
      maxQueuedBytes: options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES,
      queue: [],
      waiters: [],
      isCoveredInView: options.isCoveredInView,
      onWake: options.onWake,
      cleanup: detachAndNotify,
      queuedBytes: 0,
      closed: false,
      overflowed: false,
    };
    const close = () => this.closeSubscription(sub);
    const onAbort = () => close();

    this.subscriptions.set(id, sub);
    if (options.signal?.aborted) {
      close();
    } else {
      options.signal?.addEventListener("abort", onAbort, { once: true });
    }

    const iterable: AsyncIterable<WatchBatch> = {
      [Symbol.asyncIterator]: () => ({
        next: () => this.nextBatch(sub),
        return: async () => {
          close();
          return { value: undefined, done: true };
        },
      }),
    };
    return { id, iterable, close };
  }

  /**
   * Project and enqueue a committed mutation synchronously within the commit turn.
   * Matches every active watcher viewing the same underlying driver (including bind mounts).
   */
  async emitMutation(event: MutationWatchEvent): Promise<void> {
    if (this.subscriptions.size === 0) return;
    const targets = this.subscriptionsForDriver(event.driver);
    if (targets.length === 0) return;

    // A failed lookup loses a watch event, but the mutation has already applied.
    const snapshot = targets.some((sub) => !sub.inodeTarget)
      ? await this.captureProjectionSnapshot(event).catch(() => ({
          parentLinks: undefined,
          truncated: true,
        }))
      : { parentLinks: undefined, truncated: false };
    for (const sub of targets) {
      if (sub.closed) continue;
      // An identity watch needs no aliases, so a truncated fan-out cannot cost it events.
      if (snapshot.truncated && !sub.inodeTarget) {
        this.pushOverflowGap(sub);
        continue;
      }
      const changes = await this.projectFromSnapshot(sub, event, snapshot).catch(
        (): "overflow" => "overflow",
      );
      if (changes === "overflow") {
        this.pushOverflowGap(sub);
        continue;
      }
      if (changes.length === 0) continue;
      this.pushBatch(sub, { kind: "changes", mutation: event.mutation, changes });
    }
  }

  /**
   * Emit a durable watermark batch to all watchers on a volume's driver. Watermarks only move
   * forward: concurrent syncs can return their receipts out of commit order, and an older one
   * tells a watcher nothing new.
   */
  emitDurableForDriver(driver: FilesystemDriver, receipt: CommitReceipt): void {
    const emitted = this.durableEmitted.get(driver);
    if (emitted !== undefined && receipt.commit < emitted) return;
    this.durableEmitted.set(driver, receipt.commit);
    for (const sub of this.subscriptionsForDriver(driver)) {
      if (sub.closed) continue;
      this.pushBatch(sub, { kind: "durable", receipt });
    }
  }

  /** Queue a terminal gap and retire all watchers bound to `mountId`. */
  invalidateMount(mountId: MountId, reason: "reopened" | "replaced"): void {
    for (const sub of this.subscriptionsForMount(mountId)) {
      this.terminateWithGap(sub, reason);
    }
  }

  /** Queue a terminal gap and retire all watchers belonging to a stale rooted capability. */
  expireOwner(ownerToken: symbol, reason: "reopened" | "replaced"): void {
    for (const sub of Array.from(this.subscriptions.values())) {
      if (sub.ownerToken !== ownerToken) continue;
      this.terminateWithGap(sub, reason);
    }
  }

  /** Close and retire all watchers belonging to a closed rooted capability (no extra gap). */
  closeOwner(ownerToken: symbol): void {
    for (const sub of Array.from(this.subscriptions.values())) {
      if (sub.ownerToken === ownerToken) this.closeSubscription(sub);
    }
  }

  private terminateWithGap(sub: WatchSubscription, reason: "reopened" | "replaced"): void {
    if (sub.closed) return;
    sub.queue.length = 0;
    sub.queuedBytes = 0;
    this.pushBatch(sub, { kind: "gap", reason });
    this.closeSubscription(sub, true);
  }

  private closeSubscription(sub: WatchSubscription, preserveQueue = false): void {
    if (sub.closed) return;
    sub.closed = true;
    if (!preserveQueue) {
      sub.queue.length = 0;
      sub.queuedBytes = 0;
    }
    sub.cleanup();
    while (sub.waiters.length > 0) {
      const resolve = sub.waiters.shift()!;
      resolve({ value: undefined, done: true });
    }
    wakeWatch(sub);
  }

  private subscriptionsForDriver(driver: FilesystemDriver): WatchSubscription[] {
    const out: WatchSubscription[] = [];
    for (const sub of this.subscriptions.values()) {
      if (sub.driver === driver) out.push(sub);
    }
    return out;
  }

  private subscriptionsForMount(mountId: MountId): WatchSubscription[] {
    const out: WatchSubscription[] = [];
    for (const sub of this.subscriptions.values()) {
      if (sub.mountId === mountId) out.push(sub);
    }
    return out;
  }

  private nextBatch(sub: WatchSubscription): Promise<IteratorResult<WatchBatch>> {
    if (sub.queue.length > 0) {
      const batch = sub.queue.shift()!;
      sub.queuedBytes = Math.max(0, sub.queuedBytes - estimateBatchBytes(batch));
      return Promise.resolve({ value: batch, done: false });
    }
    if (sub.closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => {
      sub.waiters.push(resolve);
    });
  }

  private pushOverflowGap(sub: WatchSubscription): void {
    if (sub.closed) return;
    if (sub.waiters.length > 0) {
      const resolve = sub.waiters.shift()!;
      resolve({ value: { kind: "gap", reason: "overflow" }, done: false });
      wakeWatch(sub);
      return;
    }
    if (!sub.overflowed) {
      sub.overflowed = true;
      sub.queue.length = 0;
      const gap: WatchBatch = { kind: "gap", reason: "overflow" };
      sub.queue.push(gap);
      sub.queuedBytes = estimateBatchBytes(gap);
    }
    wakeWatch(sub);
  }

  private pushBatch(sub: WatchSubscription, batch: WatchBatch): void {
    if (sub.closed) return;
    const size = estimateBatchBytes(batch);
    if (batch.kind === "changes" && size > sub.maxQueuedBytes) {
      this.pushOverflowGap(sub);
      return;
    }
    if (sub.waiters.length > 0) {
      const resolve = sub.waiters.shift()!;
      resolve({ value: batch, done: false });
      wakeWatch(sub);
      return;
    }
    if (
      batch.kind !== "gap" &&
      (sub.queue.length >= sub.maxQueuedBatches || sub.queuedBytes + size > sub.maxQueuedBytes)
    ) {
      this.pushOverflowGap(sub);
      return;
    }
    sub.overflowed = false;
    sub.queue.push(batch);
    sub.queuedBytes += size;
    wakeWatch(sub);
  }

  private async captureProjectionSnapshot(event: MutationWatchEvent): Promise<{
    readonly parentLinks: readonly ParentLink[] | undefined;
    readonly truncated: boolean;
  }> {
    if (
      event.kind === WatchChangeKind.RENAME ||
      (event.parentInode !== undefined && event.name !== undefined)
    ) {
      return { parentLinks: undefined, truncated: false };
    }
    const res = await event.driver.getParentLinks(event.inode, MAX_FANOUT_LINKS);
    return { parentLinks: res.links, truncated: res.truncated };
  }

  private async projectFromSnapshot(
    sub: WatchSubscription,
    event: MutationWatchEvent,
    snapshot: { readonly parentLinks: readonly ParentLink[] | undefined },
  ): Promise<WatchChange[] | "overflow"> {
    if (sub.inodeTarget) return projectInode(sub.rootInode, event);
    if (event.inode !== sub.rootInode && sub.isCoveredInView?.(event.inode)) {
      return [];
    }
    if (event.kind === WatchChangeKind.RENAME) {
      return this.projectRename(sub, event);
    }
    if (event.parentInode !== undefined && event.name !== undefined) {
      const rel = await this.relativePathUnderRoot(sub, event.parentInode, event.name);
      if (!rel) return [];
      return [{ kind: event.kind, entryKind: event.entryKind, path: rel, file: event.file }];
    }
    const links = snapshot.parentLinks ?? [];
    const changes: WatchChange[] = [];
    let bytes = 32;
    for (const link of links) {
      const rel = await this.relativePathUnderRoot(sub, link.parent, link.name);
      if (!rel) continue;
      bytes += CHANGE_FIXED_BYTES + rel.byteLength;
      if (bytes > sub.maxQueuedBytes) return "overflow";
      changes.push({ kind: event.kind, entryKind: event.entryKind, path: rel, file: event.file });
    }
    return changes;
  }

  private async projectRename(
    sub: WatchSubscription,
    event: MutationWatchEvent,
  ): Promise<WatchChange[]> {
    const fromPath =
      event.fromParentInode !== undefined && event.fromName !== undefined
        ? await this.relativePathUnderRoot(sub, event.fromParentInode, event.fromName)
        : undefined;
    const toPath =
      event.parentInode !== undefined && event.name !== undefined
        ? await this.relativePathUnderRoot(sub, event.parentInode, event.name)
        : undefined;
    const out: WatchChange[] = [];
    pushRenameTransition(out, fromPath, toPath, event.entryKind, event.file);
    if (event.exchanged) {
      pushRenameTransition(out, toPath, fromPath, event.exchanged.entryKind, event.exchanged.file);
    }
    return out;
  }

  /** Climb directory parent pointers from `parentInode` to `sub.rootInode` without depth cap. */
  private async relativePathUnderRoot(
    sub: WatchSubscription,
    parentInode: InodeId,
    leafName: Uint8Array,
  ): Promise<Uint8Array | undefined> {
    if (!sub.recursive && parentInode !== sub.rootInode) return undefined;
    const parts: Uint8Array[] = [leafName];
    const visited = new Set<InodeId>();
    let cur = parentInode;
    while (!visited.has(cur)) {
      if (cur === sub.rootInode) {
        parts.reverse();
        return joinPathComponents(parts, false);
      }
      if (sub.isCoveredInView?.(cur)) return undefined;
      visited.add(cur);
      const parent = await sub.driver.getDirectoryParent(cur);
      if (!parent) return undefined;
      parts.push(parent.name);
      cur = parent.parent;
    }
    return undefined;
  }
}

/** Changes of one followed identity carry an empty path: the watcher already names the node. */
function projectInode(inode: InodeId, event: MutationWatchEvent): WatchChange[] {
  const out: WatchChange[] = [];
  if (event.inode === inode) {
    out.push({ kind: event.kind, entryKind: event.entryKind, path: EMPTY_PATH, file: event.file });
  }
  const exchanged = event.exchanged;
  if (exchanged?.inode === inode) {
    out.push({
      kind: WatchChangeKind.RENAME,
      entryKind: exchanged.entryKind,
      path: EMPTY_PATH,
      file: exchanged.file,
    });
  }
  return out;
}

function pushRenameTransition(
  out: WatchChange[],
  fromPath: Uint8Array | undefined,
  toPath: Uint8Array | undefined,
  entryKind: NodeKind,
  file: FileIdentity,
): void {
  if (fromPath && toPath) {
    out.push({ kind: WatchChangeKind.RENAME, entryKind, path: toPath, from: fromPath, file });
    return;
  }
  if (fromPath) {
    out.push({ kind: WatchChangeKind.REMOVE, entryKind, path: fromPath, file });
    return;
  }
  if (toPath) {
    out.push({ kind: WatchChangeKind.CREATE, entryKind, path: toPath, file });
  }
}

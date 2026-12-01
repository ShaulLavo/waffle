import { joinPathComponents } from "./bytes.js";
import type {
  CommitReceipt,
  FileIdentity,
  FilesystemDriver,
  InodeId,
  MountId,
  NodeKind,
  WatchBatch,
  WatchChange,
} from "./types.js";

const DEFAULT_MAX_QUEUED_BATCHES = 256;
const MAX_ANCESTRY_DEPTH = 512;

export interface WatchSubscriptionOptions {
  readonly mountId: MountId;
  readonly driver: FilesystemDriver;
  readonly rootInode: InodeId;
  readonly recursive: boolean;
  readonly maxQueuedBatches?: number;
  readonly signal?: AbortSignal;
  readonly onWake?: () => void;
}

interface WatchSubscription {
  readonly id: number;
  readonly mountId: MountId;
  readonly driver: FilesystemDriver;
  readonly rootInode: InodeId;
  readonly recursive: boolean;
  readonly maxQueuedBatches: number;
  readonly queue: WatchBatch[];
  readonly onWake: (() => void) | undefined;
  closed: boolean;
  overflowed: boolean;
  waiter: ((result: IteratorResult<WatchBatch>) => void) | undefined;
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
}

/**
 * Recursive watch router (Spec Section 4.2).
 * Indexes active roots rather than duplicating the namespace; resolves root-relative
 * byte paths at the mutation's linearization point using directory parent pointers
 * and the reverse parent-link index for hardlink aliases.
 */
export class VfsWatchManager {
  private readonly subscriptions = new Map<number, WatchSubscription>();
  private nextId = 1;

  subscribe(options: WatchSubscriptionOptions): {
    readonly id: number;
    readonly iterable: AsyncIterable<WatchBatch>;
    readonly close: () => void;
  } {
    const id = this.nextId++;
    const sub: WatchSubscription = {
      id,
      mountId: options.mountId,
      driver: options.driver,
      rootInode: options.rootInode,
      recursive: options.recursive,
      maxQueuedBatches: options.maxQueuedBatches ?? DEFAULT_MAX_QUEUED_BATCHES,
      queue: [],
      onWake: options.onWake,
      closed: false,
      overflowed: false,
      waiter: undefined,
    };
    this.subscriptions.set(id, sub);

    const close = () => {
      if (sub.closed) return;
      sub.closed = true;
      this.subscriptions.delete(id);
      options.signal?.removeEventListener("abort", close);
      if (sub.waiter) {
        const resolve = sub.waiter;
        sub.waiter = undefined;
        resolve({ value: undefined, done: true });
      }
      sub.onWake?.();
    };

    if (options.signal?.aborted) {
      close();
    } else {
      options.signal?.addEventListener("abort", close, { once: true });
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

  /** Emit a mutation event captured at its linearization point. */
  async emitMutation(event: MutationWatchEvent): Promise<void> {
    if (this.subscriptions.size === 0) return;
    const targets = this.subscriptionsForMount(event.mountId);
    if (targets.length === 0) return;
    for (const sub of targets) {
      if (sub.closed) continue;
      const changes = await this.projectChanges(sub, event);
      if (changes.length === 0) continue;
      this.pushBatch(sub, { kind: "changes", mutation: event.mutation, changes });
    }
  }

  /** Emit a durable watermark batch to all watchers on a volume's mounts. */
  emitDurable(mountId: MountId, receipt: CommitReceipt): void {
    for (const sub of this.subscriptionsForMount(mountId)) {
      if (sub.closed) continue;
      this.pushBatch(sub, { kind: "durable", receipt });
    }
  }

  /** Emit a gap (replaced/reopened) and close affected watchers on a mount or root inode. */
  invalidate(mountId: MountId, reason: "reopened" | "replaced", rootInode?: InodeId): void {
    for (const sub of this.subscriptionsForMount(mountId)) {
      if (sub.closed) continue;
      if (rootInode !== undefined && sub.rootInode !== rootInode) continue;
      this.pushBatch(sub, { kind: "gap", reason });
    }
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
      return Promise.resolve({ value: sub.queue.shift()!, done: false });
    }
    if (sub.closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => {
      sub.waiter = resolve;
    });
  }

  private pushBatch(sub: WatchSubscription, batch: WatchBatch): void {
    if (sub.closed) return;
    if (sub.waiter) {
      const resolve = sub.waiter;
      sub.waiter = undefined;
      resolve({ value: batch, done: false });
      sub.onWake?.();
      return;
    }
    if (sub.queue.length >= sub.maxQueuedBatches) {
      if (!sub.overflowed) {
        sub.overflowed = true;
        sub.queue.length = 0;
        sub.queue.push({ kind: "gap", reason: "overflow" });
      }
      sub.onWake?.();
      return;
    }
    sub.overflowed = false;
    sub.queue.push(batch);
    sub.onWake?.();
  }

  private async projectChanges(
    sub: WatchSubscription,
    event: MutationWatchEvent,
  ): Promise<WatchChange[]> {
    if (event.kind === "rename") {
      return this.projectRename(sub, event);
    }
    if (event.parentInode !== undefined && event.name !== undefined) {
      const rel = await this.relativePathUnderRoot(sub, event.parentInode, event.name);
      if (!rel) return [];
      return [{ kind: event.kind, entryKind: event.entryKind, path: rel, file: event.file }];
    }
    // Inode-scoped edit (e.g., FD write, chmod, truncate): fan out across every in-root alias.
    const links = await event.driver.getParentLinks(event.inode);
    const changes: WatchChange[] = [];
    for (const link of links) {
      const rel = await this.relativePathUnderRoot(sub, link.parent, link.name);
      if (!rel) continue;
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
    if (fromPath && toPath) {
      return [
        {
          kind: "rename",
          entryKind: event.entryKind,
          path: toPath,
          from: fromPath,
          file: event.file,
        },
      ];
    }
    if (fromPath) {
      return [{ kind: "remove", entryKind: event.entryKind, path: fromPath, file: event.file }];
    }
    if (toPath) {
      return [{ kind: "create", entryKind: event.entryKind, path: toPath, file: event.file }];
    }
    return [];
  }

  /** Climb directory parent pointers from `parentInode` to `sub.rootInode` without scanning siblings. */
  private async relativePathUnderRoot(
    sub: WatchSubscription,
    parentInode: InodeId,
    leafName: Uint8Array,
  ): Promise<Uint8Array | undefined> {
    if (!sub.recursive && parentInode !== sub.rootInode) return undefined;
    const parts: Uint8Array[] = [leafName];
    let cur = parentInode;
    for (let depth = 0; depth < MAX_ANCESTRY_DEPTH; depth++) {
      if (cur === sub.rootInode) {
        parts.reverse();
        return joinPathComponents(parts, false);
      }
      const parent = await sub.driver.getDirectoryParent(cur);
      if (!parent) return undefined;
      parts.push(parent.name);
      cur = parent.parent;
    }
    return undefined;
  }
}

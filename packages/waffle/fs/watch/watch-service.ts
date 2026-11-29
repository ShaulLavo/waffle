import { FilesystemError, type WatchDrainEntry } from "../../core/filesystem.js";
import { pathByteLength, pathLogicalUnits } from "../../core/path-bytes.js";
import type { LocalMutationPlan, MemoryBackend } from "../backend.js";
import { captureWatchIndex, indexWatchNode } from "./watch-capture.js";
import { WatchIndex } from "./watch-index.js";
import { WatchRouting } from "./watch-routing.js";
import { WatchSubscriptions, type HeldWatchBatch } from "./watch-subscriptions.js";
import { WATCH_CAPACITY, type WatchRecord } from "./watch-ring.js";
import type { WatchBatch, WatchEvent } from "../watch.js";

const MAX_DRAIN_ITEMS = 128;

export interface HeldWatchDrain {
  readonly entries: readonly WatchDrainEntry[];
  readonly more: boolean;
  readonly hasEvents: boolean;
  release(): void;
  rollback(): void;
}

interface DrainState {
  readonly entries: WatchDrainEntry[];
  readonly held: HeldWatchBatch[];
  events: number;
  items: number;
  more: boolean;
}

/** One live metadata index and pooled event allocator per backend root. */
export class WatchService {
  private readonly index: WatchIndex;
  private readonly subscriptions: WatchSubscriptions;
  private cursor = 0;
  private incomplete = false;
  private directories = 0;
  constructor(private readonly backend: MemoryBackend) {
    this.index = new WatchIndex(backend.watchAccount);
    this.subscriptions = new WatchSubscriptions(backend.watchAccount, this.index);
    backend.installWatchObserver(this);
  }
  resources() {
    return {
      ...this.index.resources(),
      ...this.subscriptions.resources(),
      incomplete: this.incomplete,
    };
  }
  open(owner: number, handle: number, recursive: boolean, cancelled: () => boolean): number {
    return this.backend.shared.mutate(undefined, cancelled, () =>
      this.register(owner, handle, recursive, cancelled),
    );
  }
  private register(
    owner: number,
    handle: number,
    recursive: boolean,
    cancelled: () => boolean,
  ): number {
    try {
      if (cancelled()) throw new FilesystemError(11);
      const node = this.backend.fs.nodeForHandle(handle);
      if (!this.backend.fs.hasNode(node)) throw new FilesystemError(44);
      if (!this.subscriptions.size) {
        this.incomplete = false;
        captureWatchIndex(this.backend, this.index, cancelled);
        this.cursor = this.backend.shared.watch.sequence;
      }
      this.drain();
      if (cancelled()) throw new FilesystemError(11);
      if (this.incomplete || this.cursor === Number.MAX_SAFE_INTEGER)
        throw new FilesystemError(6, "watch metadata incomplete");
      const root = this.backend.ensureIdentity(node).id;
      if (cancelled()) throw new FilesystemError(11);
      this.access(root);
      const id = this.subscriptions.open(owner, root, recursive);
      if (this.index.metadata(root).directory) this.directories++;
      this.backend.shared.watch.retain();
      if (!cancelled()) return id;
      this.close(owner, id);
      throw new FilesystemError(11);
    } catch (error) {
      if (cancelled()) throw new FilesystemError(11);
      throw error;
    } finally {
      if (!this.subscriptions.size) this.index.clear();
    }
  }
  private access(id: bigint): void {
    const metadata = this.index.metadata(id);
    const required = metadata.directory ? 0o500 : 0o400;
    if ((metadata.mode & required) !== required) throw new FilesystemError(2);
  }
  readHeld(owner: number, id: number): HeldWatchBatch {
    return this.backend.shared.mutate(undefined, undefined, () => {
      const root = this.subscriptions.root(owner, id);
      this.drain();
      if (!this.incomplete && !this.subscriptions.overflowed(owner, id)) this.access(root);
      return this.subscriptions.batch(owner, id);
    });
  }
  read(owner: number, id: number): WatchBatch {
    const held = this.readHeld(owner, id);
    try {
      return held.batch;
    } finally {
      held.release();
    }
  }
  drainHeld(owner: number): HeldWatchDrain {
    return this.backend.shared.mutate(undefined, undefined, () => this.collectDrain(owner));
  }
  private collectDrain(owner: number): HeldWatchDrain {
    this.drain();
    const state: DrainState = { entries: [], held: [], events: 0, items: 0, more: false };
    try {
      this.subscriptions.forReady(owner, (id) => this.collectDrainWatch(owner, id, state));
    } catch (error) {
      for (let i = state.held.length - 1; i >= 0; i--) state.held[i]!.rollback();
      throw error;
    }
    return this.finishDrain(state);
  }
  private collectDrainWatch(owner: number, id: number, state: DrainState): boolean {
    const denied = this.drainAccess(owner, id);
    if (denied !== undefined) {
      if (state.entries.length > 0 && state.items + 1 > MAX_DRAIN_ITEMS) {
        state.more = true;
        return false;
      }
      state.items++;
      state.entries.push({ id, errno: denied });
      return true;
    }
    const overflowed = this.subscriptions.overflowed(owner, id);
    const queued = overflowed ? 0 : this.subscriptions.queuedCount(owner, id);
    if (!overflowed && queued === 0) return true;
    const cost = overflowed ? 1 : queued;
    if (state.entries.length > 0 && state.items + cost > MAX_DRAIN_ITEMS) {
      state.more = true;
      return false;
    }
    const item = this.subscriptions.batch(owner, id, state.held.length > 0);
    if (!item) {
      state.more = true;
      return false;
    }
    if (item.batch.kind === "events" && !item.batch.events.length) {
      item.release();
      return true;
    }
    if (item.batch.events.length) {
      state.events += item.batch.events.length;
      state.items += item.batch.events.length;
      state.held.push(item);
    } else {
      state.items++;
      item.release();
    }
    state.entries.push({ id, batch: item.batch });
    return true;
  }
  private drainAccess(owner: number, id: number): number | undefined {
    if (this.incomplete || this.subscriptions.overflowed(owner, id)) return undefined;
    try {
      this.access(this.subscriptions.root(owner, id));
      return undefined;
    } catch (error) {
      if (error instanceof FilesystemError) return error.errno;
      throw error;
    }
  }
  private finishDrain(state: DrainState): HeldWatchDrain {
    let settled = false;
    const settle = (rollback: boolean) => {
      if (settled) return;
      settled = true;
      if (rollback) {
        for (let i = state.held.length - 1; i >= 0; i--) state.held[i]!.rollback();
      } else {
        for (const item of state.held) item.release();
      }
    };
    return {
      entries: state.entries,
      more: state.more,
      hasEvents: state.events > 0,
      release: () => settle(false),
      rollback: () => settle(true),
    };
  }
  close(owner: number, id: number): void {
    let directory = false;
    try {
      directory = this.index.metadata(this.subscriptions.root(owner, id)).directory;
    } catch (error) {
      if (!(error instanceof FilesystemError) || error.errno !== 8) throw error;
    }
    if (!this.subscriptions.close(owner, id)) return;
    if (directory) this.directories--;
    this.backend.shared.watch.release();
    if (!this.subscriptions.size) this.index.clear();
  }
  closeOwner(owner: number): void {
    const count = this.subscriptions.closeOwner(owner);
    for (let at = 0; at < count; at++) this.backend.shared.watch.release();
    if (!this.subscriptions.size) {
      this.index.clear();
      this.directories = 0;
      return;
    }
    this.directories = 0;
    this.subscriptions.forEach((peer, id) => {
      if (this.index.metadata(this.subscriptions.root(peer, id)).directory) this.directories++;
    });
  }
  private overflow(): void {
    this.incomplete = true;
    this.subscriptions.forEach((owner, id) => this.subscriptions.overflow(owner, id));
  }
  private drain(): void {
    if (this.incomplete || !this.subscriptions.size) return;
    const sequence = this.backend.shared.watch.sequence;
    if (sequence === this.cursor && sequence !== Number.MAX_SAFE_INTEGER) return;
    let control: { release(): void } | undefined;
    try {
      control = this.backend.watchAccount.reserveControl(WATCH_CAPACITY * (2048 + 64));
      const records = this.backend.shared.watch.read(this.cursor);
      if (!records) return this.overflow();
      this.cursor = sequence;
      for (const record of records) this.accept(record);
    } catch {
      this.overflow();
    } finally {
      control?.release();
    }
  }

  beforeMutation(): void {
    this.drain();
  }
  committed(plan: LocalMutationPlan): void {
    if (!this.subscriptions.size) return;
    try {
      if (!this.incomplete) this.applyPlan(plan);
    } catch {
      this.overflow();
    }
    this.backend.shared.watch.effects(plan.changes);
    this.cursor = this.backend.shared.watch.sequence;
    if (this.cursor === Number.MAX_SAFE_INTEGER) this.overflow();
  }
  private applyPlan(plan: LocalMutationPlan): void {
    this.restoreEntries(plan);
    for (const effect of plan.changes) this.effect(effect);
    this.collectEntries(plan);
  }
  private namespace(plan: LocalMutationPlan) {
    const action = plan.action;
    if (action.kind === "namespace") return action.plan;
    if (action.kind === "writeFile") return action.namespace.plan;
    return undefined;
  }
  private restoreEntries(plan: LocalMutationPlan): void {
    for (const edge of this.namespace(plan)?.edges ?? []) {
      const parent = this.backend.ensureIdentity(edge.parent).id;
      if (!this.index.has(parent)) indexWatchNode(this.backend, this.index, edge.parent);
      if (edge.after && !this.index.has(this.backend.ensureIdentity(edge.after).id))
        indexWatchNode(this.backend, this.index, edge.after);
    }
  }
  private collectEntries(plan: LocalMutationPlan): void {
    for (const edge of this.namespace(plan)?.edges ?? [])
      if (edge.before) this.index.collect(this.backend.ensureIdentity(edge.before).id);
  }
  private effect(effect: LocalMutationPlan["changes"][number]): void {
    if (effect.kind === "inode")
      return this.accept({
        kind: "inode",
        file: effect.file.id,
        mode: effect.mode,
        directory: effect.nodeKind === "directory",
      });
    if (effect.kind === "entry")
      return this.accept({
        kind: "entry",
        parent: effect.parent.id,
        before: effect.before?.id ?? 0n,
        after: effect.after?.id ?? 0n,
        name: effect.name,
      });
    if (effect.kind === "metadata")
      return this.accept({ kind: "metadata", file: effect.file.id, mode: effect.mode });
    this.accept({ kind: "change", file: effect.file.id });
  }
  private accept(record: WatchRecord): void {
    if (this.incomplete) return;
    if (record.kind === "overflow") return this.overflow();
    if (record.kind === "inode") {
      this.index.upsert(record.file, record.mode, record.directory);
      return;
    }
    if (record.kind === "entry") {
      this.deliver(record.parent, "rename", record.name, record.after || record.before);
      this.target(record.before, "rename");
      if (record.after !== record.before) this.target(record.after, "rename");
      if (record.before) this.index.unlink(record.parent, record.name);
      if (record.after) this.index.link(record.parent, record.after, record.name);
      return;
    }
    if (!this.index.has(record.file)) return;
    if (record.kind === "metadata") {
      const directory = this.index.metadata(record.file).directory;
      this.index.upsert(record.file, record.mode, directory);
      const required = directory ? 0o500 : 0o400;
      const inaccessible = (record.mode & required) !== required;
      this.subscriptions.forRoot(record.file, (owner, id) =>
        this.subscriptions.setInaccessible(owner, id, inaccessible),
      );
    }
    this.deliver(record.file, "change");
  }
  private target(file: bigint, type: WatchEvent["type"]): void {
    if (!file || !this.index.has(file)) return;
    this.subscriptions.forRoot(file, (owner, id) =>
      this.subscriptions.enqueue(owner, id, { type, id: file, name: null }),
    );
  }
  private deliver(file: bigint, type: WatchEvent["type"], suffix?: string, changed = file): void {
    if (!this.index.has(file)) return;
    if (suffix === undefined) this.target(file, type);
    if (!this.directories) return;
    const routes = new WatchRouting(this.backend.watchAccount);
    try {
      routes.push(file, "");
      for (let current = routes.pop(); current; current = routes.pop()) {
        this.deliverRoute(routes, current, type, suffix, changed);
      }
    } finally {
      routes.close();
    }
  }
  private deliverRoute(
    routes: WatchRouting,
    current: { id: bigint; path: string },
    type: WatchEvent["type"],
    suffix: string | undefined,
    changed: bigint,
  ): void {
    let path = current.path;
    if (suffix !== undefined) path = path ? `${path}/${suffix}` : suffix;
    if (pathLogicalUnits(path) > 4096 || pathByteLength(path) > 12288)
      throw new FilesystemError(6, "watch path bound exceeded");
    this.route(current.id, path, type, changed, suffix !== undefined || !!current.path);
    this.ancestors(routes, current.id, current.path);
  }
  private ancestors(routes: WatchRouting, id: bigint, path: string): void {
    this.index.forEachParent(id, (parent, name) => {
      if ((this.index.metadata(parent).mode & 0o500) !== 0o500) return;
      routes.push(parent, path ? `${name}/${path}` : name);
    });
  }
  private route(
    root: bigint,
    path: string,
    type: WatchEvent["type"],
    changed: bigint,
    report: boolean,
  ): void {
    if (!report) return;
    this.subscriptions.forRoot(root, (owner, id) => {
      if (!this.index.metadata(root).directory) return;
      if (!this.subscriptions.recursive(owner, id) && path.includes("/")) return;
      this.subscriptions.enqueue(owner, id, { type, id: changed, name: path || null });
    });
  }
}

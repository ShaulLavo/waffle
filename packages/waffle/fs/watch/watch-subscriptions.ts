import { FilesystemError } from "../../core/filesystem.js";
import { RootWatchAccount } from "./watch-account.js";
import { WatchArena, type WatchGrowth } from "./watch-arena.js";
import { WatchIdIndex, watchId, setWatchId } from "./watch-id-index.js";
import { WatchIndex } from "./watch-index.js";
import { WatchNames, type WatchNameReservation } from "./watch-names.js";
import { WATCH_CAPACITY } from "./watch-ring.js";
import type { WatchBatch, WatchEvent } from "../watch.js";

const WIDTH = 56;
const EVENT = 32;
const HEAD = 20;
const TAIL = 24;
const COUNT = 28;
const READY_NEXT = 48;
const READY_PREV = 52;
const OVERFLOW = 2;
const READY = 4;
const INACCESSIBLE = 8;
const RETIRED = 16;
const NULL_NAME = 0xffffffff;
export interface HeldWatchBatch {
  readonly batch: WatchBatch;
  readonly needsSettlement?: true;
  release(): void;
  rollback(): void;
}

export class WatchSubscriptions {
  private readonly records: WatchArena;
  private readonly ids: WatchIdIndex;
  private readonly owners: WatchIdIndex;
  private readonly readyOwners: WatchIdIndex;
  private readonly events: WatchArena;
  private readonly names: WatchNames;
  private tail = 0;
  private free = 0;
  private eventTail = 0;
  private freeEvent = 0;
  private serial = 0;
  private count = 0;
  private active = 0;
  private queued = 0;
  constructor(
    private readonly account: RootWatchAccount,
    private readonly index: WatchIndex,
  ) {
    this.records = new WatchArena(account);
    this.ids = new WatchIdIndex(account);
    this.owners = new WatchIdIndex(account);
    this.readyOwners = new WatchIdIndex(account);
    this.events = new WatchArena(account, "events");
    this.names = new WatchNames(account, 12288, "events");
  }
  get size(): number {
    return this.active;
  }
  resources() {
    return {
      subscriptions: this.active,
      queuedEvents: this.queued,
      subscriptionCapacityBytes: this.records.capacity,
      subscriptionBuckets: this.ids.resources().buckets,
      ownerBuckets: this.owners.resources().buckets,
      eventCapacityBytes: this.events.capacity,
      ...this.names.resources(),
    };
  }
  private slot(id: number): number {
    return typeof id === "number" && Number.isSafeInteger(id) && id > 0
      ? this.ids.get(BigInt(id))
      : 0;
  }
  private at(owner: number, id: number): number {
    const slot = this.slot(id);
    if (!slot || this.records.view.getUint32((slot - 1) * WIDTH + 8, true) !== owner)
      throw new FilesystemError(8);
    return (slot - 1) * WIDTH;
  }
  open(owner: number, root: bigint, recursive: boolean): number {
    if (this.serial === Number.MAX_SAFE_INTEGER)
      throw new FilesystemError(6, "watch identifiers exhausted");
    const slot = this.free || this.tail + 1;
    const record = this.records.stage(slot * WIDTH);
    let lookup: WatchGrowth | undefined;
    let owners: WatchGrowth | undefined;
    let readyOwners: WatchGrowth | undefined;
    try {
      lookup = this.ids.stage();
      if (!this.owners.get(BigInt(owner))) {
        owners = this.owners.stage();
        readyOwners = this.readyOwners.stage();
      }
      this.index.pin(root);
      record.commit();
      lookup.commit();
      owners?.commit();
      readyOwners?.commit();
    } catch (error) {
      record.cancel();
      lookup?.cancel();
      owners?.cancel();
      readyOwners?.cancel();
      throw error;
    }
    const at = (slot - 1) * WIDTH;
    const view = this.records.view;
    if (this.free) this.free = view.getUint32(at + 8, true);
    else this.tail++;
    this.records.bytes.fill(0, at, at + WIDTH);
    const id = ++this.serial;
    view.setFloat64(at, id, true);
    view.setUint32(at + 8, owner, true);
    view.setUint32(at + 12, this.index.slot(root), true);
    view.setUint32(at + 16, Number(recursive), true);
    this.attach(slot, root, owner);
    this.ids.add(BigInt(id), slot);
    this.count++;
    this.active++;
    return id;
  }
  private attach(slot: number, root: bigint, owner: number): void {
    const at = (slot - 1) * WIDTH;
    const ownerKey = BigInt(owner);
    const ownerHead = this.owners.get(ownerKey);
    const rootHead = this.index.watchHead(root);
    this.records.view.setUint32(at + 32, ownerHead, true);
    this.records.view.setUint32(at + 40, rootHead, true);
    if (ownerHead) {
      this.records.view.setUint32((ownerHead - 1) * WIDTH + 36, slot, true);
      this.owners.set(ownerKey, slot);
    } else {
      this.owners.add(ownerKey, slot);
      this.readyOwners.add(ownerKey, 0);
    }
    if (rootHead) this.records.view.setUint32((rootHead - 1) * WIDTH + 44, slot, true);
    this.index.setWatchHead(root, slot);
  }
  private markReady(slot: number, owner: number): void {
    const at = (slot - 1) * WIDTH;
    const view = this.records.view;
    const flags = view.getUint32(at + 16, true);
    if (flags & READY) return;
    view.setUint32(at + 16, flags | READY, true);
    const ownerKey = BigInt(owner);
    const head = this.readyOwners.get(ownerKey);
    if (!head) {
      view.setUint32(at + READY_NEXT, slot, true);
      view.setUint32(at + READY_PREV, slot, true);
      this.readyOwners.set(ownerKey, slot);
      return;
    }
    const headAt = (head - 1) * WIDTH;
    const tail = view.getUint32(headAt + READY_PREV, true);
    view.setUint32(at + READY_NEXT, head, true);
    view.setUint32(at + READY_PREV, tail, true);
    view.setUint32((tail - 1) * WIDTH + READY_NEXT, slot, true);
    view.setUint32(headAt + READY_PREV, slot, true);
  }
  private unmarkReady(slot: number, owner: number): void {
    const at = (slot - 1) * WIDTH;
    const view = this.records.view;
    const flags = view.getUint32(at + 16, true);
    if (!(flags & READY)) return;
    view.setUint32(at + 16, flags & ~READY, true);
    const next = view.getUint32(at + READY_NEXT, true);
    const previous = view.getUint32(at + READY_PREV, true);
    const ownerKey = BigInt(owner);
    if (next === slot) {
      this.readyOwners.set(ownerKey, 0);
    } else {
      view.setUint32((previous - 1) * WIDTH + READY_NEXT, next, true);
      view.setUint32((next - 1) * WIDTH + READY_PREV, previous, true);
      if (this.readyOwners.get(ownerKey) === slot) this.readyOwners.set(ownerKey, next);
    }
    view.setUint32(at + READY_NEXT, 0, true);
    view.setUint32(at + READY_PREV, 0, true);
  }
  setInaccessible(owner: number, id: number, inaccessible: boolean): void {
    const at = this.at(owner, id);
    const slot = at / WIDTH + 1;
    const view = this.records.view;
    const flags = view.getUint32(at + 16, true);
    if (inaccessible) {
      view.setUint32(at + 16, flags | INACCESSIBLE, true);
      this.markReady(slot, owner);
      return;
    }
    if (!(flags & INACCESSIBLE)) return;
    view.setUint32(at + 16, flags & ~INACCESSIBLE, true);
    if (!(flags & OVERFLOW) && !view.getUint32(at + COUNT, true)) this.unmarkReady(slot, owner);
  }
  forReady(owner: number, visit: (id: number) => boolean | void): void {
    const ownerKey = BigInt(owner);
    const start = this.readyOwners.get(ownerKey);
    if (!start) return;
    const last = this.records.view.getUint32((start - 1) * WIDTH + READY_PREV, true);
    let slot = start;
    while (slot) {
      const at = (slot - 1) * WIDTH;
      const done = slot === last;
      const next = this.records.view.getUint32(at + READY_NEXT, true);
      const keepGoing = visit(this.records.view.getFloat64(at, true));
      if (keepGoing === false) return;
      if (this.records.view.getUint32(at + 16, true) & READY && next !== slot) {
        this.readyOwners.set(ownerKey, next);
      }
      if (done) return;
      slot = next;
    }
  }
  queuedCount(owner: number, id: number): number {
    const at = this.at(owner, id);
    if (this.records.view.getUint32(at + 16, true) & OVERFLOW) return 0;
    return this.records.view.getUint32(at + COUNT, true);
  }
  root(owner: number, id: number): bigint {
    const at = this.at(owner, id);
    return this.index.id(this.records.view.getUint32(at + 12, true));
  }
  recursive(owner: number, id: number): boolean {
    const at = this.at(owner, id);
    return !!(this.records.view.getUint32(at + 16, true) & 1);
  }
  forRoot(root: bigint, visit: (owner: number, id: number) => void): void {
    for (
      let slot = this.index.watchHead(root);
      slot;
      slot = this.records.view.getUint32((slot - 1) * WIDTH + 40, true)
    ) {
      const at = (slot - 1) * WIDTH;
      visit(this.records.view.getUint32(at + 8, true), this.records.view.getFloat64(at, true));
    }
  }
  forEach(visit: (owner: number, id: number) => void): void {
    for (let slot = 1; slot <= this.tail; slot++) {
      const at = (slot - 1) * WIDTH;
      const id = this.records.view.getFloat64(at, true);
      if (id && !(this.records.view.getUint32(at + 16, true) & RETIRED))
        visit(this.records.view.getUint32(at + 8, true), id);
    }
  }
  overflowed(owner: number, id: number): boolean {
    const at = this.at(owner, id);
    return !!(this.records.view.getUint32(at + 16, true) & OVERFLOW);
  }
  retired(owner: number, id: number): boolean {
    return !!(this.records.view.getUint32(this.at(owner, id) + 16, true) & RETIRED);
  }
  activeRoot(owner: number, id: number): bigint | undefined {
    if (this.slot(id) && !this.retired(owner, id)) return this.root(owner, id);
  }
  retire(owner: number, id: number): void {
    const at = this.at(owner, id);
    this.detachRoot(at, this.root(owner, id));
    this.records.view.setUint32(at + 16, RETIRED | OVERFLOW | READY, true);
    if (!this.active && !this.queued) this.resetEvents();
  }
  enqueue(owner: number, id: number, event: WatchEvent): void {
    const at = this.at(owner, id);
    if (this.records.view.getUint32(at + 16, true) & OVERFLOW) return;
    if (this.contains(at, event)) return;
    if (this.records.view.getUint32(at + COUNT, true) >= WATCH_CAPACITY)
      return this.overflow(owner, id);
    try {
      this.append(at, event);
      this.markReady(at / WIDTH + 1, owner);
    } catch (error) {
      if (!(error instanceof FilesystemError) || (error.errno !== 6 && error.errno !== 48))
        throw error;
      this.overflow(owner, id);
    }
  }
  private contains(at: number, event: WatchEvent): boolean {
    const type = event.type === "change" ? 1 : 2;
    const low = event.id & ((1n << 64n) - 1n);
    const high = event.id >> 64n;
    for (
      let slot = this.records.view.getUint32(at + HEAD, true);
      slot;
      slot = this.events.view.getUint32((slot - 1) * EVENT + 24, true)
    ) {
      const at = (slot - 1) * EVENT;
      const view = this.events.view;
      if (
        view.getUint32(at + 16, true) !== type ||
        view.getBigUint64(at, true) !== low ||
        view.getBigUint64(at + 8, true) !== high
      )
        continue;
      const length = view.getUint32(at + 20, true);
      if (
        length === NULL_NAME
          ? event.name === null
          : this.names.read(view.getUint32(at + 28, true), length) === event.name
      )
        return true;
    }
    return false;
  }

  private append(at: number, event: WatchEvent): void {
    const slot = this.freeEvent || this.eventTail + 1;
    const growth = this.events.stage(slot * EVENT);
    let name: WatchNameReservation | undefined;
    try {
      if (event.name !== null) name = this.names.stage(event.name);
      growth.commit();
      const offset = name?.commit() ?? 0;
      this.insertEvent(at, slot, event, offset, name?.length ?? NULL_NAME);
    } catch (error) {
      growth.cancel();
      name?.cancel();
      throw error;
    }
  }
  private insertEvent(
    watch: number,
    slot: number,
    event: WatchEvent,
    name: number,
    length: number,
  ): void {
    const at = (slot - 1) * EVENT;
    const view = this.events.view;
    if (this.freeEvent) this.freeEvent = view.getUint32(at + 24, true);
    else this.eventTail++;
    setWatchId(view, at, event.id);
    view.setUint32(at + 16, event.type === "change" ? 1 : 2, true);
    view.setUint32(at + 20, length, true);
    view.setUint32(at + 24, 0, true);
    view.setUint32(at + 28, name, true);
    const previous = this.records.view.getUint32(watch + TAIL, true);
    if (previous) view.setUint32((previous - 1) * EVENT + 24, slot, true);
    else this.records.view.setUint32(watch + HEAD, slot, true);
    this.records.view.setUint32(watch + TAIL, slot, true);
    this.records.view.setUint32(
      watch + COUNT,
      this.records.view.getUint32(watch + COUNT, true) + 1,
      true,
    );
    this.queued++;
  }
  private event(slot: number): WatchEvent {
    const at = (slot - 1) * EVENT;
    const view = this.events.view;
    const length = view.getUint32(at + 20, true);
    return {
      type: view.getUint32(at + 16, true) === 1 ? "change" : "rename",
      id: watchId(view, at),
      name: length === NULL_NAME ? null : this.names.read(view.getUint32(at + 28, true), length),
    };
  }
  batch(owner: number, id: number): HeldWatchBatch;
  batch(owner: number, id: number, deferOnBudget: boolean): HeldWatchBatch | undefined;
  batch(owner: number, id: number, deferOnBudget = false): HeldWatchBatch | undefined {
    const at = this.at(owner, id);
    const flags = this.records.view.getUint32(at + 16, true);
    if (flags & RETIRED) return this.retiredBatch(owner, id, at, flags);
    if (flags & OVERFLOW)
      return { batch: { kind: "overflow", events: [] }, release() {}, rollback() {} };
    const first = this.records.view.getUint32(at + HEAD, true);
    if (!first) return { batch: { kind: "events", events: [] }, release() {}, rollback() {} };
    let units = 128;
    for (let slot = first; slot; slot = this.events.view.getUint32((slot - 1) * EVENT + 24, true)) {
      const length = this.events.view.getUint32((slot - 1) * EVENT + 20, true);
      units += 64 + (length === NULL_NAME ? 0 : length * 2);
    }
    let control: { release(): void };
    try {
      control = this.account.reserveControl(units);
    } catch (error) {
      if (!(error instanceof FilesystemError) || error.errno !== 6) throw error;
      if (deferOnBudget) return undefined;
      this.overflow(owner, id);
      return { batch: { kind: "overflow", events: [] }, release() {}, rollback() {} };
    }
    const events: WatchEvent[] = [];
    try {
      for (let slot = first; slot; slot = this.events.view.getUint32((slot - 1) * EVENT + 24, true))
        events.push(this.event(slot));
    } catch (error) {
      control.release();
      throw error;
    }
    const last = this.records.view.getUint32(at + TAIL, true);
    const count = this.records.view.getUint32(at + COUNT, true);
    this.records.view.setUint32(at + HEAD, 0, true);
    this.records.view.setUint32(at + TAIL, 0, true);
    this.records.view.setUint32(at + COUNT, 0, true);
    if (!(this.records.view.getUint32(at + 16, true) & (OVERFLOW | INACCESSIBLE)))
      this.unmarkReady(at / WIDTH + 1, owner);
    let held = true;
    const settle = (rollback: boolean) => {
      if (!held) return;
      held = false;
      control.release();
      if (rollback && this.restore(owner, id, first, last, count)) return;
      this.releaseEvents(first);
      if (!this.active && !this.queued) this.resetEvents();
    };
    return {
      batch: { kind: "events", events },
      needsSettlement: true,
      release: () => settle(false),
      rollback: () => settle(true),
    };
  }
  private retiredBatch(owner: number, id: number, at: number, flags: number): HeldWatchBatch {
    if (!(flags & OVERFLOW))
      return { batch: { kind: "closed", events: [] }, release() {}, rollback() {} };
    const slot = at / WIDTH + 1;
    this.records.view.setUint32(at + 16, RETIRED | READY, true);
    this.unmarkReady(slot, owner);
    let pending = true;
    return {
      batch: { kind: "overflow", events: [] },
      needsSettlement: true,
      release: () => {
        pending = false;
      },
      rollback: () => {
        if (!pending || this.slot(id) !== slot) return;
        pending = false;
        this.records.view.setUint32(at + 16, RETIRED | OVERFLOW, true);
        this.markReady(slot, owner);
      },
    };
  }
  private restore(owner: number, id: number, first: number, last: number, count: number): boolean {
    if (!this.slot(id)) return false;
    const at = this.at(owner, id);
    const current = this.records.view.getUint32(at + COUNT, true);
    if (this.records.view.getUint32(at + 16, true) & (OVERFLOW | RETIRED)) return false;
    if (current + count > WATCH_CAPACITY) {
      this.overflow(owner, id);
      return false;
    }
    this.events.view.setUint32(
      (last - 1) * EVENT + 24,
      this.records.view.getUint32(at + HEAD, true),
      true,
    );
    this.records.view.setUint32(at + HEAD, first, true);
    if (!current) this.records.view.setUint32(at + TAIL, last, true);
    this.records.view.setUint32(at + COUNT, current + count, true);
    this.markReady(at / WIDTH + 1, owner);
    return true;
  }

  private releaseEvents(first: number): void {
    for (let slot = first; slot;) {
      const at = (slot - 1) * EVENT;
      const view = this.events.view;
      const next = view.getUint32(at + 24, true);
      const length = view.getUint32(at + 20, true);
      if (length !== NULL_NAME) this.names.release(view.getUint32(at + 28, true), length);
      view.setUint32(at + 24, this.freeEvent, true);
      this.freeEvent = slot;
      this.queued--;
      slot = next;
    }
  }
  overflow(owner: number, id: number): void {
    const at = this.at(owner, id);
    this.releaseEvents(this.records.view.getUint32(at + HEAD, true));
    this.records.view.setUint32(at + HEAD, 0, true);
    this.records.view.setUint32(at + TAIL, 0, true);
    this.records.view.setUint32(at + COUNT, 0, true);
    this.records.view.setUint32(
      at + 16,
      this.records.view.getUint32(at + 16, true) | OVERFLOW,
      true,
    );
    this.markReady(at / WIDTH + 1, owner);
  }
  close(owner: number, id: number): boolean {
    if (!this.slot(id)) return false;
    const at = this.at(owner, id);
    const slot = at / WIDTH + 1;
    if (!this.retired(owner, id)) {
      this.releaseEvents(this.records.view.getUint32(at + HEAD, true));
      this.detachRoot(at, this.root(owner, id));
    }
    this.detachOwner(slot, owner);
    this.ids.delete(BigInt(id));
    this.records.bytes.fill(0, at, at + WIDTH);
    this.records.view.setUint32(at + 8, this.free, true);
    this.free = slot;
    this.count--;
    if (!this.count) {
      this.records.close();
      this.ids.close();
      this.owners.close();
      this.readyOwners.close();
      this.tail = this.free = 0;
    }
    if (!this.active && !this.queued) this.resetEvents();
    return true;
  }
  private detachOwner(slot: number, owner: number): void {
    this.unmarkReady(slot, owner);
    const at = (slot - 1) * WIDTH;
    const ownerNext = this.records.view.getUint32(at + 32, true);
    const ownerPrevious = this.records.view.getUint32(at + 36, true);
    if (ownerPrevious)
      this.records.view.setUint32((ownerPrevious - 1) * WIDTH + 32, ownerNext, true);
    else if (ownerNext) this.owners.set(BigInt(owner), ownerNext);
    else {
      this.owners.delete(BigInt(owner));
      this.readyOwners.delete(BigInt(owner));
    }
    if (ownerNext) this.records.view.setUint32((ownerNext - 1) * WIDTH + 36, ownerPrevious, true);
  }
  private detachRoot(at: number, root: bigint): void {
    const rootNext = this.records.view.getUint32(at + 40, true);
    const rootPrevious = this.records.view.getUint32(at + 44, true);
    if (rootPrevious) this.records.view.setUint32((rootPrevious - 1) * WIDTH + 40, rootNext, true);
    else this.index.setWatchHead(root, rootNext);
    if (rootNext) this.records.view.setUint32((rootNext - 1) * WIDTH + 44, rootPrevious, true);
    this.index.unpin(root);
    this.active--;
  }
  closeOwner(owner: number, close = (id: number) => this.close(owner, id)): number {
    let removed = 0;
    for (;;) {
      const slot = this.owners.get(BigInt(owner));
      if (!slot) return removed;
      close(this.records.view.getFloat64((slot - 1) * WIDTH, true));
      removed++;
    }
  }
  private resetEvents(): void {
    this.events.close();
    this.names.close();
    this.eventTail = this.freeEvent = 0;
  }
  dispose(): void {
    if (this.queued) throw new Error("watch batches still retained");
    this.records.close();
    this.ids.close();
    this.owners.close();
    this.readyOwners.close();
    this.events.close();
    this.names.close();
  }
}

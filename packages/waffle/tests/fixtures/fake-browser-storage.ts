/**
 * In-realm stand-ins for the browser storage a workspace needs: IndexedDB (transactions run one
 * at a time and roll back on abort) and Web Locks (with `ifAvailable` and abortable waits).
 * The fixture records native BroadcastChannel subscriptions and closes any left at teardown.
 */
type Key = number | string | readonly Key[];
interface Entry {
  readonly key: Key;
  readonly value: unknown;
}
type StoreData = Map<string, Entry>;

function keyRank(key: Key): number {
  if (typeof key === "number") return 0;
  if (typeof key === "string") return 1;
  return 2;
}

function compareArrays(a: readonly Key[], b: readonly Key[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = compareKeys(a[i]!, b[i]!);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

/** IndexedDB key order: numbers, then strings, then arrays compared element-wise. */
function compareKeys(a: Key, b: Key): number {
  const rank = keyRank(a) - keyRank(b);
  if (rank !== 0) return rank;
  if (Array.isArray(a)) return compareArrays(a, b as readonly Key[]);
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

class FakeKeyRange {
  constructor(
    readonly lower: Key,
    readonly upper: Key,
  ) {}
  static bound(lower: Key, upper: Key): FakeKeyRange {
    return new FakeKeyRange(lower, upper);
  }
  includes(key: Key): boolean {
    return compareKeys(this.lower, key) <= 0 && compareKeys(key, this.upper) <= 0;
  }
}

class FakeRequest<T = unknown> {
  result!: T;
  error: DOMException | null = null;
  transaction: { abort(): void } | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onblocked: (() => void) | null = null;
  onupgradeneeded: (() => void) | null = null;
}

class FakeStore {
  constructor(
    private readonly tx: FakeTransaction,
    private readonly data: StoreData,
  ) {}
  get(key: Key): FakeRequest {
    return this.tx.request(() => structuredClone(this.data.get(JSON.stringify(key))?.value));
  }
  getAll(query?: Key | FakeKeyRange): FakeRequest {
    const range =
      query === undefined || query instanceof FakeKeyRange ? query : new FakeKeyRange(query, query);
    return this.tx.request(() => this.matching(range).map((entry) => structuredClone(entry.value)));
  }
  getAllKeys(range?: FakeKeyRange): FakeRequest {
    return this.tx.request(() => this.matching(range).map((entry) => entry.key));
  }
  put(value: unknown, key: Key): FakeRequest {
    return this.tx.request(() => {
      this.data.set(JSON.stringify(key), { key, value: structuredClone(value) });
      return key;
    });
  }
  delete(query: Key | FakeKeyRange): FakeRequest {
    const range = query instanceof FakeKeyRange ? query : new FakeKeyRange(query, query);
    return this.tx.request(() => {
      for (const entry of this.matching(range)) this.data.delete(JSON.stringify(entry.key));
    });
  }
  private matching(range: FakeKeyRange | undefined): Entry[] {
    const entries = Array.from(this.data.values()).filter(
      (entry) => !range || range.includes(entry.key),
    );
    return entries.sort((a, b) => compareKeys(a.key, b.key));
  }
}

/** Transactions run one at a time per database and roll back every store on abort. */
class FakeTransaction {
  error: DOMException | null = null;
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private readonly ops: (() => void)[] = [];
  private aborted = false;
  /** The abort records no `error`, as a browser may report one. */
  private errorless = false;
  private finished = false;

  constructor(private readonly db: FakeDatabase) {
    db.enqueue(() => this.run());
  }
  objectStore(name: string): FakeStore {
    return new FakeStore(this, this.db.stores.get(name)!);
  }
  request<T>(op: () => T): FakeRequest<T> {
    const request = new FakeRequest<T>();
    this.ops.push(() => {
      request.result = op();
      request.onsuccess?.();
    });
    return request;
  }
  abort(): void {
    if (this.finished) throw new DOMException("Transaction finished", "InvalidStateError");
    this.aborted = true;
  }
  /** `abort()`, leaving `error` null through `onabort`. */
  abortWithoutError(): void {
    this.abort();
    this.errorless = true;
  }
  private async run(): Promise<void> {
    const snapshot = new Map(Array.from(this.db.stores, ([name, data]) => [name, new Map(data)]));
    while (this.ops.length > 0 && !this.aborted) {
      await Promise.resolve();
      this.runOp(this.ops.shift()!);
    }
    this.finished = true;
    if (!this.aborted) {
      this.oncomplete?.();
      return;
    }
    for (const [name, data] of snapshot) this.db.stores.set(name, data);
    if (!this.errorless) this.error ??= new DOMException("Transaction aborted", "AbortError");
    this.onabort?.();
  }
  private runOp(op: () => void): void {
    try {
      op();
    } catch {
      this.aborted = true;
    }
  }
}

class FakeDatabase {
  readonly stores = new Map<string, StoreData>();
  readonly objectStoreNames = { contains: (name: string): boolean => this.stores.has(name) };
  private queue: Promise<void> = Promise.resolve();
  createObjectStore(name: string): void {
    this.stores.set(name, new Map());
  }
  transaction(_name: string): FakeTransaction {
    return new FakeTransaction(this);
  }
  enqueue(work: () => Promise<void>): void {
    this.queue = this.queue.then(work);
  }
  close(): void {}
  row(store: string, key: Key): unknown {
    return this.stores.get(store)?.get(JSON.stringify(key))?.value;
  }
}

export class FakeIndexedDb {
  readonly databases = new Map<string, FakeDatabase>();
  readonly opened: string[] = [];
  /** Optional test hook to intercept `deleteDatabase` (stall, block, or fail before calling `finish`). */
  onDelete?: (
    name: string,
    request: {
      error: DOMException | null;
      readonly onblocked: (() => void) | null;
      readonly onerror: (() => void) | null;
    },
    finish: () => void,
  ) => void;
  open(name: string): FakeRequest<FakeDatabase> {
    this.opened.push(name);
    const request = new FakeRequest<FakeDatabase>();
    setTimeout(() => this.finishOpen(name, request), 0);
    return request;
  }
  deleteDatabase(name: string): FakeRequest {
    const request = new FakeRequest();
    const finish = (): void => {
      this.databases.delete(name);
      request.onsuccess?.();
    };
    if (this.onDelete) {
      const hook = this.onDelete;
      setTimeout(() => hook(name, request, finish), 0);
      return request;
    }
    setTimeout(finish, 0);
    return request;
  }
  private finishOpen(name: string, request: FakeRequest<FakeDatabase>): void {
    const existing = this.databases.get(name);
    if (existing) {
      request.result = existing;
      request.onsuccess?.();
      return;
    }
    let aborted = false;
    request.result = new FakeDatabase();
    request.transaction = { abort: () => (aborted = true) };
    request.onupgradeneeded?.();
    if (aborted) {
      request.error = new DOMException("Upgrade aborted", "AbortError");
      request.onerror?.();
      return;
    }
    this.databases.set(name, request.result);
    request.onsuccess?.();
  }
}

export class FakeLocks {
  readonly requested: string[] = [];
  /** Names of queued exclusive requests their signal abandoned before they were granted. */
  readonly abandoned: string[] = [];
  private readonly queueWatchers = new Map<string, (() => void)[]>();
  /** How many times `query()` ran. */
  queries = 0;
  private readonly queues = new Map<string, (() => void)[]>();
  /** Shared holders per lock name, while their callbacks run. */
  private readonly shared = new Map<string, number>();
  private readonly onFree = new Map<string, (() => void)[]>();
  request(
    name: string,
    options: {
      readonly mode?: "exclusive" | "shared";
      readonly ifAvailable?: boolean;
      readonly signal?: AbortSignal;
    },
    callback: (lock: { readonly name: string } | null) => unknown,
  ): Promise<unknown> {
    this.requested.push(name);
    const waiters = this.queues.get(name);
    if (options.mode === "shared" && options.ifAvailable) {
      if (waiters) return Promise.resolve().then(() => callback(null));
      return this.holdShared(name, callback);
    }
    if ((waiters || this.shared.has(name)) && options.ifAvailable) {
      return Promise.resolve().then(() => callback(null));
    }
    if (options.signal?.aborted) return Promise.reject(options.signal.reason);
    return new Promise((resolve, reject) => {
      const grant = (): void => {
        options.signal?.removeEventListener("abort", abandon);
        void Promise.resolve()
          .then(() => callback({ name }))
          .finally(() => this.release(name))
          .then(resolve, reject);
      };
      // An aborted waiting request leaves the queue and rejects with the signal's reason.
      const abandon = (): void => {
        const queue = this.queues.get(name) ?? [];
        const index = queue.indexOf(grant);
        if (index >= 0) {
          queue.splice(index, 1);
          this.abandoned.push(name);
        }
        reject(options.signal?.reason);
      };
      if (waiters) {
        options.signal?.addEventListener("abort", abandon, { once: true });
        waiters.push(grant);
        for (const notify of this.queueWatchers.get(name) ?? []) notify();
        this.queueWatchers.delete(name);
        return;
      }
      this.queues.set(name, []);
      grant();
    });
  }
  held(name: string): boolean {
    return this.queues.has(name);
  }
  /** Requests waiting behind the holder of `name`. */
  waiting(name: string): number {
    return this.queues.get(name)?.length ?? 0;
  }
  /** Resolves once nobody holds `name`, exclusively or shared: at once when it is free. */
  whenFree(name: string): Promise<void> {
    if (!this.queues.has(name) && !this.shared.has(name)) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.onFree.set(name, (this.onFree.get(name) ?? []).concat(resolve));
    return promise;
  }
  /** Resolves once an exclusive request for `name` waits in its queue behind the holder. */
  whenQueued(name: string): Promise<void> {
    if (this.queues.get(name)?.length) return Promise.resolve();
    const queued = Promise.withResolvers<void>();
    this.queueWatchers.set(name, (this.queueWatchers.get(name) ?? []).concat(queued.resolve));
    return queued.promise;
  }
  /** Like `LockManager.query`: each held lock with its mode. */
  async query(): Promise<{
    readonly held: readonly { readonly name: string; readonly mode: LockMode }[];
  }> {
    this.queries += 1;
    const held = (mode: LockMode) => (name: string) => ({ name, mode });
    return {
      held: Array.from(this.queues.keys(), held("exclusive")).concat(
        Array.from(this.shared.keys(), held("shared")),
      ),
    };
  }
  private holdShared(
    name: string,
    callback: (lock: { readonly name: string }) => unknown,
  ): Promise<unknown> {
    this.shared.set(name, (this.shared.get(name) ?? 0) + 1);
    return Promise.resolve()
      .then(() => callback({ name }))
      .finally(() => {
        const left = (this.shared.get(name) ?? 1) - 1;
        if (left > 0) this.shared.set(name, left);
        else this.shared.delete(name);
        this.notifyIfFree(name);
      });
  }
  private release(name: string): void {
    const next = this.queues.get(name)?.shift();
    if (next) return next();
    this.queues.delete(name);
    this.notifyIfFree(name);
  }
  private notifyIfFree(name: string): void {
    if (this.queues.has(name) || this.shared.has(name)) return;
    this.onFree.get(name)?.forEach((notify) => notify());
    this.onFree.delete(name);
  }
}

function observeChannels() {
  const channels = new Map<string, Set<BroadcastChannel>>();
  const prototype = BroadcastChannel.prototype;
  const { addEventListener, close } = prototype;
  const ownAdd = Object.getOwnPropertyDescriptor(prototype, "addEventListener");
  prototype.addEventListener = function (
    this: BroadcastChannel,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) {
    addEventListener.call(this, type, listener, options);
    if (type !== "message") return;
    const peers = channels.get(this.name) ?? new Set();
    peers.add(this);
    channels.set(this.name, peers);
  };
  prototype.close = function (this: BroadcastChannel) {
    close.call(this);
    channels.get(this.name)?.delete(this);
  };
  return {
    channels,
    restore() {
      if (ownAdd) Object.defineProperty(prototype, "addEventListener", ownAdd);
      else Reflect.deleteProperty(prototype, "addEventListener");
      prototype.close = close;
      for (const peers of channels.values()) for (const peer of peers) close.call(peer);
    },
  };
}

const globals = ["indexedDB", "IDBKeyRange", "navigator"] as const;

function install(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

export interface FakeBrowserStorage {
  readonly idb: FakeIndexedDb;
  readonly locks: FakeLocks;
  /** Open BroadcastChannels with a message subscription, by name. */
  readonly channels: ReadonlyMap<string, ReadonlySet<unknown>>;
  setPersisted(persisted: boolean | undefined): void;
  restore(): void;
}

export function installFakeBrowserStorage(): FakeBrowserStorage {
  const saved = new Map(
    Array.from(globals, (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  const idb = new FakeIndexedDb();
  const locks = new FakeLocks();
  const { channels, restore: restoreChannels } = observeChannels();
  install("indexedDB", idb);
  install("IDBKeyRange", FakeKeyRange);
  const setPersisted = (persisted: boolean | undefined): void => {
    const storage = persisted === undefined ? undefined : { persisted: async () => persisted };
    install("navigator", { locks, storage });
  };
  setPersisted(undefined);
  return {
    idb,
    locks,
    channels,
    setPersisted,
    restore() {
      restoreChannels();
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

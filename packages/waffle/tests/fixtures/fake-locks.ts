/**
 * An in-memory Web Locks manager for Bun, which has none. Exclusive mode only. It models what
 * the lifetime-lock proof depends on: FIFO queues, `ifAvailable`, `steal`, `signal`, `query()`
 * with client ids, and a client's exit, which drops its queued requests and releases its holds.
 * Grants run their callback in a microtask, as a browser runs them in a later task.
 */
interface Entry {
  readonly name: string;
  readonly client: string;
  readonly callback: (lock: Lock | null) => unknown;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

interface Options {
  readonly ifAvailable?: boolean;
  readonly steal?: boolean;
  readonly signal?: AbortSignal;
}

const abortError = (message: string) => new DOMException(message, "AbortError");

export class FakeLocks {
  private readonly held = new Map<string, Entry>();
  private readonly queues = new Map<string, Entry[]>();
  private readonly exited = new Set<string>();
  /** Requests the manager rejects, as a browser may refuse one. */
  refuse: (name: string) => boolean = () => false;
  /** Runs once, at the next `query()`, before its snapshot is taken. */
  beforeSnapshot: (() => Promise<void>) | undefined;
  /** `query()` calls so far. */
  queries = 0;
  /** How many of the next `query()` calls reject, as a browser may reject one. */
  queryFailures = 0;
  /** Client id given to requests made now; see `as`. */
  private client = "page";

  /** Runs `run` with its lock requests made by `client`, as another Worker would. */
  as<T>(client: string, run: () => T): T {
    const previous = this.client;
    this.client = client;
    try {
      return run();
    } finally {
      this.client = previous;
    }
  }

  request(
    name: string,
    options: Options | ((lock: Lock | null) => unknown),
    callback?: (lock: Lock | null) => unknown,
  ): Promise<unknown> {
    const opts = typeof options === "function" ? {} : options;
    const run = typeof options === "function" ? options : callback!;
    const client = this.client;
    return new Promise((resolve, reject) => {
      const entry: Entry = { name, client, callback: run, resolve, reject };
      if (this.exited.has(client)) return;
      if (this.refuse(name)) return reject(new DOMException("refused", "InvalidStateError"));
      if (opts.signal?.aborted) return reject(abortError("aborted"));
      if (opts.steal) return this.steal(entry);
      const free = !this.held.has(name) && !this.queue(name).length;
      if (free) return this.grant(entry);
      if (opts.ifAvailable) return this.settle(entry, null);
      this.queue(name).push(entry);
      opts.signal?.addEventListener("abort", () => this.withdraw(entry), { once: true });
    });
  }

  async query(): Promise<LockManagerSnapshot> {
    this.queries++;
    if (this.queryFailures > 0) {
      this.queryFailures--;
      throw new DOMException("query refused", "InvalidStateError");
    }
    const before = this.beforeSnapshot;
    this.beforeSnapshot = undefined;
    await before?.();
    const info = (entry: Entry): LockInfo => ({
      name: entry.name,
      mode: "exclusive",
      clientId: entry.client,
    });
    const pending = Array.from(this.queues.values()).flat().map(info);
    return { held: Array.from(this.held.values(), info), pending };
  }

  /** The client's thread ended: its queued requests vanish and its holds are released. */
  exit(client: string): void {
    this.exited.add(client);
    for (const [name, queue] of this.queues)
      this.queues.set(
        name,
        queue.filter((entry) => entry.client !== client),
      );
    for (const [name, entry] of Array.from(this.held))
      if (entry.client === client) this.release(name, entry);
  }

  /** Every client but the one making requests now exits, as at the end of a test. */
  exitOthers(): void {
    const clients = new Set(
      Array.from(this.queues.values())
        .flat()
        .concat(Array.from(this.held.values()))
        .map((entry) => entry.client),
    );
    clients.delete(this.client);
    for (const client of clients) this.exit(client);
  }

  /** Names `client` holds or has queued on. */
  names(client: string): string[] {
    const all = Array.from(this.queues.values()).flat().concat(Array.from(this.held.values()));
    return all.filter((entry) => entry.client === client).map((entry) => entry.name);
  }

  /** The client holding `name` now, if any. */
  holder(name: string): string | undefined {
    return this.held.get(name)?.client;
  }

  /** Locks `client` holds and requests it has queued, across every name. */
  entries(client: string): number {
    const all = Array.from(this.queues.values()).flat().concat(Array.from(this.held.values()));
    return all.filter((entry) => entry.client === client).length;
  }

  /** The clients queued on `name` now, in order. */
  queued(name: string): string[] {
    return this.queue(name).map((entry) => entry.client);
  }

  private queue(name: string): Entry[] {
    let queue = this.queues.get(name);
    if (!queue) this.queues.set(name, (queue = []));
    return queue;
  }

  private steal(entry: Entry): void {
    const holder = this.held.get(entry.name);
    if (holder) {
      this.held.delete(entry.name);
      holder.reject(abortError("lock stolen"));
    }
    this.grant(entry);
  }

  private withdraw(entry: Entry): void {
    const queue = this.queue(entry.name);
    const index = queue.indexOf(entry);
    if (index < 0) return;
    queue.splice(index, 1);
    entry.reject(abortError("aborted"));
  }

  private grant(entry: Entry): void {
    this.held.set(entry.name, entry);
    queueMicrotask(() => {
      if (this.held.get(entry.name) !== entry) return;
      this.settle(entry, { name: entry.name, mode: "exclusive" } as Lock);
    });
  }

  /** Runs the callback and releases the lock once its result settles. */
  private settle(entry: Entry, lock: Lock | null): void {
    let result: unknown;
    try {
      result = entry.callback(lock);
    } catch (error) {
      if (lock) this.release(entry.name, entry);
      entry.reject(error);
      return;
    }
    Promise.resolve(result).then(
      (value) => {
        if (lock) this.release(entry.name, entry);
        entry.resolve(value);
      },
      (error: unknown) => {
        if (lock) this.release(entry.name, entry);
        entry.reject(error);
      },
    );
  }

  private release(name: string, entry: Entry): void {
    if (this.held.get(name) !== entry) return;
    this.held.delete(name);
    const next = this.queue(name).shift();
    if (next) this.grant(next);
  }
}

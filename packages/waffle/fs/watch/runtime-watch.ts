import { normalize } from "../../core/path.js";
import { FilesystemError, type WatchBatch, type WatchEvent } from "../../core/filesystem.js";
import type { FilesystemWatch } from "../watch.js";
import type { PathStat, SharedFilesystemState } from "../../browser/shared-fs.js";

/** @public Reason to refresh the watched path after an incomplete or broad notification. */
export type WatchResyncReason =
  | "initial"
  | "overflow"
  | "reconnected"
  | "target-replaced"
  | "ancestor-changed"
  | "broad-invalidation";

/** @public An attributed change within the watched path. */
export interface FilesystemWatchEvent {
  readonly type: "change" | "rename";
  readonly id: bigint;
  /** Relative to the watched path. */
  readonly name: string;
}

export interface FilesystemWatchOptions {
  /** Defaults to true. */
  readonly recursive?: boolean;
  readonly resyncOnFirstOpen?: boolean;
  readonly onEvents: (events: readonly FilesystemWatchEvent[]) => void | Promise<void>;
  readonly onResync: (reason: WatchResyncReason) => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
  readonly onTerminal?: (error: Error) => void;
  readonly backoffMs?: readonly number[];
  readonly signal?: AbortSignal;
}

/** @public Options for replacing a live watch subscription. */
export interface WatchRebindOptions {
  /** Defaults to true. */
  readonly reconcile?: boolean;
  /** Cancels the barrier. The watcher reconnects if it already closed the old subscription. */
  readonly signal?: AbortSignal;
}

export interface FilesystemWatchHandle {
  /** Resolves when the first subscription and target inode are available. */
  readonly ready: Promise<void>;
  /** Joins the old subscription and registers a new one before resolving. */
  rebind(options?: WatchRebindOptions): Promise<void>;
  /** Stops future delivery. Rejects if service closure cannot be confirmed. */
  dispose(): Promise<void>;
}

interface WatchHost {
  open(): Promise<FilesystemWatch>;
  stat(path: string): Promise<PathStat | undefined>;
}

interface Rebind {
  readonly reconcile: boolean;
  readonly signal?: AbortSignal;
  readonly completion: ReturnType<typeof Promise.withResolvers<void>>;
  readonly onAbort: () => void;
}

type Recovery = "reconnected" | "overflow";

const defaultBackoff = [100, 250, 500, 1000, 2000];
export const noWatchCallbacks: FilesystemWatchOptions = { onEvents() {}, onResync() {} };

function aborted(): DOMException {
  return new DOMException("Filesystem watch stopped", "AbortError");
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

export class RuntimeFilesystemWatches {
  private readonly watchers = new Set<RootedWatch>();
  private readonly waiters = new Set<() => void>();
  private state: SharedFilesystemState;
  private terminal?: Error;
  constructor(
    private readonly host: WatchHost,
    state: SharedFilesystemState,
  ) {
    this.state = state;
    this.stateChanged(state);
  }

  stateChanged(state: SharedFilesystemState): void {
    this.state = state;
    for (const wake of this.waiters) wake();
    if (state.status === "failed" || state.status === "disposed") {
      void this.stop(state.error ?? new Error("Filesystem is disposed")).catch(() => {});
    }
  }

  async waitReady(signal: AbortSignal): Promise<void> {
    while (this.state.status !== "ready" && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.waiters.delete(wake);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        this.waiters.add(wake);
        signal.addEventListener("abort", wake, { once: true });
      });
    }
  }

  watch(path: string, options: FilesystemWatchOptions): FilesystemWatchHandle {
    const watcher = new RootedWatch(this.host, (signal) => this.waitReady(signal), path, options);
    this.watchers.add(watcher);
    if (this.terminal) watcher.stop(this.terminal);
    watcher.start();
    const forget = () => this.watchers.delete(watcher);
    void watcher.settled.then(forget, forget);
    return watcher.handle;
  }

  async stop(error: Error): Promise<void> {
    this.terminal ??= error;
    const watches = Array.from(this.watchers);
    for (const watch of watches) watch.stop(this.terminal);
    // The runtime joins the loops here and retires the service afterward. The watch
    // handle keeps its own close result, including a missing acknowledgement.
    await Promise.allSettled(watches.map((watch) => watch.settled));
  }
}

class RootedWatch {
  readonly handle: FilesystemWatchHandle;
  readonly settled: Promise<void>;
  private readonly finish = Promise.withResolvers<void>();
  private readonly first = Promise.withResolvers<void>();
  private readonly path: string;
  private readonly prefix: string;
  private readonly backoff: readonly number[];
  private readonly rebinds: Rebind[] = [];
  private activeRebind?: Rebind;
  private cycle?: AbortController;
  private subscription?: FilesystemWatch;
  private stopped?: { readonly reason: unknown; readonly terminal?: Error };
  private ownerStopped = false;
  private closeWait?: AbortController;
  private delivering = false;
  private wakeDelivery?: () => void;
  private opened = false;
  private inode?: number;
  private backoffIndex = 0;
  private recovery?: Recovery;
  private pendingResync?: WatchResyncReason;

  constructor(
    private readonly host: WatchHost,
    private readonly waitReady: (signal: AbortSignal) => Promise<void>,
    path: string,
    private readonly options: FilesystemWatchOptions,
  ) {
    this.path = normalize(path);
    this.prefix = this.path === "/" ? "" : this.path.slice(1) + "/";
    this.backoff = options.backoffMs?.length ? Array.from(options.backoffMs) : defaultBackoff;
    this.settled = this.finish.promise;
    this.handle = Object.freeze({
      ready: this.first.promise,
      rebind: (options?: WatchRebindOptions) => this.rebind(options),
      dispose: () => {
        this.stop();
        return this.settled;
      },
    });
    void this.first.promise.catch(() => {});
  }

  start(): void {
    const signal = this.options.signal;
    if (signal?.aborted) this.abort();
    if (!this.stopped) signal?.addEventListener("abort", this.abort, { once: true });
    void this.run().then(this.finish.resolve, this.finish.reject);
  }

  private readonly abort = () => this.stop(undefined, this.options.signal?.reason);

  stop(terminal?: Error, reason: unknown = terminal ?? aborted()): void {
    if (terminal) {
      this.ownerStopped = true;
      this.closeWait?.abort();
    }
    if (this.stopped) return;
    this.stopped = { reason, terminal };
    this.first.reject(reason);
    this.activeRebind?.completion.reject(reason);
    for (const request of this.rebinds.splice(0)) {
      request.signal?.removeEventListener("abort", request.onAbort);
      request.completion.reject(reason);
    }
    this.interrupt();
  }

  private interrupt(): void {
    this.cycle?.abort();
    if (this.subscription && !this.stopped) this.recovery ??= "reconnected";
    this.subscription?.stopReads();
  }

  private rebind(options: WatchRebindOptions = {}): Promise<void> {
    if (this.stopped) return Promise.reject(this.stopped.reason);
    const { signal } = options;
    if (signal?.aborted) return Promise.reject(signal.reason);
    const completion = Promise.withResolvers<void>();
    const request: Rebind = {
      reconcile: options.reconcile !== false,
      signal,
      completion,
      onAbort: () => {
        completion.reject(signal?.reason);
        const queued = this.rebinds.indexOf(request);
        if (queued !== -1) this.rebinds.splice(queued, 1);
        if (this.activeRebind === request) this.interrupt();
      },
    };
    this.rebinds.push(request);
    signal?.addEventListener("abort", request.onAbort, { once: true });
    if (!this.activeRebind) this.interrupt();
    return completion.promise;
  }

  private nextRebind(): Rebind | undefined {
    if (this.activeRebind?.signal?.aborted) this.completeRebind();
    return (this.activeRebind ??= this.rebinds.shift());
  }

  private completeRebind(): void {
    const request = this.activeRebind;
    if (!request) return;
    this.activeRebind = undefined;
    request.signal?.removeEventListener("abort", request.onAbort);
    request.completion.resolve();
  }

  private async run(): Promise<void> {
    let retry = false;
    try {
      while (!this.stopped) {
        const previous = this.activeRebind;
        const request = this.nextRebind();
        const fresh = request !== previous && request !== undefined;
        const cycle = (this.cycle = new AbortController());
        if (retry && !fresh) await pause(this.nextDelay(), cycle.signal);
        if (cycle.signal.aborted) continue;
        const ended = await this.runSubscription(cycle.signal, request);
        if (ended) this.recovery = ended;
        if (this.rebinds.length && !this.activeRebind) continue;
        retry = !!ended || (!!request && this.activeRebind === request);
      }
    } catch (error) {
      const failure =
        error instanceof Error ? error : new Error("Filesystem watch failed", { cause: error });
      this.stop(failure);
      throw error;
    } finally {
      this.options.signal?.removeEventListener("abort", this.abort);
      this.completeRebind();
      const terminal = this.stopped?.terminal;
      if (terminal) this.notify(() => this.options.onTerminal?.(terminal));
    }
  }

  private nextDelay(): number {
    const index = Math.min(this.backoffIndex, this.backoff.length - 1);
    this.backoffIndex = index + 1;
    return this.backoff[index]!;
  }

  private async runSubscription(
    signal: AbortSignal,
    request: Rebind | undefined,
  ): Promise<Recovery | undefined> {
    try {
      await this.waitReady(signal);
      if (signal.aborted) return;
      this.subscription = await this.host.open();
      if (signal.aborted) return;
      this.inode = (await this.host.stat(this.path))?.ino;
      if (signal.aborted) return;
      const firstBatch = await this.subscription.read();
      if (signal.aborted) return;
      if (firstBatch.kind !== "events") return recoveryReason(firstBatch);

      this.pendingResync ??= this.reconcileOnOpen(request);
      this.opened = true;
      this.recovery = undefined;
      this.first.resolve();
      this.completeRebind();
      if (this.rebinds.length) return;
      if (this.pendingResync) {
        await this.callback(signal, () => {
          const reason = this.pendingResync;
          this.pendingResync = undefined;
          if (reason) return this.options.onResync(reason);
        });
      }
      if (signal.aborted) return;
      if (this.rebinds.length) return;
      return await this.listen(this.subscription, firstBatch, signal);
    } catch (error) {
      if (signal.aborted) return;
      this.notify(() => this.options.onError?.(error));
      return this.recovery ?? "reconnected";
    } finally {
      await this.closeSubscription();
    }
  }

  private async closeSubscription(): Promise<void> {
    const subscription = this.subscription;
    this.subscription = undefined;
    while (subscription) {
      try {
        await subscription.close();
        return;
      } catch (error) {
        if (this.ownerStopped || !transientClose(error)) throw error;
        this.notify(() => this.options.onError?.(error));
        if (this.ownerStopped) throw error;
        await this.pauseCloseRetry();
        if (this.ownerStopped) throw error;
      }
    }
  }

  private async pauseCloseRetry(): Promise<void> {
    const waiting = (this.closeWait = new AbortController());
    await pause(this.nextDelay(), waiting.signal);
    this.closeWait = undefined;
  }

  private async listen(
    subscription: FilesystemWatch,
    firstBatch: Extract<WatchBatch, { kind: "events" }>,
    signal: AbortSignal,
  ): Promise<Recovery | undefined> {
    let delivered = false;
    let batch: WatchBatch = firstBatch;
    while (!signal.aborted) {
      if (batch.kind === "closed" && delivered) this.backoffIndex = 0;
      if (batch.kind !== "events") return recoveryReason(batch);
      await this.deliver(batch.events, signal);
      delivered ||= batch.events.length > 0;
      if (signal.aborted) return;
      batch = await subscription.next();
    }
  }

  private reconcileOnOpen(request: Rebind | undefined): WatchResyncReason | undefined {
    if (request) return request.reconcile ? "reconnected" : undefined;
    if (this.opened) return this.recovery;
    if (this.options.resyncOnFirstOpen) return "initial";
  }

  private async deliver(events: readonly WatchEvent[], signal: AbortSignal): Promise<void> {
    let attributed: FilesystemWatchEvent[] = [];
    for (const event of events) {
      if (signal.aborted) return;
      const name = event.name;
      const reason = this.invalidation(name);
      if (reason) {
        await this.deliverEvents(attributed, signal);
        attributed = [];
        if (signal.aborted) return;
        await this.reconcile(reason, signal);
        continue;
      }
      if (name === null || !name.startsWith(this.prefix)) continue;
      const relative = name.slice(this.prefix.length);
      if (this.options.recursive !== false || !relative.includes("/")) {
        attributed.push({ type: event.type, id: event.id, name: relative });
      }
    }
    if (!signal.aborted) await this.deliverEvents(attributed, signal);
  }

  private invalidation(name: string | null): WatchResyncReason | undefined {
    if (name === null) return "broad-invalidation";
    if (this.path === "/") return;
    const absolute = "/" + name;
    if (this.path === absolute || this.path.startsWith(absolute + "/")) return "ancestor-changed";
  }

  private async reconcile(reason: WatchResyncReason, signal: AbortSignal): Promise<void> {
    if (this.path !== "/") {
      const inode = (await this.host.stat(this.path))?.ino;
      if (this.inode !== inode) reason = "target-replaced";
      this.inode = inode;
    }
    if (!signal.aborted) await this.callback(signal, () => this.options.onResync(reason));
  }

  private async deliverEvents(
    events: readonly FilesystemWatchEvent[],
    signal: AbortSignal,
  ): Promise<void> {
    if (events.length) await this.callback(signal, () => this.options.onEvents(events));
  }

  /** A callback can await rebind or disposal. End the old subscription's wait on abort,
   * while keeping later callbacks serialized behind any callback that already started. */
  private async callback(signal: AbortSignal, callback: () => void | Promise<void>): Promise<void> {
    await this.waitForDelivery(signal);
    if (signal.aborted) return;
    this.delivering = true;
    void this.invokeCallback(callback).finally(() => {
      this.delivering = false;
      this.wakeDelivery?.();
    });
    await this.waitForDelivery(signal);
  }

  private waitForDelivery(signal: AbortSignal): Promise<void> | undefined {
    if (!this.delivering || signal.aborted) return;
    return new Promise((resolve) => {
      const wake = () => {
        this.wakeDelivery = undefined;
        signal.removeEventListener("abort", wake);
        resolve();
      };
      this.wakeDelivery = wake;
      signal.addEventListener("abort", wake, { once: true });
    });
  }

  private async invokeCallback(callback: () => void | Promise<void>): Promise<void> {
    try {
      await callback();
    } catch (error) {
      if (!this.stopped) this.notify(() => this.options.onError?.(error));
    }
  }

  private notify(callback: () => void): void {
    try {
      callback();
    } catch {
      // Observer exceptions must not interrupt cleanup or retries.
    }
  }
}

function recoveryReason(batch: Exclude<WatchBatch, { kind: "events" }>): Recovery {
  return batch.kind === "overflow" && !batch.interrupted ? "overflow" : "reconnected";
}

function transientClose(error: unknown): boolean {
  return error instanceof FilesystemError && (error.errno === 6 || error.errno === 48);
}

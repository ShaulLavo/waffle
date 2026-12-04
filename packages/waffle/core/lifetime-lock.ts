/**
 * A lifetime lock proves that a Worker's thread exited, however it exited. The Worker holds a
 * uniquely named Web Lock until its thread ends; a peer's request for that name is granted only
 * then, like a Linux pidfd turning readable or Zircon's ZX_PROCESS_TERMINATED signal. Bun has no
 * Web Locks. The holder and the waiter must share one LockManager (same origin).
 */
export function lifetimeLocks(): LockManager | undefined {
  return (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
}

/**
 * Take `name` and hold it until this thread exits. Resolves `true` once held, `false` when
 * someone already holds it (the waiter took it first, so this incarnation is retired).
 */
export function holdLifetimeLock(name: string): Promise<boolean> {
  const locks = lifetimeLocks();
  if (!locks) return Promise.reject(new Error("Web Locks API is unavailable"));
  const held = Promise.withResolvers<boolean>();
  locks
    .request(name, { ifAvailable: true }, (lock) => {
      held.resolve(lock !== null);
      if (!lock) return undefined;
      return new Promise<never>(() => {});
    })
    .catch(held.reject);
  return held.promise;
}

/** A watched agent's exit lock (the hint) and the page-held lock it queues on (the proof). */
export interface LifetimeLockNames {
  readonly exit: string;
  readonly anchor: string;
}

/**
 * Agent side of a {@link LifetimeWatch}. Issues both requests synchronously, anchor first, so the
 * lock manager has queued the anchor request by the time `held` resolves. The page holds the
 * anchor, so that request stays queued until this thread exits or `release` runs.
 */
export function holdLifetimeLocks(names: LifetimeLockNames): {
  readonly held: Promise<void>;
  release(): void;
} {
  const locks = lifetimeLocks();
  if (!locks) throw new Error("Web Locks API is unavailable");
  const released = Promise.withResolvers<void>();
  const queued = new AbortController();
  const held = Promise.withResolvers<void>();
  void locks
    .request(names.anchor, { signal: queued.signal }, () => released.promise)
    .catch(() => {});
  void locks
    .request(names.exit, () => {
      held.resolve();
      return released.promise;
    })
    .catch(held.reject);
  return {
    held: held.promise,
    release: () => {
      queued.abort();
      released.resolve();
    },
  };
}

/** Agent side: holds the latest pair the page sent. A new pair replaces the old once held. */
export class LifetimeLockHolder {
  private current: { release(): void } | undefined;
  /** Set while a pair is being taken; the agent admits nothing else until it settles. */
  arming: Promise<void> | undefined;

  async hold(names: LifetimeLockNames): Promise<void> {
    const previous = this.current;
    const locks = holdLifetimeLocks(names);
    this.current = locks;
    const held = locks.held.finally(() => previous?.release());
    this.arming = held.catch(() => {});
    try {
      await held;
    } finally {
      if (this.current === locks) this.arming = undefined;
    }
  }
}

/**
 * Page side: reports once that a watched agent exited, and never on a forged signal.
 *
 * Lock names are global to the origin, so any same-origin agent can read them with `query()`
 * and release one with `steal`. A grant of the exit lock is therefore only a hint, like a PID
 * that may have been recycled. The proof is the anchor: this page holds it and the agent keeps a
 * request queued on it. Nobody else can dequeue that request: it leaves the queue only when the
 * agent exits or the anchor is granted to it, and a stolen anchor aborts this page's hold. So
 * after a hint, an intact anchor with no request queued on it means the agent exited. Anything
 * else re-arms with fresh names. A guest that holds a name can delay the report, never forge it.
 */
export class LifetimeWatch {
  private readonly stopping = new AbortController();
  private readonly released = Promise.withResolvers<void>();
  /** The anchor this page holds; undefined until granted, and again once stolen. */
  private anchor: string | undefined;
  private generation = 0;
  private stopped = false;

  constructor(
    private readonly locks: LockManager,
    private readonly prefix: string,
    /** Sends `names` to the agent at once; resolves once the agent holds them. */
    private readonly arm: (names: LifetimeLockNames) => Promise<void>,
    private readonly onExit: () => void,
  ) {}

  /** Resolves once the first `arm` was sent, or the watch could not start. Never rejects. */
  start(): Promise<void> {
    return this.rearm().catch(() => {});
  }

  /** Withdraw every request and release every hold. A stopped watch reports nothing. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.stopping.abort();
    this.released.resolve();
  }

  private async rearm(): Promise<void> {
    if (this.stopped) return;
    const generation = ++this.generation;
    if (this.anchor === undefined) await this.holdAnchor();
    const anchor = this.anchor;
    if (this.stopped || generation !== this.generation || anchor === undefined) return;
    const names = { exit: `${this.prefix}-exit-${crypto.randomUUID()}`, anchor };
    void this.arm(names).then(
      () => this.watch(names, generation),
      () => {
        // The agent refused or is gone without an exit proof; nothing is reported.
      },
    );
  }

  private holdAnchor(): Promise<void> {
    const name = `${this.prefix}-anchor-${crypto.randomUUID()}`;
    const granted = Promise.withResolvers<void>();
    void this.locks
      .request(name, { signal: this.stopping.signal }, () => {
        this.anchor = name;
        granted.resolve();
        return this.released.promise;
      })
      .catch(() => {
        granted.resolve();
        if (this.anchor !== name) return;
        // Stolen: the agent's queued request may be granted now, so it proves nothing.
        this.anchor = undefined;
        void this.rearm();
      });
    return granted.promise;
  }

  private watch(names: LifetimeLockNames, generation: number): void {
    if (this.stopped || generation !== this.generation) return;
    void this.locks
      .request(names.exit, { signal: this.stopping.signal }, () => this.verify(names, generation))
      .catch(() => {});
  }

  private async verify(names: LifetimeLockNames, generation: number): Promise<void> {
    const current = () => !this.stopped && generation === this.generation;
    if (!current()) return;
    const { pending = [] } = await this.locks.query();
    if (!current()) return;
    const anchored = this.anchor === names.anchor;
    if (anchored && !pending.some((lock) => lock.name === names.anchor)) {
      this.stop();
      this.onExit();
      return;
    }
    // Stolen and released, or held by someone who let go: the agent is alive or unproven.
    void this.rearm();
  }
}

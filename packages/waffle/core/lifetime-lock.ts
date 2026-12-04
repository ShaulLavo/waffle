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

/** What a page sends its watched agent: the exit lock to hold and the anchors to queue on. */
export interface LifetimeArm {
  readonly exit: string;
  readonly anchors: readonly string[];
}

/**
 * Agent side of a {@link LifetimeWatch}. Each `hold` queues on every anchor and takes the exit
 * lock. A `query()` answer comes back on the same ordered channel as those requests, so `queued`
 * runs once the lock manager has them, and nobody can delay it; `hold` then resolves with this
 * agent's lock client id. The previous arm is let go only once the new exit lock is identified, and
 * an arm whose exit lock was taken first keeps its anchor requests, so every confirmed anchor keeps
 * a request of the agent's queued on it while the agent lives.
 */
export class LifetimeLockHolder {
  private release: (() => void) | undefined;

  async hold(arm: LifetimeArm, queued: () => void): Promise<string> {
    const locks = lifetimeLocks();
    if (!locks) throw new Error("Web Locks API is unavailable");
    const previous = this.release;
    const released = Promise.withResolvers<void>();
    const withdraw = new AbortController();
    const release = () => {
      withdraw.abort();
      released.resolve();
    };
    this.release = release;
    for (const anchor of arm.anchors) {
      void locks
        .request(anchor, { signal: withdraw.signal }, () => released.promise)
        .catch(() => {});
    }
    const identified = identifyHolder(locks, arm.exit, released.promise);
    void locks.query().then(queued, () => {});
    try {
      const client = await identified;
      previous?.();
      return client;
    } catch (error) {
      if (this.release === release) {
        this.release = () => {
          previous?.();
          release();
        };
      }
      throw error;
    }
  }
}

/**
 * Hold `name` until `released`, and resolve with the client id the lock manager reports for that
 * hold. A steal before the snapshot is reported to this agent before the snapshot itself (one
 * ordered channel per agent), so an identified id is this agent's, never a thief's.
 */
function identifyHolder(
  locks: LockManager,
  name: string,
  released: Promise<void>,
): Promise<string> {
  const identified = Promise.withResolvers<string>();
  let stolen = false;
  void locks
    .request(name, async () => {
      const { held = [] } = await locks.query();
      const client = held.find((lock) => lock.name === name)?.clientId;
      if (stolen || client === undefined) {
        identified.reject(new Error("The exit lock was taken before it was identified"));
        return undefined;
      }
      identified.resolve(client);
      return released;
    })
    .catch((error: unknown) => {
      stolen = true;
      identified.reject(error);
    });
  return identified.promise;
}

/** Anchors the page holds at once, so that one stolen anchor never leaves it without a proof. */
const ANCHORS = 2;
/** Pace of the backstop re-check. It only re-reads the proof; time alone never reports an exit. */
const RECHECK_MS = 2000;

interface ExitWaiter {
  readonly name: string;
  readonly withdraw: AbortController;
}

/**
 * Page side: reports once that a watched agent exited, and never on a forged signal.
 *
 * Lock names are global to the origin: any same-origin agent can read them with `query()`, take
 * them with `steal`, or queue on them. So a grant of the agent's exit lock is only a hint, like a
 * PID that may have been recycled. The proof is the anchors: this page holds each one, and the
 * agent keeps a request queued on it under its own lock client id. Nobody else can dequeue that
 * request. It leaves the queue only when the agent exits, the agent lets it go, or the anchor is
 * granted to it, which first takes the anchor from this page, and the page sees that (a stolen
 * anchor stops counting). So an anchor this page still holds, with no request of the agent's
 * queued on it, proves the exit. Requests other clients queue are ignored.
 *
 * Hints only make the report prompt. A hint on the current exit lock that is not an exit means
 * someone else held that lock, so the page arms a fresh one; the old waiter keeps watching until
 * the agent acknowledges the new arm, and anchors count from the agent's confirmation. A slow
 * backstop re-reads the proof too, so a thief that keeps the exit lock delays the report, never
 * prevents it.
 *
 * Two windows prove nothing. Before the agent's first answer the page cannot tell its requests
 * from anyone else's. And once a guest has taken every anchor, an agent that exits before it
 * confirms the re-arm leaves no request to miss. In both the page keeps waiting rather than
 * guess; a false report would let any guest fail the agent.
 */
export class LifetimeWatch {
  private readonly stopping = new AbortController();
  /** Anchors this page holds, by name, with the release of each hold. */
  private readonly anchors = new Map<string, () => void>();
  /** Held anchors the lock manager has an agent request on, as the agent confirmed. */
  private readonly armed = new Set<string>();
  private agent: string | undefined;
  private exit: ExitWaiter | undefined;
  private arming = false;
  private rearmAgain = false;
  private recheck: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(
    private readonly locks: LockManager,
    private readonly prefix: string,
    /**
     * Sends the arm to the agent at once. Calls `received` once the lock manager has the agent's
     * requests on its anchors, and resolves with the agent's lock client id once the exit lock is
     * held. The agent answers nothing else between the two.
     */
    private readonly arm: (arm: LifetimeArm, received: () => void) => Promise<string>,
    private readonly onExit: () => void,
  ) {}

  /** Resolves once the first arm was sent, or the watch could not start. Never rejects. */
  start(): Promise<void> {
    return this.rearm();
  }

  /** Withdraw every request and release every hold. A stopped watch reports nothing. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.stopping.abort();
    this.exit?.withdraw.abort();
    this.exit = undefined;
    for (const release of this.anchors.values()) release();
    this.anchors.clear();
    this.armed.clear();
    clearTimeout(this.recheck);
  }

  /** At most one arm is in flight; a request during one runs once after it. */
  private rearm(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.arming) {
      this.rearmAgain = true;
      return Promise.resolve();
    }
    this.arming = true;
    const sent = Promise.withResolvers<void>();
    void this.armOnce(sent.resolve)
      .catch(() => {})
      .finally(() => {
        sent.resolve();
        this.arming = false;
        if (!this.rearmAgain) return;
        this.rearmAgain = false;
        void this.rearm();
      });
    return sent.promise;
  }

  private async armOnce(sent: () => void): Promise<void> {
    const missing = Math.max(0, ANCHORS - this.anchors.size);
    await Promise.all(Array.from({ length: missing }, () => this.holdAnchor()));
    const anchors = Array.from(this.anchors.keys());
    if (this.stopped || anchors.length === 0) return;
    const exit = `${this.prefix}-exit-${crypto.randomUUID()}`;
    // An agent's lock client id never changes, so a received arm counts before its answer.
    const acknowledged = this.arm({ exit, anchors }, () => this.received(anchors));
    sent();
    // A refusal leaves the anchors armed and the backstop watching.
    this.agent = await acknowledged;
    if (this.stopped) return;
    this.received(anchors);
    const previous = this.exit;
    this.exit = this.waitOnExit(exit);
    previous?.withdraw.abort();
    this.scheduleRecheck();
  }

  /** Count the anchors the agent queued on, unless this page lost them meanwhile. */
  private received(anchors: readonly string[]): void {
    for (const anchor of anchors) {
      if (this.anchors.has(anchor)) this.armed.add(anchor);
    }
  }

  /** Resolves once the anchor is held, or could not be. */
  private holdAnchor(): Promise<void> {
    const name = `${this.prefix}-anchor-${crypto.randomUUID()}`;
    const granted = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    void this.locks
      .request(name, { signal: this.stopping.signal }, () => {
        this.anchors.set(name, released.resolve);
        granted.resolve();
        return released.promise;
      })
      .catch(() => {
        granted.resolve();
        released.resolve();
        if (!this.anchors.delete(name)) return;
        // Stolen: the agent's request on it may be granted now, so it proves nothing.
        this.armed.delete(name);
        void this.rearm();
      });
    return granted.promise;
  }

  private waitOnExit(name: string): ExitWaiter {
    const withdraw = new AbortController();
    void this.locks
      .request(name, { signal: withdraw.signal }, () => this.hinted(name))
      .catch(() => {});
    return { name, withdraw };
  }

  private async hinted(name: string): Promise<void> {
    if (await this.proven()) return;
    // Alive: someone else held the current exit lock. Superseded locks are let go on re-arm.
    if (this.stopped || this.exit?.name !== name) return;
    this.exit = undefined;
    if (!this.arming) void this.rearm();
  }

  /** Report the exit if the lock manager's snapshot proves it. Resolves whether it is over. */
  private async proven(): Promise<boolean> {
    const agent = this.agent;
    if (this.stopped) return true;
    if (agent === undefined) return false;
    const { pending = [] } = await this.locks.query();
    if (this.stopped) return true;
    const queued = new Set(
      pending.filter((lock) => lock.clientId === agent).map((lock) => lock.name),
    );
    const exited = Array.from(this.armed).some(
      (anchor) => this.anchors.has(anchor) && !queued.has(anchor),
    );
    if (!exited) return false;
    this.stop();
    this.onExit();
    return true;
  }

  private scheduleRecheck(): void {
    if (this.stopped || this.recheck !== undefined) return;
    this.recheck = setTimeout(() => {
      this.recheck = undefined;
      void this.proven().then((over) => {
        if (!over) this.scheduleRecheck();
      });
    }, RECHECK_MS);
  }
}

/**
 * Lifetime locks prove that a Worker's thread exited, however it exited: a memory group member's,
 * so the owner can reuse the pages that thread could write, and the process owner's and the
 * filesystem kernel's, so the page can return the backing they could reach. The Worker keeps Web
 * Lock requests queued until its thread ends, like the `mm_users` reference a Linux thread drops
 * only in `exit_mm()`.
 * Bun has no Web Locks. Both sides must share one LockManager (same origin).
 */
export function lifetimeLocks(): LockManager | undefined {
  return (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
}

const ignoreFailedStop = (): void => {};

/** How Node's `navigator.userAgent` starts. Browsers, Electron renderers and Bun report their own. */
const NODE_USER_AGENT = "Node.js/";

interface HostNavigator {
  readonly locks?: LockManager;
  readonly userAgent?: unknown;
}

/**
 * Whether `query()` on `locks` leaves out other threads' requests, so a snapshot without the
 * agent's requests proves nothing about its thread. Node's lock manager answers with the calling
 * thread's locks only (`LockManager::Query` in `src/node_locks.cc` keeps the caller's
 * environment), where browsers report the whole origin. The test is on the navigator that owns the
 * lock manager, not on `process`: an Electron renderer has Node's `process` and Chromium's locks.
 */
function queryIsThreadScoped(locks: LockManager): boolean {
  const navigator = (globalThis as { navigator?: HostNavigator }).navigator;
  const agent = navigator?.userAgent;
  return (
    locks === navigator?.locks && typeof agent === "string" && agent.startsWith(NODE_USER_AGENT)
  );
}

/** What the owner sends one member incarnation: the exit lock to hold and the anchors to queue on. */
export interface LifetimeArm {
  readonly exit: string;
  readonly anchors: readonly string[];
}

/** Anchors the owner holds at once, so that one stolen anchor never leaves it without a proof. */
const ANCHORS = 2;
/** Pace of the backstop re-check. It only re-reads the proof; time alone never reports an exit. */
export const RECHECK_MS = 2000;
/** Consecutive `query()` rejections that end a wait as unprovable. Each retry is a later check. */
const QUERY_ATTEMPTS = 3;

export interface LifetimeRecheckClock {
  /** `arm` names the incarnation whose proof `run` re-reads. */
  schedule(run: () => Promise<void>, ms: number, arm: LifetimeArm): () => void;
}

const defaultRecheckClock: LifetimeRecheckClock = {
  schedule(run, ms) {
    const timer = setTimeout(() => {
      void run();
    }, ms);
    // A re-check alone never keeps a host process such as Node alive.
    (timer as { unref?: () => void }).unref?.();
    return () => clearTimeout(timer);
  },
};

const recheckClocks = new WeakMap<LockManager, LifetimeRecheckClock>();

/** Replaces the backstop timer clock for one `LockManager` in deterministic tests; returns a restore callback. */
export function useLifetimeRecheckClock(
  locks: LockManager,
  clock: LifetimeRecheckClock,
): () => void {
  const previous = recheckClocks.get(locks);
  recheckClocks.set(locks, clock);
  return () => {
    if (previous === undefined) recheckClocks.delete(locks);
    else recheckClocks.set(locks, previous);
  };
}

/**
 * Member side of {@link LifetimeAnchors}: queue on every anchor, then take the exit lock with
 * `ifAvailable`, and keep all of it until this thread exits. Resolves with this agent's lock client
 * id once its exit lock is identified and the same snapshot shows a request of that client on
 * every anchor. That snapshot comes back on the agent's one ordered channel to the lock manager
 * after its anchor requests, so the manager has them before `retired` is read. Resolves
 * `undefined`, with every request withdrawn, when `retired()` is true then or someone already
 * holds the exit lock. Rejects, with every request withdrawn, when the manager refused an anchor
 * request: the owner would read its absence as this thread's exit.
 */
export async function holdLifetimeArm(
  arm: LifetimeArm,
  retired: () => boolean,
): Promise<string | undefined> {
  const locks = lifetimeLocks();
  if (!locks) throw new Error("Web Locks API is unavailable");
  const withdraw = new AbortController();
  const released = Promise.withResolvers<void>();
  const release = () => {
    withdraw.abort();
    released.resolve();
  };
  for (const anchor of arm.anchors) {
    void locks.request(anchor, { signal: withdraw.signal }, () => released.promise).catch(() => {});
  }
  const holder = await identifyHolder(locks, arm.exit, released.promise).catch((error: unknown) => {
    release();
    throw error;
  });
  if (holder && !registered(holder, arm.anchors)) {
    release();
    throw new Error("The lock manager refused a lifetime anchor request");
  }
  if (holder && !retired()) return holder.client;
  release();
  return undefined;
}

interface Holder {
  readonly client: string;
  readonly snapshot: LockManagerSnapshot;
}

/** Whether the snapshot shows a request of the holder's, pending or granted, on every anchor. */
function registered({ client, snapshot }: Holder, anchors: readonly string[]): boolean {
  const { held = [], pending = [] } = snapshot;
  const mine = pending.concat(held).filter((lock) => lock.clientId === client);
  return anchors.every((anchor) => mine.some((lock) => lock.name === anchor));
}

/**
 * Hold `name` until `released` and resolve with the client id the lock manager reports for that
 * hold and the snapshot that reported it, or `undefined` when someone already holds it. A steal before the snapshot is reported to
 * this agent before the snapshot itself (one ordered channel per agent), so an identified id is
 * this agent's, never a thief's.
 */
function identifyHolder(
  locks: LockManager,
  name: string,
  released: Promise<void>,
): Promise<Holder | undefined> {
  const identified = Promise.withResolvers<Holder | undefined>();
  let stolen = false;
  void locks
    .request(name, { ifAvailable: true }, async (granted) => {
      if (!granted) {
        identified.resolve(undefined);
        return undefined;
      }
      const snapshot = await locks.query();
      const client = snapshot.held?.find((lock) => lock.name === name)?.clientId;
      if (stolen || client === undefined) {
        identified.reject(new Error("The exit lock was taken before it was identified"));
        return undefined;
      }
      identified.resolve({ client, snapshot });
      return released;
    })
    .catch((error: unknown) => {
      stolen = true;
      identified.reject(error);
    });
  return identified.promise;
}

/**
 * Owner side: reports once whether a member incarnation's thread exited, and never on a forged
 * signal. The incarnation is armed once, before it runs, and can never be re-armed: by the time the
 * owner waits it may be stuck in guest code or already terminated.
 *
 * Lock names are global to the origin: any same-origin script can read them with `query()`, take
 * them with `steal`, or queue on them. So the exit lock's grant is only a hint, like a PID that may
 * have been recycled. The proof is the anchors.
 *
 * - The anchors are taken at construction with `ifAvailable`, before their names leave the page, so
 *   a grant proves the owner's request came first. The agent queues on each one before it runs.
 * - That request leaves the queue only when the agent's thread exits, the agent lets it go, or the
 *   anchor is granted to it, which first takes the anchor from the owner. So an anchor the owner
 *   held before the snapshot and still holds after it, with no request of the agent's queued on
 *   it, proves the exit. Before the query, the proof captures what it may count: anchors gained or
 *   an id learned later never count, and an anchor lost meanwhile drops out.
 * - The agent reports its lock client id through its private port (`identify`) and runs no guest
 *   code until the owner acknowledged it. Until then the proof counts every client's requests, so
 *   a request queued by anyone delays it, but only for an agent that never ran guest code.
 * - An agent that queued after the snapshot must not run: the caller closes the incarnation before
 *   it waits, and the agent reads that only after the lock manager has its requests.
 * - The exit lock's grant triggers a check, and a backstop re-reads the proof every `RECHECK_MS`,
 *   so a thief that keeps the exit lock delays the report, never prevents it. A host whose
 *   `terminate()` returns a promise that fulfills once the thread ended, as Node's
 *   `worker_threads` does, also triggers one check then: Node removes a terminated thread's locks
 *   without waking waiters in other threads, and the unref'd backstop alone lets Node exit first.
 *   A rejected stop triggers nothing. Nothing accumulates
 *   per forged hint: one timer and at most one check per grant. A rejected `query()` is retried by
 *   the next check; `QUERY_ATTEMPTS` rejections in a row end the wait as unprovable. A wait on an
 *   agent expected to live on can defer the backstop until `expectExit()`, so a long-lived Worker's
 *   silent exit is still noticed through the grant without re-reading the proof for its whole life.
 * - A stolen anchor stops counting. Once every anchor is lost no proof can come, and the exit is
 *   reported as unprovable, never as an exit, even if the thread had already exited.
 * - Node's `query()` lists only the calling thread's locks, so the agent's queued requests never
 *   show there and the anchors alone would prove the exit of a thread still running. On such a
 *   host the proof also needs the host's report that the thread ended: a fulfilled
 *   `terminate()` passed to `expectExit()`. Without one, no check reports an exit.
 */
export class LifetimeAnchors {
  readonly arm: LifetimeArm;
  /** Anchors the owner holds now. */
  private readonly held = new Set<string>();
  /** Anchors not lost yet: held, or still being granted. */
  private readonly live: Set<string>;
  private readonly done = Promise.withResolvers<void>();
  private readonly withdraw = new AbortController();
  private agent: string | undefined;
  private exit: { readonly onExit: () => void; readonly onLost: () => void } | undefined;
  private cancelRecheck: (() => void) | undefined;
  /** `query()` rejections in a row. */
  private failures = 0;
  private over = false;
  /** The agent was asked to stop, so the backstop runs once the wait begins. */
  private expected = false;
  private rechecking = false;
  /** The host reported the stopped thread ended, so a wait armed later checks at once. */
  private ended = false;
  /** `query()` cannot see the agent's thread, so only `ended` lets the anchors prove its exit. */
  private readonly threadScoped: boolean;

  /** `prefix` names this incarnation alone. */
  constructor(
    private readonly locks: LockManager,
    prefix: string,
  ) {
    const anchors = Array.from(
      { length: ANCHORS },
      () => `${prefix}-anchor-${crypto.randomUUID()}`,
    );
    this.arm = { exit: `${prefix}-exit-${crypto.randomUUID()}`, anchors };
    this.threadScoped = queryIsThreadScoped(locks);
    this.live = new Set(anchors);
    for (const anchor of anchors) this.holdAnchor(anchor);
  }

  /** The agent's own report of its lock client id. The first one counts. */
  identify(client: string): void {
    this.agent ??= client;
  }

  /** Let go of every lock and report nothing more. */
  release(): void {
    if (this.over) return;
    this.over = true;
    this.cancelRecheck?.();
    this.cancelRecheck = undefined;
    this.withdraw.abort();
    this.done.resolve();
  }

  /**
   * Report once whether the agent exited: `onExit` once it is proven, or `onLost` once no proof
   * can come: every anchor was lost, or the lock manager refused the exit-lock request or kept
   * rejecting `query()`. With `backstop` false, the re-check starts only at the exit lock's grant
   * or at `expectExit()`.
   */
  awaitExit(onExit: () => void, onLost: () => void, backstop = true): void {
    if (this.over || this.exit) return;
    this.exit = { onExit, onLost };
    if (!this.live.size) return this.lose();
    let granted = false;
    void this.locks
      .request(this.arm.exit, { signal: this.withdraw.signal }, () => {
        granted = true;
        void this.check();
        this.startBackstop();
        return this.done.promise;
      })
      .catch(() => {
        if (!granted) this.lose();
      });
    if (backstop || this.expected) this.startBackstop();
    if (this.ended) void this.check();
  }

  /**
   * The agent was asked to stop: re-read the proof every `RECHECK_MS` whether or not a grant comes.
   * `stopped` is what the host's `terminate()` returned. A promise there fulfills once the thread
   * ended, so its fulfilment prompts a check, as a grant does; it never counts as proof itself. A
   * rejection means the stop failed and prompts nothing.
   */
  expectExit(stopped?: unknown): void {
    this.expected = true;
    if (this.exit) this.startBackstop();
    if (!(stopped instanceof Promise)) return;
    // A failed stop leaves the thread's end unreported: no check.
    stopped.then(() => this.threadEnded(), ignoreFailedStop);
  }

  private threadEnded(): void {
    this.ended = true;
    void this.check();
  }

  private holdAnchor(name: string): void {
    void this.locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (!lock || this.over) return this.drop(name);
        this.held.add(name);
        return this.done.promise;
      })
      .catch(() => this.drop(name));
  }

  /** The anchor was stolen or never granted: the agent's request on it may be granted now. */
  private drop(name: string): undefined {
    this.held.delete(name);
    this.live.delete(name);
    if (!this.live.size) this.lose();
    return undefined;
  }

  private lose(): void {
    const exit = this.exit;
    if (this.over || !exit) return;
    this.release();
    exit.onLost();
  }

  private async check(): Promise<void> {
    if (this.over) return;
    // A snapshot that cannot show the agent's requests counts only once the thread ended.
    if (this.threadScoped && !this.ended) return;
    const agent = this.agent;
    const before = Array.from(this.held);
    const snapshot = await this.locks.query().catch(() => undefined);
    const exit = this.exit;
    if (this.over || !exit) return;
    if (!snapshot) {
      if (++this.failures >= QUERY_ATTEMPTS) this.lose();
      return;
    }
    this.failures = 0;
    const { pending = [] } = snapshot;
    const queued = new Set(
      pending
        .filter((lock) => agent === undefined || lock.clientId === agent)
        .map((lock) => lock.name),
    );
    const proof = before.some((anchor) => this.held.has(anchor) && !queued.has(anchor));
    if (!proof) return;
    this.release();
    exit.onExit();
  }

  private startBackstop(): void {
    if (this.rechecking) return;
    this.rechecking = true;
    this.scheduleRecheck();
  }

  private scheduleRecheck(): void {
    if (this.over) return;
    const clock = recheckClocks.get(this.locks) ?? defaultRecheckClock;
    this.cancelRecheck = clock.schedule(
      async () => {
        this.cancelRecheck = undefined;
        await this.check();
        this.scheduleRecheck();
      },
      RECHECK_MS,
      this.arm,
    );
  }
}

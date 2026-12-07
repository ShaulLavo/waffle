/** A caller's wait on a long-lived operation; its timer runs only while the exit proof is due. */
interface CallerWait {
  readonly promise: Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  readonly expire: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Bounds how long callers wait on operations that end only once a Worker's exit is proven, such
 * as a disposal. The bound never touches the operation: a late proof still finishes it, and a
 * call after an expired wait waits again with a fresh bound. Calls during one wait share its
 * promise.
 *
 * Nothing piles up on a long-lived promise. Each operation has one observer, which settles only
 * the current wait. The owner reports the proof's outcome once, through `settled()`. An expired
 * wait is dropped with its timer. A timer alone never keeps a host process such as Node alive.
 */
export class ExitDeadline {
  private readonly waits = new Set<CallerWait>();
  private readonly operations = new WeakMap<Promise<unknown>, OperationWaits>();
  private due = false;
  private over = false;

  constructor(
    private readonly waitMs: number,
    private readonly message: string,
  ) {}

  /** `operation`, or a rejection once the proof has been due for `waitMs` during this wait. */
  wait<T>(operation: Promise<T>): Promise<T> {
    let waits = this.operations.get(operation);
    if (!waits) {
      waits = new OperationWaits(operation, this);
      this.operations.set(operation, waits);
    }
    return waits.wait() as Promise<T>;
  }

  /** The stop was requested: the proof is due from now. */
  start(): void {
    if (this.over || this.due) return;
    this.due = true;
    for (const wait of this.waits) this.startTimer(wait);
  }

  /** A stop attempt threw before producing an exit proof; clear timers until a retry. */
  pause(): void {
    if (this.over || !this.due) return;
    this.due = false;
    for (const wait of this.waits) {
      clearTimeout(wait.timer);
      wait.timer = undefined;
    }
  }

  /** The proof settled, either way: no wait can be overdue any more. */
  settled(): void {
    this.over = true;
    this.due = false;
    for (const wait of this.waits) clearTimeout(wait.timer);
    this.waits.clear();
  }

  /** @internal */
  arm(wait: CallerWait): void {
    if (this.over) return;
    this.waits.add(wait);
    if (this.due) this.startTimer(wait);
  }

  /** @internal */
  disarm(wait: CallerWait): void {
    clearTimeout(wait.timer);
    this.waits.delete(wait);
  }

  /** @internal */
  overdue(): Error {
    return new Error(this.message);
  }

  /** Waits whose timer can still run; for tests. */
  get pending(): number {
    return this.waits.size;
  }

  private startTimer(wait: CallerWait): void {
    if (wait.timer !== undefined) return;
    wait.timer = setTimeout(wait.expire, this.waitMs);
    (wait.timer as { unref?: () => void }).unref?.();
  }
}

/** Caller waits on one operation: its single observer settles only the current wait. */
class OperationWaits {
  private current: CallerWait | undefined;
  /** The promise every later call gets once the operation settled. */
  private final: Promise<unknown> | undefined;

  constructor(
    private readonly operation: Promise<unknown>,
    private readonly deadline: ExitDeadline,
  ) {
    operation.then(
      (value) => this.settle((wait) => wait.resolve(value)),
      (error: unknown) => this.settle((wait) => wait.reject(error)),
    );
  }

  wait(): Promise<unknown> {
    if (this.final) return this.final;
    if (this.current) return this.current.promise;
    const settled = Promise.withResolvers<unknown>();
    const wait: CallerWait = { ...settled, expire: () => this.expire(wait) };
    this.current = wait;
    this.deadline.arm(wait);
    return wait.promise;
  }

  private settle(outcome: (wait: CallerWait) => void): void {
    const wait = this.current;
    this.current = undefined;
    this.final = wait?.promise ?? this.operation;
    if (!wait) return;
    this.deadline.disarm(wait);
    outcome(wait);
  }

  private expire(wait: CallerWait): void {
    if (this.current !== wait) return;
    this.current = undefined;
    this.deadline.disarm(wait);
    wait.reject(this.deadline.overdue());
  }
}

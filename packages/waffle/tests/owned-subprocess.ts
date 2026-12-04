import { rmSync } from "node:fs";
import {
  CommandCleanupError,
  confirmsRetirement,
  OWNED_CLEANUP_MS,
  startOwned,
  type OwnedCommand,
  type OwnedOptions,
  type OwnedResult,
} from "../scripts/owned-command.ts";

type BudgetedOptions = Omit<OwnedOptions, "signal" | "timeoutMs" | "onDeadline"> & {
  /** The command's own deadline, cut short when less of the budget remains. */
  limitMs: number;
};

interface BudgetState {
  readonly pending: Set<Promise<unknown>>;
  spent?: string;
  unretired?: CommandCleanupError;
}

/**
 * One deadline for a test file's subprocess work, with a child per test or hook.
 *
 * - Each command's deadline leaves `OWNED_CLEANUP_MS` for its TERM grace and retirement, so its
 *   whole group is gone before the budget, and so before the Bun cap above it, ends.
 * - The first deadline any command hits spends the file's budget when it fires, whatever its
 *   cleanup later reports: later commands fail at once instead of stacking one hang per test.
 * - After a command whose processes could not be confirmed gone, nothing else starts.
 * - Scratch is removed only after every command has settled and none reported a group it could
 *   not retire. Otherwise the removal throws, which fails the hook or test and keeps the files.
 */
export class SubprocessBudget {
  readonly #state: BudgetState;
  readonly #deadline: number;

  constructor(
    readonly label: string,
    totalMs: number,
    parent?: SubprocessBudget,
  ) {
    this.#state = parent ? parent.#state : { pending: new Set() };
    this.#deadline = Math.min(Date.now() + totalMs, parent ? parent.#deadline : Infinity);
  }

  /** A test's or hook's share: its own total, never past the file's deadline. */
  child(label: string, totalMs: number): SubprocessBudget {
    return new SubprocessBudget(`${this.label} › ${label}`, totalMs, this);
  }

  #limit(limitMs: number): number {
    if (this.#state.spent) throw new Error(`${this.label}: budget spent by ${this.#state.spent}`);
    if (this.#state.unretired)
      throw new Error(`${this.label}: an earlier command was not retired`, {
        cause: this.#state.unretired,
      });
    const available = this.#deadline - Date.now() - OWNED_CLEANUP_MS;
    if (available <= 0) throw new Error(`${this.label}: subprocess budget exhausted`);
    return Math.min(limitMs, available);
  }

  /**
   * Start a command when the caller needs its PID or its result, stopped or not. `exited` is the
   * leader's exit, or the result's failure when the leader outlives its cleanup, so no wait on
   * it outlasts the cleanup reserve.
   */
  start(command: readonly string[], options: BudgetedOptions): OwnedCommand {
    const { limitMs, ...rest } = options;
    const timeoutMs = this.#limit(limitMs);
    const started = startOwned(command, {
      output: "pipe",
      ...rest,
      timeoutMs,
      onDeadline: () => (this.#state.spent ??= `${command[0]} after ${timeoutMs} ms`),
    });
    const result = this.#track(started.result);
    const exited = Promise.race([started.exited, result.then(() => started.exited)]);
    // Observed here so a caller that awaits only `result` sees no unhandled rejection.
    exited.catch(() => undefined);
    return { pid: started.pid, exited, result };
  }

  /**
   * Run a command to completion. A command stopped by its deadline rejects instead of resolving,
   * so a watchdog's exit code can never pass for the command's own answer.
   */
  async run(command: readonly string[], options: BudgetedOptions): Promise<OwnedResult> {
    const result = await this.start(command, options).result;
    if (result.stopped)
      throw new Error(`${this.label}: ${command[0]} did not complete before its deadline`);
    return result;
  }

  /**
   * Give tooling that launches its own owned commands one deadline. The timer and its listener
   * belong to this operation alone and are disposed when it settles, so a finished operation can
   * never spend the budget later.
   */
  async operation<T>(limitMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const timeoutMs = this.#limit(limitMs);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      this.#state.spent ??= `${this.label} operation after ${timeoutMs} ms`;
      controller.abort(new Error(`${this.label}: operation did not complete before its deadline`));
    }, timeoutMs);
    try {
      return await this.#track(work(controller.signal));
    } finally {
      clearTimeout(timer);
    }
  }

  /** Account for work, so scratch waits for it and keeps its retirement failures. */
  #track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.catch((error: unknown) => {
      if (error instanceof CommandCleanupError) this.#state.unretired ??= error;
      throw error;
    });
    const settled = tracked.then(
      () => undefined,
      () => undefined,
    );
    this.#state.pending.add(settled);
    void settled.then(() => this.#state.pending.delete(settled));
    return tracked;
  }

  /**
   * Remove scratch only once every tracked command has retired its processes. A nested owner
   * that cannot confirm that (see `confirmsRetirement`) leaves the scratch in place rather than
   * delete it under a process its owner has yet to retire.
   */
  async removeScratch(path: string | undefined): Promise<void> {
    while (this.#state.pending.size) await Promise.all(this.#state.pending);
    if (this.#state.unretired)
      throw new Error(`Retained ${path}: ${this.#state.unretired.message}`, {
        cause: this.#state.unretired,
      });
    if (path && confirmsRetirement()) rmSync(path, { recursive: true, force: true });
  }
}

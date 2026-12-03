import { rmSync } from "node:fs";
import {
  CommandCleanupError,
  OWNED_CLEANUP_MS,
  startOwned,
  type OwnedCommand,
  type OwnedOptions,
  type OwnedResult,
} from "../scripts/owned-command.ts";

type BudgetedOptions = Omit<OwnedOptions, "signal" | "timeoutMs"> & {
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
 * - The first deadline any command hits spends the file's budget: later commands fail at once
 *   instead of stacking one hang per test.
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
    const available = this.#deadline - Date.now() - OWNED_CLEANUP_MS;
    if (available <= 0) throw new Error(`${this.label}: subprocess budget exhausted`);
    return Math.min(limitMs, available);
  }

  /** Start a command when the caller needs its PID, for example to signal it. */
  start(command: readonly string[], options: BudgetedOptions): OwnedCommand {
    const { limitMs, ...rest } = options;
    const timeoutMs = this.#limit(limitMs);
    const started = startOwned(command, { output: "pipe", ...rest, timeoutMs });
    const result = started.result.then((settled) => {
      if (settled.timedOut) this.#state.spent ??= `${command[0]} after ${timeoutMs} ms`;
      return settled;
    });
    return { ...started, result: this.track(result) };
  }

  run(command: readonly string[], options: BudgetedOptions): Promise<OwnedResult> {
    return this.start(command, options).result;
  }

  /** For tooling that runs its own owned commands: abort at the cut deadline. */
  signal(limitMs: number): AbortSignal {
    const timeoutMs = this.#limit(limitMs);
    const signal = AbortSignal.timeout(timeoutMs);
    signal.addEventListener("abort", () => (this.#state.spent ??= `${this.label} signal`), {
      once: true,
    });
    return signal;
  }

  /** Account for tooling work, so scratch waits for it and its retirement failures. */
  track<T>(work: Promise<T>): Promise<T> {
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

  /** Remove scratch only once every tracked command has retired its processes. */
  async removeScratch(path: string | undefined): Promise<void> {
    while (this.#state.pending.size) await Promise.all(this.#state.pending);
    if (this.#state.unretired)
      throw new Error(`Retained ${path}: ${this.#state.unretired.message}`, {
        cause: this.#state.unretired,
      });
    if (path) rmSync(path, { recursive: true, force: true });
  }
}

import { spyOn } from "bun:test";
import { bounded } from "../../testing/page-runner/driver.js";

/**
 * How long a held-clock test waits, in real time, for an event it arranged. It stays below Bun's
 * default 5 s test timeout so a missed event fails the test itself.
 */
const HANDSHAKE_MS = 2000;

let active: Clock | undefined;
let restoring = false;

/**
 * Restores any clock a test left held once that test ends. Bun's test timeout abandons a
 * suspended test without running its `finally`, so this hook, not the test, owns restoration.
 * Every test file that holds a clock registers it with its own `afterEach`.
 */
export function restoreHeldClocks(afterEach: (hook: () => void) => void): void {
  afterEach(() => active?.restore());
  restoring = true;
}

/**
 * A `performance.now()` the test holds still and steps. A host body's deadline, the case monitor
 * and host sleeps all read this clock, so a deadline passes exactly when the test steps past it,
 * however slow the machine is. `release` lets time run on from the held reading.
 */
class Clock {
  readonly #real = performance.now.bind(performance);
  #held: number | undefined = this.#real();
  #offset = 0;
  readonly #now = spyOn(performance, "now").mockImplementation(() => this.#read());
  #read(): number {
    return this.#held ?? this.#real() + this.#offset;
  }
  step(ms: number): void {
    this.#held = this.#read() + ms;
  }
  release(): void {
    if (this.#held === undefined) return;
    this.#offset = this.#held - this.#real();
    this.#held = undefined;
  }
  restore(): void {
    this.#now.mockRestore();
    if (active === this) active = undefined;
  }
  /**
   * Waits for an event the test arranged. If it never comes, time runs again so the run's own
   * deadlines can end it, and the wait fails instead of hanging the file.
   */
  async wait<T>(event: Promise<T>, label: string): Promise<T> {
    try {
      return await bounded(event, HANDSHAKE_MS, label);
    } catch (error) {
      this.release();
      throw error;
    }
  }
}

export type HeldClock = Clock;

/** Holds `performance.now()` until the test ends, replacing any clock still held. */
export function heldClock(): HeldClock {
  if (!restoring) throw new Error("Register restoreHeldClocks(afterEach) before holding a clock");
  active?.restore();
  active = new Clock();
  return active;
}

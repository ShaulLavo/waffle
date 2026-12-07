import type { SuiteHost } from "../../testing/page-runner/suite-host.js";

/**
 * A suite host whose pollers run only when a test steps them, so a test can force the order in
 * which the run's pollers observe a deadline. The run watchdog and a host case's monitor never
 * tick on their own: `ticks` holds them in registration order until they stop. A document's state
 * poll yields one event-loop turn instead of waiting on a timer, until `nextPoll` holds it; a held
 * poll waits for `release`.
 */
export class SteppedHost implements SuiteHost {
  readonly ticks: (() => void)[] = [];
  private held = false;
  private readonly waiting: (() => void)[] = [];
  private polled: ((arm: boolean) => void) | undefined;
  /** Number of document polls currently parked waiting for `release`. */
  get parkedCount(): number {
    return this.waiting.length;
  }
  readonly timeout = (ms: number): AbortSignal => AbortSignal.timeout(ms);
  readonly every = (_ms: number, tick: () => void): (() => void) => {
    const entry = () => tick();
    this.ticks.push(entry);
    return () => {
      const index = this.ticks.indexOf(entry);
      if (index >= 0) this.ticks.splice(index, 1);
    };
  };
  readonly pause = (_ms: number): Promise<void> =>
    new Promise((resolve) => {
      const polled = this.polled;
      this.polled = undefined;
      polled?.(true);
      if (this.held) {
        this.waiting.push(resolve);
        return;
      }
      setImmediate(() => (this.held ? this.waiting.push(resolve) : resolve()));
    });
  /**
   * Resolves as a document next waits between polls. With `hold`, that wait and every later one
   * stay held until `release`.
   */
  nextPoll(hold = true): Promise<void> {
    return new Promise((resolve) => {
      this.polled = (arm) => {
        if (arm && hold) this.held = true;
        resolve();
      };
    });
  }
  /** Runs every live periodic poller once, in registration order. */
  tick(): void {
    for (const tick of this.ticks.slice()) tick();
  }
  /** Resumes every held document poll and any pending poll waiter without arming the hold. */
  release(): void {
    this.held = false;
    const polled = this.polled;
    this.polled = undefined;
    polled?.(false);
    for (const resume of this.waiting.splice(0)) resume();
  }
}

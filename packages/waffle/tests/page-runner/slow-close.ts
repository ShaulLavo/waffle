export type SlowCloseClock = {
  now(): number;
  sleep(ms: number): Promise<void>;
};
const hostClock: SlowCloseClock = { now: () => performance.now(), sleep: (ms) => Bun.sleep(ms) };

/**
 * Makes a real close take at least `minimumMs` in total. The real close runs first and only the
 * remainder is slept, so a slow host's own close time is absorbed instead of added on top of the
 * simulated delay. Sleeping first and then closing made the sum exceed the per-resource teardown
 * bound whenever WebKit needed more than the bound's leftover headroom to exit.
 */
export function slowClose<T extends unknown[]>(
  close: (...args: T) => Promise<void>,
  minimumMs: number,
  clock: SlowCloseClock = hostClock,
): (...args: T) => Promise<void> {
  return async (...args: T) => {
    const started = clock.now();
    await close(...args);
    const remaining = minimumMs - (clock.now() - started);
    if (remaining > 0) await clock.sleep(remaining);
  };
}

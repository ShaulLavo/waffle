/**
 * The filesystem kernel's own monotonic clock, read in its Worker. `/proc` counts the Worker's
 * start as boot: process start times, `uptime` and `btime` all come from here, so they agree and
 * no guest can move them.
 */
export interface KernelClock {
  /** Milliseconds since the kernel started. */
  sinceBoot(): number
  /** Wall-clock milliseconds since the epoch when the kernel started. */
  readonly bootEpochMs: number
}

/**
 * The kernel Worker's clock: `performance.now()` counts from the Worker's start, and
 * `performance.timeOrigin` is that start on the wall clock.
 */
export const workerClock: KernelClock = {
  sinceBoot: () => performance.now(),
  bootEpochMs: performance.timeOrigin,
}

/**
 * The filesystem kernel's own monotonic clock, read in its Worker. `/proc` counts the Worker's
 * start as boot: a process's start time comes from here, so no guest can move it.
 */
export interface KernelClock {
  /** Milliseconds since the kernel started. */
  sinceBoot(): number
}

/** The kernel Worker's clock: `performance.now()` counts from the Worker's start. */
export const workerClock: KernelClock = { sinceBoot: () => performance.now() }

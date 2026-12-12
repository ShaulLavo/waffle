import type { KernelClock } from "./kernel-clock.js"

/** Linux samples every five seconds, with eleven fractional bits in each average. */
const PERIOD_MS = 5000
const SCALE = 1 << 11
const WINDOWS_SECONDS = [60, 300, 900]
const WEIGHTS = WINDOWS_SECONDS.map((seconds) => Math.round(SCALE * Math.exp(-5 / seconds)))

/**
 * Linux kernel/sched/loadavg.c and include/linux/sched/loadavg.h. Round toward the new
 * count so that a small residual load eventually drains. Coalesce missed samples after
 * suspension by raising the decay factor to the number of elapsed periods.
 */
export class ProcLoad {
  private readonly averages = WEIGHTS.map(() => 0)
  private period = 0
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(
    private readonly clock: KernelClock,
    private readonly running: () => number,
  ) {}

  start(): void {
    if (this.timer !== undefined) return
    this.advance()
    this.timer = setInterval(() => this.advance(), PERIOD_MS)
    // Failed physical stops can keep a directory mapped. Sampling alone must not hold a host open.
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
  }

  read(): string {
    this.advance()
    return this.averages.map((value) => (value / SCALE).toFixed(2)).join(" ")
  }

  private advance(): void {
    const period = Math.floor(this.clock.sinceBoot() / PERIOD_MS)
    const elapsed = period - this.period
    if (elapsed <= 0) return
    this.period = period
    const active = this.timer === undefined ? 0 : this.running() * SCALE
    for (let i = 0; i < WEIGHTS.length; i++) {
      const previous = this.averages[i]!
      const decay = (WEIGHTS[i]! / SCALE) ** elapsed
      const value = active + (previous - active) * decay
      this.averages[i] = active >= previous ? Math.ceil(value) : Math.floor(value)
    }
  }
}

/** Linux USER_HZ, also sysconf(_SC_CLK_TCK) in the guest. */
export const CLOCK_TICKS_PER_SECOND = 100
export const MS_PER_SECOND = 1000
/** A tagged counter saturates after about 497 active days. */
export const MAX_USER_TICKS = 0xffff_ffff
const floor = Math.floor

export function clockTicks(ms: number): number {
  return floor((ms * CLOCK_TICKS_PER_SECOND) / MS_PER_SECOND)
}

// Checkpoint 2c resamples whole rounds, including the V0 denominator.
export const rounds = 48
const resamples = 10_000
const allowance = 3
const lower = 0.025
const upper = 0.975
const seed = 0x5eed
const multiplier = 1664525
const increment = 1013904223

export interface Samples {
  v0: number[]
  v1b: number[]
  transform: number[]
}

export function median(values: readonly number[]) {
  const sorted = values.toSorted((a, b) => a - b)
  const mid = Math.floor(values.length / 2)
  if (values.length % 2) return sorted[mid]!
  return (sorted[mid - 1]! + sorted[mid]!) / 2
}

function overhead(ms: number, base: number) {
  return ((ms - base) * 100) / base
}

export function summarize({ v0, v1b, transform }: Samples) {
  for (const series of [v0, v1b, transform]) {
    if (series.length !== rounds || series.some((ms) => !Number.isFinite(ms) || ms <= 0)) {
      throw new Error("Expected 48 positive paired measurements per arm")
    }
  }
  let state = seed
  function pick() {
    state = (Math.imul(state, multiplier) + increment) >>> 0
    return Math.floor((state / 2 ** 32) * rounds)
  }
  const samples = Array.from({ length: resamples }, () => {
    const indices = Array.from({ length: rounds }, pick)
    const estimate = (series: number[]) => median(indices.map((i) => series[i]!))
    return overhead(estimate(transform), estimate(v0))
  }).sort((a, b) => a - b)
  const ms = { v0: median(v0), v1b: median(v1b), transform: median(transform) }
  const limit = overhead(ms.v1b, ms.v0) + allowance
  const high = samples[Math.floor(upper * resamples)]!
  const low = samples[Math.floor(lower * resamples)]!
  return {
    ms,
    v1b: overhead(ms.v1b, ms.v0),
    transform: overhead(ms.transform, ms.v0),
    ci95: [low, high],
    limit,
    pass: high <= limit,
  }
}

import { expect, test } from "bun:test"
import { rotation } from "./wafflify/session.ts"
import { rounds, summarize } from "./wafflify/statistics.ts"

test("every arm gets every position equally often after warm-up", () => {
  const orders = Array.from({ length: rounds }, (_, i) => rotation(i + 1))
  for (const arm of rotation(0)) {
    for (const index of rotation(0).keys()) {
      expect(orders.filter((sequence) => sequence[index] === arm)).toHaveLength(16)
    }
  }
})

test("paired resampling cancels common drift and gates the upper endpoint", () => {
  const v0 = Array.from({ length: rounds }, (_, i) => 100 * (i + 1))
  const result = summarize({ v0, v1b: v0, transform: v0.map((t) => t * 1.02) })
  expect(result.ci95[0]).toBeCloseTo(2)
  expect(result.ci95[1]).toBeCloseTo(2)
  expect(result.pass).toBe(true)
  const noisy = summarize({ v0, v1b: v0, transform: v0.map((t, i) => (i % 2 ? t * 1.2 : t * 0.8)) })
  expect(noisy.transform).toBeLessThan(noisy.limit)
  expect(noisy.pass).toBe(false)
})

test("the exact three-point boundary passes without rounding nearby misses", () => {
  const constant = (ms: number) => Array.from({ length: rounds }, () => ms)
  const baseline = { v0: constant(100), v1b: constant(100) }
  expect(summarize({ ...baseline, transform: constant(103) }).pass).toBe(true)
  expect(summarize({ ...baseline, transform: constant(103.001) }).pass).toBe(false)
})

test("a short or invalid session cannot produce a verdict", () => {
  const v0 = Array.from({ length: rounds }, () => 1)
  expect(() => summarize({ v0, v1b: v0, transform: v0.slice(1) })).toThrow()
  const invalid = v0.with(0, NaN)
  expect(() => summarize({ v0: invalid, v1b: v0, transform: v0 })).toThrow()
  expect(() => summarize({ v0, v1b: invalid, transform: v0 })).toThrow()
  expect(() => summarize({ v0, v1b: v0, transform: invalid })).toThrow()
})

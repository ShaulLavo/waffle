import { loadavg } from "node:os"
import { parkedExec } from "./fixtures/parked-exec.js"

// From waking the caller inside the registered source to the successor's first store.
// Rotate which sibling count goes first. Process CPU includes all the runtime's Workers.
const counts = [0, 1, 3]
const samples = 21

function measure() {
  const initial = process.cpuUsage()
  const start = performance.now()
  return () => {
    const wall = performance.now() - start
    const { user, system } = process.cpuUsage(initial)
    return { wall, cpu: (user + system) / 1000 }
  }
}

function milliseconds(values: number[]) {
  values.sort((a, b) => a - b)
  const percentile = (p: number) => values[Math.ceil(p * values.length) - 1]
  return { p50: percentile(0.5), p95: percentile(0.95) }
}

const observations = Array.from(counts, () => ({ wall: [] as number[], cpu: [] as number[] }))
const startLoad = loadavg()
for (let round = 0; round < samples; round++) {
  for (let step = 0; step < counts.length; step++) {
    const index = (round + step) % counts.length
    const { wall, cpu } = await parkedExec(counts[index]!, measure)
    observations[index]!.wall.push(wall)
    observations[index]!.cpu.push(cpu)
  }
}

console.log(
  JSON.stringify({
    samples,
    startLoad,
    endLoad: loadavg(),
    results: counts.map((siblings, index) => ({
      siblings,
      wallMs: milliseconds(observations[index]!.wall),
      cpuMs: milliseconds(observations[index]!.cpu),
    })),
  }),
)

import { expect, test } from "bun:test"
import { PipeErrno, pipeRingOffset, type PipeEndpoint } from "../proc/pipes.js"
import { PipeRealm } from "./fixtures/pipe-interleave.ts"

const MAPPING_OFFSET = 24
const CONSUMED = 1
const UNMAPPED = 0
const Schedule = {
  BEFORE: "before",
  AFTER: "after",
  BOTH: "both",
  BIND_FIRST: "bind first",
} as const

for (const schedule of Object.values(Schedule)) {
  test(`relay preserves the stream across reader binding (${schedule})`, () => {
    const page = new PipeRealm()
    const registering = new PipeRealm()
    const registry = new page.pipes.PipePublicationRegistry({ processCapacity: 8 })
    for (const pid of [1, 2, 3]) registry.registerProcess(pid)
    const pipe = new page.pipes.PipeController({ registry, relay: "manual" })
    const writer = pipe.retain(1, "write")
    const handle = structuredClone(writer.handle())
    const remote = registering.pipes.attachPipeController(handle, { relay: "manual" })
    const mapping = pipeRingOffset(handle) + MAPPING_OFFSET
    const input = Uint8Array.of(65, 66, 67, 68)
    const output: number[] = []
    let second: PipeEndpoint | undefined
    let hits = 0
    const take = (reader: PipeEndpoint) => {
      const buffer = new Uint8Array(1)
      expect(reader.tryRead([buffer])).toBe(-PipeErrno.AGAIN)
      pipe.pumpRelay()
      expect(reader.tryRead([buffer])).toBe(1)
      output.push(buffer[0]!)
    }
    const atomic = registering.atomics
    const original = atomic.compareExchange
    // The first reader is visible. Pause as it tries to map the writer's local
    // consumed cursor, after its initial copy and before its final reconciliation.
    const compare = (view: Int32Array, index: number, prior: number, next: number) => {
      if (view.buffer !== handle.buffer || view.byteOffset !== mapping || index !== CONSUMED)
        return original(view, index, prior, next)
      expect(prior).toBe(UNMAPPED)
      hits++
      const boundFirst = schedule === Schedule.BIND_FIRST
      if (boundFirst) expect(original(view, index, prior, next)).toBe(UNMAPPED)
      second = pipe.retain(3, "read")
      expect(pipe.mode).toBe("relay")
      expect(writer.tryWrite([input])).toBe(input.length)
      if (schedule !== Schedule.AFTER) take(second)
      const old = boundFirst ? UNMAPPED : original(view, index, prior, next)
      if (schedule !== Schedule.BEFORE) take(second)
      return old
    }
    atomic.compareExchange = compare as typeof Atomics.compareExchange
    try {
      const first = remote.retain(2, "read")
      expect(hits).toBe(1)
      if (!second) throw new Error("second reader never registered")
      writer.close()
      const buffer = new Uint8Array(8)
      expect(first.tryRead([buffer])).toBe(-PipeErrno.AGAIN)
      pipe.pumpRelay()
      const count = first.tryRead([buffer])
      expect(count).toBeGreaterThan(0)
      output.push(...buffer.subarray(0, count))
      pipe.pumpRelay()
      expect(first.tryRead([buffer])).toBe(0)
      expect(second.tryRead([buffer])).toBe(0)
      first.close()
      second.close()
      expect(pipe.closed).toBe(true)
      expect(registry.cellsInUse).toBe(0)
      expect(output).toEqual(Array.from(input))
    } finally {
      atomic.compareExchange = original
      pipe.dispose()
    }
  })
}

test("reader-first creation hands off a partially consumed record exactly once", () => {
  const page = new PipeRealm()
  const guest = new PipeRealm()
  const registry = new page.pipes.PipePublicationRegistry({ processCapacity: 8 })
  for (const pid of [1, 2]) registry.registerProcess(pid)
  const pipe = new page.pipes.PipeController({ registry, relay: "manual" })
  const first = pipe.retain(1, "read")
  const writer = pipe.retain(1, "write")
  const buffer = new Uint8Array(4)
  try {
    expect(writer.tryWrite([Uint8Array.of(65, 66, 67, 68)])).toBe(4)
    expect(first.tryRead([buffer.subarray(0, 1)])).toBe(1)
    const second = guest.adopt(first).forProcess(2)
    expect(pipe.mode).toBe("relay")
    first.close()
    writer.close()
    expect(second.tryRead([buffer.subarray(1)])).toBe(-PipeErrno.AGAIN)
    pipe.pumpRelay()
    expect(second.tryRead([buffer.subarray(1)])).toBe(3)
    expect(Array.from(buffer)).toEqual([65, 66, 67, 68])
    pipe.pumpRelay()
    expect(second.tryRead([buffer])).toBe(0)
    second.close()
    expect(pipe.closed).toBe(true)
    expect(registry.cellsInUse).toBe(0)
  } finally {
    pipe.dispose()
  }
})

import * as fc from "@shaulavo/standards/dist/fast-check.js"
import { afterEach, expect, test } from "bun:test"
import {
  PipeController,
  PipeErrno,
  pipeLayoutOf,
  pipeReservationBytes,
  pipeSharedPagesInUse,
  type PipeEndpoint,
} from "../proc/pipes.js"

const PIPE_BUF = 4096
const controllers: PipeController[] = []
function disposeControllers(): void {
  for (const controller of controllers.splice(0)) controller.dispose()
}
afterEach(disposeControllers)
function controller(options: ConstructorParameters<typeof PipeController>[0] = {}) {
  const pipe = new PipeController({ relay: "manual", ...options })
  controllers.push(pipe)
  return pipe
}
// Large histories exercise repeated page reuse. Allow shrinking all the way to one action.
function traffic<T>(
  action: fc.Arbitrary<T>,
  maxLength: number,
  check: (steps: readonly T[]) => void,
): void {
  const steps = fc.array(action, { maxLength, size: "max" })
  fc.assert(fc.property(steps, check).afterEach(disposeControllers), {
    seed: 8,
    numRuns: 2,
    unbiased: true,
  })
}

/** Each byte names its writer (top two bits) and that writer's byte counter (low six). */
class Streams {
  private readonly written: number[]
  private readonly read: number[]
  constructor(writers: number) {
    this.written = Array.from({ length: writers }, () => 0)
    this.read = Array.from({ length: writers }, () => 0)
  }
  payload(writer: number, length: number): Uint8Array {
    const bytes = new Uint8Array(length)
    for (let index = 0; index < length; index++)
      bytes[index] = (writer << 6) | ((this.written[writer]! + index) & 63)
    return bytes
  }
  wrote(writer: number, count: number): void {
    this.written[writer]! += count
  }
  write(endpoint: PipeEndpoint, writer: number, length: number, atomic = PIPE_BUF): void {
    const count = endpoint.tryWrite([this.payload(writer, length)])
    if (count === -PipeErrno.AGAIN) return
    if (count <= 0 || count > length || (length <= atomic && count !== length))
      throw new Error(`writer ${writer} accepted ${count} of ${length} bytes`)
    this.wrote(writer, count)
  }
  /** One read returns bytes of exactly one write, in that writer's order. */
  check(bytes: Uint8Array): void {
    const writer = bytes[0]! >> 6
    let counter = this.read[writer]!
    if (writer >= this.written.length || counter + bytes.length > this.written[writer]!)
      throw new Error(`read beyond writer ${writer}'s accepted bytes`)
    for (let index = 0; index < bytes.length; index++, counter++) {
      if (bytes[index] === ((writer << 6) | (counter & 63))) continue
      throw new Error(`byte ${index} of a ${bytes.length}-byte read is ${bytes[index]}`)
    }
    this.read[writer] = counter
  }
  get pending(): number {
    return this.written.reduce((total, count, writer) => total + count - this.read[writer]!, 0)
  }
}
function drain(reader: PipeEndpoint, streams: Streams): void {
  const buffer = new Uint8Array(70000)
  for (let idle = 0; streams.pending > 0 && idle < 8;) {
    const count = reader.tryRead([buffer])
    if (count > 0) {
      streams.check(buffer.subarray(0, count))
      idle = 0
      continue
    }
    expect(count).toBe(-PipeErrno.AGAIN)
    idle++
  }
  expect(streams.pending).toBe(0)
}

test("a default pipe reserves about a tenth of its former 2.5 MiB, whatever its slot count", () => {
  const pipe = controller()
  const reader = pipe.retain(1, "read")
  const bytes = reader.handle().buffer.byteLength
  expect(bytes).toBe(pipeReservationBytes())
  expect(bytes).toBeLessThan(300 * 1024)
  // Payload pages no longer scale with slots: each extra writer slot adds 10 KiB of
  // reserved pages, and a reader slot only its 320-byte header and page tables.
  expect(pipeReservationBytes({ maxReaders: 32 }) - bytes).toBe(16 * 320)
  expect(pipeReservationBytes({ maxWriters: 32 }) - bytes).toBeLessThan(16 * 11 * 1024)
})

test("small and large writes return every shared page once drained", () => {
  const action = fc.record({
    length: fc.oneof(
      { weight: 2, arbitrary: fc.integer({ min: 1, max: 300 }) },
      { weight: 1, arbitrary: fc.integer({ min: 1, max: 70000 }) },
    ),
    flush: fc.integer({ min: 0, max: 3 }).map((value) => value === 0),
  })
  traffic(action, 6000, (steps) => {
    const pipe = controller()
    const reader = pipe.retain(1, "read"),
      writer = pipe.retain(2, "write")
    const streams = new Streams(1)
    for (const { length, flush } of steps) {
      streams.write(writer, 0, length)
      if (flush) drain(reader, streams)
    }
    drain(reader, streams)
    // An idle writer may keep the one partly used page it wrote last, but a reserved one.
    expect(pipeSharedPagesInUse(reader.handle())).toEqual({ bytes: 0, records: 0 })
  })
})

test("drained idle writers retain at most one page per pool and release it on reuse", () => {
  const pipe = controller()
  const reader = pipe.retain(1, "read")
  const handle = reader.handle()
  const { pageBytes, recordPage } = pipeLayoutOf(handle)
  const idle = Array.from({ length: handle.maxWriters - 1 }, (_, i) => pipe.retain(i + 2, "write"))
  const active = pipe.retain(handle.maxWriters + 1, "write")
  const streams = new Streams(1)
  const write = (writer: PipeEndpoint, length: number) => {
    const count = writer.tryWrite([streams.payload(0, length)])
    expect(count).toBe(length)
    streams.wrote(0, count)
  }

  // Fill both private pages and a shared page in both pools, then start a fourth page.
  for (const [index, writer] of idle.entries()) {
    const before = pipeSharedPagesInUse(handle)
    for (let record = 0; record < 3 * recordPage; record++) write(writer, pageBytes / recordPage)
    write(writer, 1)
    const loaded = pipeSharedPagesInUse(handle)
    expect(loaded.bytes).toBeGreaterThanOrEqual(before.bytes + 2)
    expect(loaded.records).toBeGreaterThanOrEqual(before.records + 2)
    drain(reader, streams)
    const drained = pipeSharedPagesInUse(handle)
    expect(drained.bytes).toBeLessThanOrEqual(index + 1)
    expect(drained.records).toBeLessThanOrEqual(index + 1)
  }

  // The last writer still has two private pages and at least one shared page.
  write(active, 3 * pageBytes)
  drain(reader, streams)
  for (const writer of idle) write(writer, 1)
  drain(reader, streams)
  expect(pipeSharedPagesInUse(handle)).toEqual({ bytes: 0, records: 0 })
  write(active, handle.capacity)
  drain(reader, streams)
})

test("a writer can always write PIPE_BUF bytes while others hold every shared page", () => {
  const pipe = controller()
  const reader = pipe.retain(1, "read")
  const writers = [2, 3, 4, 5].map((pid) => pipe.retain(pid, "write"))
  const streams = new Streams(4)
  for (const [index, writer] of writers.slice(0, 3).entries()) {
    for (;;) {
      const count = writer.tryWrite([streams.payload(index, 65536)])
      if (count < 0) break
      streams.wrote(index, count)
    }
  }
  expect(streams.pending).toBeGreaterThanOrEqual(65536)
  // Writers leave the delivery reserve and write into their own reserved pages.
  const shared = pipeSharedPagesInUse(reader.handle()).bytes
  expect(shared).toBe(16)
  expect(writers[3]!.tryWrite([streams.payload(3, 4096)])).toBe(4096)
  streams.wrote(3, 4096)
  drain(reader, streams)
})

test("an atomic write that cannot get its pages leaves none behind", () => {
  const pipe = controller()
  const reader = pipe.retain(1, "read")
  const greedy = pipe.retain(2, "write"),
    other = pipe.retain(3, "write")
  const streams = new Streams(2)
  for (;;) {
    const count = greedy.tryWrite([streams.payload(0, 65536)])
    if (count < 0) break
    streams.wrote(0, count)
  }
  // Odd sizes leave each write straddling pages until the other writer runs out of them.
  for (;;) {
    const before = pipeSharedPagesInUse(reader.handle())
    const count = other.tryWrite([streams.payload(1, 4000)])
    if (count > 0) {
      streams.wrote(1, count)
      continue
    }
    expect(count).toBe(-PipeErrno.AGAIN)
    expect(pipeSharedPagesInUse(reader.handle())).toEqual(before)
    break
  }
  expect(streams.pending).toBeLessThan(65536 + 6 * 4096)
  drain(reader, streams)
  expect(other.tryWrite([streams.payload(1, 4096)])).toBe(4096)
  streams.wrote(1, 4096)
  drain(reader, streams)
})

test("relay deliveries progress while writers hold every shared page they may take", () => {
  const pipe = controller()
  const first = pipe.retain(1, "read"),
    second = first.forProcess(2)
  expect(pipe.mode).toBe("relay")
  const writers = [3, 4, 5].map((pid) => pipe.retain(pid, "write"))
  const streams = new Streams(3)
  for (const [index, writer] of writers.entries()) {
    for (;;) {
      const count = writer.tryWrite([streams.payload(index, 65536)])
      if (count < 0) break
      streams.wrote(index, count)
    }
  }
  const buffer = new Uint8Array(65536)
  for (let round = 0; round < 200 && streams.pending > 0; round++) {
    for (const reader of [first, second]) {
      const count = reader.tryRead([buffer])
      if (count > 0) streams.check(buffer.subarray(0, count))
    }
    pipe.pumpRelay()
  }
  expect(streams.pending).toBe(0)
})

test.each([8, 64, 4096, 8192, 65536])(
  "multi-writer traffic keeps every write whole and ordered (capacity %i)",
  (capacity) => {
    const action = fc.record({
      writer: fc.integer({ min: 0, max: 2 }),
      length: fc.oneof(
        { weight: 4, arbitrary: fc.integer({ min: 1, max: Math.max(2, capacity >> 3) }) },
        { weight: 1, arbitrary: fc.integer({ min: 1, max: capacity * 2 }) },
      ),
      readSize: fc.integer({ min: 1, max: capacity * 2 }),
    })
    traffic(action, 12000, (steps) => {
      const pipe = controller({ capacity, maxWriters: 4, maxReaders: 2 })
      const reader = pipe.retain(1, "read")
      const writers = [2, 3, 4].map((pid) => pipe.retain(pid, "write"))
      const streams = new Streams(3)
      const atomic = Math.min(PIPE_BUF, capacity)
      const buffer = new Uint8Array(capacity * 2)
      for (const { writer, length, readSize } of steps) {
        streams.write(writers[writer]!, writer, length, atomic)
        const read = reader.tryRead([buffer.subarray(0, readSize)])
        if (read > 0) streams.check(buffer.subarray(0, read))
      }
      drain(reader, streams)
      for (const [index, writer] of writers.entries()) {
        // A write into an empty ring returns any partly used shared page first.
        expect(writer.tryWrite([streams.payload(index, 1)])).toBe(1)
        streams.wrote(index, 1)
      }
      drain(reader, streams)
      expect(pipeSharedPagesInUse(reader.handle())).toEqual({ bytes: 0, records: 0 })
    })
  },
)

test("relay traffic delivers every byte exactly once and in order", () => {
  const action = fc.record({
    length: fc.integer({ min: 1, max: 3000 }),
    readSize: fc.integer({ min: 1, max: 5000 }),
    reader: fc.integer({ min: 0, max: 2 }),
    pump: fc.boolean(),
  })
  traffic(action, 8000, (steps) => {
    const pipe = controller({ capacity: 8192 })
    const readers = [pipe.retain(1, "read")]
    readers.push(readers[0]!.forProcess(2), readers[0]!.forProcess(3))
    expect(pipe.mode).toBe("relay")
    const writer = pipe.retain(4, "write")
    const streams = new Streams(1)
    for (const { length, readSize, reader, pump } of steps) {
      streams.write(writer, 0, length)
      const buffer = new Uint8Array(readSize)
      const read = readers[reader]!.tryRead([buffer])
      if (read > 0) streams.check(buffer.subarray(0, read))
      if (pump) pipe.pumpRelay()
    }
    drainRelay(pipe, readers, streams)
  })
})

function drainRelay(pipe: PipeController, readers: readonly PipeEndpoint[], streams: Streams) {
  for (let round = 0; round < 500 && streams.pending > 0; round++) {
    for (const reader of readers) {
      const buffer = new Uint8Array(4096)
      const read = reader.tryRead([buffer])
      if (read > 0) streams.check(buffer.subarray(0, read))
    }
    pipe.pumpRelay()
  }
  expect(streams.pending).toBe(0)
}

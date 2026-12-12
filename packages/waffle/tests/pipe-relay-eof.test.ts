import { afterEach, expect, test } from "bun:test"
import { PipeDirection } from "../core/slot-kind.js"
import { PipeControl } from "../proc/pipe/control.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { PipeController, PipeErrno, pipeRingOffset, type PipeEndpoint } from "../proc/pipes.js"
import { PipeRealm, plainRealm } from "./fixtures/pipe-interleave.ts"

const controllers: PipeController[] = []
afterEach(() => {
  for (const pipe of controllers.splice(0)) pipe.dispose()
})

const byte = new Uint8Array([80])
const again = -PipeErrno.AGAIN

/** A second process inherits both ends before releasing its reservations without binding. */
function inheritedPipe() {
  const page = new PipeRealm()
  const pipe = new page.pipes.PipeController({ relay: "manual" })
  controllers.push(pipe)
  const reader = plainRealm.adopt(pipe.retain(2, PipeDirection.READ))
  const writer = plainRealm.adopt(pipe.retain(2, PipeDirection.WRITE))
  const kernel = new SharedPipe(pipe.sharedHandle())
  const childReader = kernel.reserve(3, PipeDirection.READ)
  const childWriter = kernel.reserve(3, PipeDirection.WRITE)
  kernel.release(childWriter)
  kernel.release(childReader)
  expect(pipe.mode).toBe("relay")
  return { pipe, page, reader, writer, kernel }
}

function expectDrained(reader: PipeEndpoint) {
  const readiness = reader.readiness()
  const count = reader.tryRead([new Uint8Array(1)])
  expect({ count, readiness }).toEqual({
    count: 0,
    readiness: { readable: true, writable: false, hangup: true, nbytes: 0 },
  })
}

/** Run another realm once, just before this reader samples the selected word. */
function interleave(reader: PipeEndpoint, offset: number, index: number, run: () => void) {
  const guest = new PipeRealm()
  const endpoint = guest.adopt(reader)
  const { buffer } = endpoint.handle()
  const { load } = guest.atomics
  guest.atomics.load = ((array: Int32Array, at: number) => {
    if (array.buffer === buffer && array.byteOffset === offset && at === index) {
      guest.atomics.load = load
      run()
    }
    return load(array, at)
  }) as typeof load
  return endpoint
}

test("the last writer closes an empty relay before the first pump", () => {
  const { reader, writer } = inheritedPipe()
  writer.close()
  expectDrained(reader)
})

test("the last writer closes a drained relay without another pump", () => {
  const { pipe, reader, writer } = inheritedPipe()
  const output = new Uint8Array(1)
  expect(writer.tryWrite([byte])).toBe(1)
  expect(reader.tryRead([output])).toBe(again)
  pipe.pumpRelay()
  expect(reader.tryRead([output])).toBe(1)
  expect(output).toEqual(byte)
  expect(reader.tryRead([output])).toBe(again)
  expect(reader.readiness()).toMatchObject({ readable: false, hangup: false, nbytes: 0 })
  writer.close()
  expectDrained(reader)
})

test("an unbound writer reservation keeps a relayed reader waiting", () => {
  const { kernel, reader, writer } = inheritedPipe()
  const reservation = kernel.reserve(4, PipeDirection.WRITE)
  writer.close()
  expect(reader.tryRead([new Uint8Array(1)])).toBe(again)
  expect(reader.readiness()).toMatchObject({ readable: false, hangup: false, nbytes: 0 })
  kernel.release(reservation)
  expectDrained(reader)
})

test("reads and polls recheck the writer slot across last close and reuse", () => {
  const pipe = new PipeController({ relay: "manual", maxWriters: 2 })
  controllers.push(pipe)
  const reader = pipe.retain(1, PipeDirection.READ)
  pipe.retain(2, PipeDirection.READ).close()
  const first = pipe.retain(2, PipeDirection.WRITE)
  const second = pipe.retain(3, PipeDirection.WRITE)
  const output = new Uint8Array(1)
  expect(pipe.mode).toBe("relay")
  expect(reader.tryRead([output])).toBe(again)
  first.close()
  expect(reader.readiness()).toMatchObject({ readable: false, hangup: false, nbytes: 0 })
  second.close()
  expect(reader.tryRead([output])).toBe(0)

  const next = pipe.retain(5, PipeDirection.WRITE)
  expect(next.handle().slot).toBe(second.handle().slot)
  expect(next.handle().incarnation).toBeGreaterThan(second.handle().incarnation)
  expect(reader.readiness()).toMatchObject({ readable: false, hangup: false, nbytes: 0 })
  next.close()
  expect(reader.tryRead([output])).toBe(0)
  expectDrained(reader)
})

test("the last byte prevents EOF in the source, in flight, staged and in another reader", () => {
  const { pipe, page, reader, writer } = inheritedPipe()
  const other = reader.forProcess(4)
  const output = new Uint8Array(1)
  const pending = { readable: true, hangup: false, nbytes: 1 }
  expect(writer.tryWrite([byte])).toBe(1)
  writer.close()
  expect(reader.readiness()).toMatchObject(pending)
  expect(reader.tryRead([output])).toBe(again)
  // The relay has consumed the source but has yet to publish its staged count.
  page.pause("relay.staged", () => {
    expect(reader.tryRead([output])).toBe(again)
  })
  page.pause("relay.deliver", () => {
    expect(reader.readiness()).toMatchObject(pending)
    expect(reader.tryRead([output])).toBe(again)
  })
  pipe.pumpRelay()
  expect(page.settled).toBe(true)
  expect(other.readiness()).toMatchObject(pending)
  expect(other.tryRead([output])).toBe(again)
  expect(reader.tryRead([output])).toBe(1)
  expect(output).toEqual(byte)
  expectDrained(other)
})

test("an empty read overlapping a complete delivery transfer cannot lose the byte to EOF", () => {
  const { pipe, reader, writer } = inheritedPipe()
  const other = reader.forProcess(4)
  const output = new Uint8Array(1)
  expect(writer.tryWrite([byte])).toBe(1)
  writer.close()
  expect(other.tryRead([output])).toBe(again)
  pipe.pumpRelay()
  expect(reader.tryRead([output])).toBe(again)

  // Move the byte from the later slot to the already scanned one. Both slots look empty.
  const endpoint = interleave(reader, pipeRingOffset(other.handle()), 0, () => pipe.pumpRelay())
  expect(endpoint.tryRead([output])).toBe(again)
  expect(endpoint.tryRead([output])).toBe(1)
  expect(output).toEqual(byte)
  expectDrained(endpoint)
})

test("readiness rechecks bytes when a writer writes and closes during the first count", () => {
  const { reader, writer } = inheritedPipe()
  const endpoint = interleave(reader, 0, PipeControl.STAGED, () => {
    expect(writer.tryWrite([byte])).toBe(1)
    writer.close()
  })
  expect(endpoint.readiness().hangup).toBe(false)
  expect(endpoint.readiness()).toMatchObject({ readable: true, hangup: false, nbytes: 1 })
})

test("a writer admitted after the source scan invalidates an empty read", () => {
  const { pipe, reader, writer } = inheritedPipe()
  writer.close()
  const endpoint = interleave(reader, 0, PipeControl.STAGED, () => {
    const next = pipe.retain(4, PipeDirection.WRITE)
    expect(next.tryWrite([byte])).toBe(1)
    next.close()
  })
  const output = new Uint8Array(1)
  expect(endpoint.tryRead([output])).toBe(again)
  pipe.pumpRelay()
  expect(endpoint.tryRead([output])).toBe(1)
  expect(output).toEqual(byte)
  expectDrained(endpoint)
})

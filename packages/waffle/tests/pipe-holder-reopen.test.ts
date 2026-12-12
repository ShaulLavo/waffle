import { afterEach, expect, test } from "bun:test"
import { ENFILE } from "../core/control/errno.ts"
import { PipeDirection } from "../core/slot-kind.js"
import { KERNEL_FIFO_HOLDER_PID as HOLDER } from "../proc/identity.js"
import { INCARNATION_SHIFT, LAST_INCARNATION, RING_EPOCH_AT } from "../proc/pipe/ring.js"
import type { PipeController as ProductionPipeController, PipeReservation } from "../proc/pipes.js"
import { isolatedPipes } from "./fixtures/pipes-intrinsics.ts"

// A FIFO's pipe has one reserving process, its kernel holder, which keeps one home ring per
// direction. When the last opener in a direction closes, that ring freezes; the next opener
// reopens it in place. A held reader keeps reading across writers that come and go.
const { pipes, hooks } = isolatedPipes()
const { PipeController, PipePublicationRegistry, SharedPipe, pipeRingOffset } = pipes
type PipeController = ProductionPipeController
type Endpoint = ReturnType<PipeController["retain"]>

const PAUSE = hooks.pipePause
const controllers: PipeController[] = []
afterEach(() => {
  hooks.pipePause = PAUSE
  for (const controller of controllers.splice(0)) controller.dispose()
})

function fifoPipe(options: ConstructorParameters<typeof PipeController>[0] = {}) {
  const pipe = new PipeController({ relay: "manual", capacity: 64, reopenable: true, ...options })
  controllers.push(pipe)
  return { pipe, shared: new SharedPipe(pipe.sharedHandle()) }
}
type Fifo = ReturnType<typeof fifoPipe>
function cell(): SharedArrayBuffer {
  return new SharedArrayBuffer(4)
}
async function reopen(fifo: Fifo, mode: PipeDirection): Promise<PipeReservation | undefined> {
  return fifo.shared.reopenHolderSlot(HOLDER, mode, new AbortController().signal)
}
async function open(fifo: Fifo, mode: PipeDirection): Promise<Endpoint> {
  const reservation = await reopen(fifo, mode)
  if (!reservation) throw new Error("the pipe closed")
  return fifo.pipe.bind(reservation, cell(), cell())
}
function write(writer: Endpoint, text: string): void {
  expect(writer.tryWrite([new TextEncoder().encode(text)])).toBe(text.length)
}
/** Read until `expected` arrives or EOF, pumping the relay between attempts. */
function receive(fifo: Fifo, reader: Endpoint, expected: string, size = 64): string {
  const buffer = new Uint8Array(size)
  let text = ""
  for (let round = 0; round < 64 && text.length < expected.length; round++) {
    const result = reader.tryRead([buffer])
    if (result > 0) text += new TextDecoder().decode(buffer.subarray(0, result))
    else fifo.pipe.pumpRelay()
  }
  return text
}
/** What the reader sees once the relay has settled: EOF (0) or AGAIN. */
function settledRead(fifo: Fifo, reader: Endpoint): number {
  for (let round = 0; round < 4; round++) fifo.pipe.pumpRelay()
  return reader.tryRead([new Uint8Array(8)])
}
/**
 * Reopen the reader once while a writer holds the pipe, which puts it in relay mode. With no
 * opener left at all the pipe retires instead, and the next open needs a fresh one.
 */
async function relayReader(fifo: Fifo): Promise<{ reader: Endpoint; writer: Endpoint }> {
  const writer = await open(fifo, PipeDirection.WRITE)
  ;(await open(fifo, PipeDirection.READ)).close()
  const reader = await open(fifo, PipeDirection.READ)
  expect(fifo.pipe.mode).toBe("relay")
  return { reader, writer }
}

test("a held reader reads a writer that opens after the first one closed", async () => {
  const fifo = fifoPipe()
  const reader = await open(fifo, PipeDirection.READ)
  const first = await open(fifo, PipeDirection.WRITE)
  write(first, "a")
  first.close()
  expect(receive(fifo, reader, "a")).toBe("a")
  expect(reader.tryRead([new Uint8Array(8)])).toBe(0)
  const second = await open(fifo, PipeDirection.WRITE)
  write(second, "b")
  expect(receive(fifo, reader, "b")).toBe("b")
  second.close()
})

test("a relayed reader's stopped delivery restarts when a writer returns", async () => {
  const fifo = fifoPipe()
  const { reader, writer: held } = await relayReader(fifo)
  held.close()
  expect(settledRead(fifo, reader)).toBe(0)
  for (let round = 0; round < 32; round++) {
    const writer = await open(fifo, PipeDirection.WRITE)
    write(writer, `w${round}`)
    writer.close()
    expect(receive(fifo, reader, `w${round}`)).toBe(`w${round}`)
    expect(settledRead(fifo, reader)).toBe(0)
  }
  expect(fifo.pipe.closed).toBe(false)
})

test("seeing EOF before the relay pumps leaves a held reader open to the next writer", async () => {
  const fifo = fifoPipe()
  const { reader, writer } = await relayReader(fifo)
  const output = new Uint8Array(1)
  writer.close()
  expect(reader.tryRead([output])).toBe(0)
  expect(reader.readiness()).toMatchObject({ readable: true, hangup: true, nbytes: 0 })
  const next = await open(fifo, PipeDirection.WRITE)
  expect(reader.readiness()).toMatchObject({ readable: false, hangup: false, nbytes: 0 })
  expect(reader.tryRead([output])).toBe(-pipes.PipeErrno.AGAIN)
  write(next, "b")
  next.close()
  expect(reader.tryRead([output])).toBe(-pipes.PipeErrno.AGAIN)
  fifo.pipe.pumpRelay()
  expect(reader.tryRead([output])).toBe(1)
  expect(new TextDecoder().decode(output)).toBe("b")
  expect(reader.tryRead([output])).toBe(0)
})

/** Reads until `expected` arrives, noting each read: its text, or 0 for an end of file. */
function readsUntil(fifo: Fifo, reader: Endpoint, expected: string): (string | 0)[] {
  const buffer = new Uint8Array(16)
  const reads: (string | 0)[] = []
  let text = ""
  for (let round = 0; round < 64 && text !== expected; round++) {
    const result = reader.tryRead([buffer])
    if (result > 0) {
      const chunk = new TextDecoder().decode(buffer.subarray(0, result))
      reads.push(chunk)
      text += chunk
      continue
    }
    if (result === 0) reads.push(0)
    fifo.pipe.pumpRelay()
  }
  expect(text).toBe(expected)
  return reads
}

/**
 * The ring alone may still report the earlier writer's end of file between the writers' bytes, never
 * once the second writer's are read. A FIFO reader never sees that one: while a writer is open, the
 * kernel's relay turns it into a wait, as Linux's `pipe_read` returns 0 only with no writers
 * (`fifo-open.test.ts`).
 */
function noEndOfFileAfter(reads: readonly (string | 0)[], marker: string): void {
  const seen = reads.findIndex((read) => read !== 0 && read.includes(marker))
  expect(reads.slice(seen).includes(0)).toBe(false)
}

test("delivery that ends between two writers leaves the held reader both, in order", async () => {
  const fifo = fifoPipe()
  const { reader, writer: first } = await relayReader(fifo)
  write(first, "a")
  first.close()
  // The relay delivers `a` and ends delivery before the reader has read anything.
  for (let round = 0; round < 4; round++) fifo.pipe.pumpRelay()
  const second = await open(fifo, PipeDirection.WRITE)
  write(second, "b")
  const reads = readsUntil(fifo, reader, "ab")
  noEndOfFileAfter(reads, "b")
  second.close()
})

test("a restart that races a read of the earlier writer's bytes waits until they are read", async () => {
  const fifo = fifoPipe()
  const { reader, writer: first } = await relayReader(fifo)
  write(first, "a")
  first.close()
  for (let round = 0; round < 4; round++) fifo.pipe.pumpRelay()
  const second = await open(fifo, PipeDirection.WRITE)
  let raced = false
  // The second writer's bytes and the relay's restart land while the reader copies `a` out.
  hooks.pipePause = (point) => {
    if (point !== "read.loaded" || raced) return
    raced = true
    write(second, "b")
    for (let round = 0; round < 4; round++) fifo.pipe.pumpRelay()
  }
  const reads = readsUntil(fifo, reader, "ab")
  expect(raced).toBe(true)
  expect(reads[0]).toBe("a")
  noEndOfFileAfter(reads, "b")
  second.close()
})

test("a plain pipe's stopped delivery stays final", async () => {
  const fifo = fifoPipe({ reopenable: false })
  const { reader, writer: first } = await relayReader(fifo)
  first.close()
  expect(settledRead(fifo, reader)).toBe(0)
  const second = await open(fifo, PipeDirection.WRITE)
  write(second, "b")
  expect(settledRead(fifo, reader)).toBe(0)
})

test("a delivery restart refuses a reader that closed", async () => {
  const fifo = fifoPipe()
  const { reader, writer: first } = await relayReader(fifo)
  first.close()
  expect(settledRead(fifo, reader)).toBe(0)
  // A writer returns, but the reader closes before the relay looks.
  const writer = await open(fifo, PipeDirection.WRITE)
  reader.close()
  for (let round = 0; round < 4; round++) fifo.pipe.pumpRelay()
  // The closed reader's ring stays stopped, so the next reader can still reopen it.
  const next = await open(fifo, PipeDirection.READ)
  write(writer, "c")
  expect(receive(fifo, next, "c")).toBe("c")
})

test("the next reader reads the rest of a write the last one left unread", async () => {
  const fifo = fifoPipe()
  const { reader, writer } = await relayReader(fifo)
  write(writer, "hello")
  expect(reader.tryRead([new Uint8Array(8)])).toBeLessThan(0)
  fifo.pipe.pumpRelay()
  // The delivery ring holds all five bytes; the reader takes two and leaves.
  expect(receive(fifo, reader, "he", 2)).toBe("he")
  reader.close()
  const next = reopen(fifo, PipeDirection.READ)
  for (let round = 0; round < 4; round++) fifo.pipe.pumpRelay()
  const reservation = await next
  expect(reservation).toBeDefined()
  expect(receive(fifo, fifo.pipe.bind(reservation!, cell(), cell()), "llo")).toBe("llo")
})

test("a home slot at its last incarnation refuses the next reopen with ENFILE", async () => {
  const fifo = fifoPipe()
  const reader = await open(fifo, PipeDirection.READ)
  const writer = await open(fifo, PipeDirection.WRITE)
  const slot = writer.handle().slot
  writer.close()
  const offset = pipeRingOffset({ ...writer.handle(), mode: PipeDirection.WRITE, slot })
  const epoch = new Int32Array(fifo.pipe.sharedHandle().buffer, offset + RING_EPOCH_AT, 1)
  Atomics.store(epoch, 0, LAST_INCARNATION << INCARNATION_SHIFT)
  const error = await reopen(fifo, PipeDirection.WRITE).catch((caught: unknown) => caught)
  expect(error).toMatchObject({ errno: ENFILE })
  reader.close()
})

test("a failed cursor allocation leaves the home slot reopenable", async () => {
  const registry = new PipePublicationRegistry({ maxCells: 5 })
  registry.registerProcess(HOLDER)
  const fifo = fifoPipe({ registry, maxWriters: 1, maxReaders: 1 })
  const reader = await open(fifo, PipeDirection.READ)
  const first = await open(fifo, PipeDirection.WRITE)
  write(first, "a")
  first.close()
  // The reopen needs a fifth cell before it drops the old one; take it first.
  const filler = registry.allocate(HOLDER)
  const error = await reopen(fifo, PipeDirection.WRITE).catch((caught: unknown) => caught)
  expect(error).toMatchObject({ errno: ENFILE })
  registry.leave(filler)
  const second = await open(fifo, PipeDirection.WRITE)
  write(second, "b")
  expect(receive(fifo, reader, "ab")).toBe("ab")
})

/** Release the reader at the reopen's barrier, and let retirement try there when `retire`. */
async function reopenAgainstRetirement(retire: boolean) {
  const fifo = fifoPipe()
  const reader = await open(fifo, PipeDirection.READ)
  ;(await open(fifo, PipeDirection.WRITE)).close()
  let fired = false
  let retired = false
  hooks.pipePause = (point) => {
    if (point !== "reclaim.advanced" || fired) return
    fired = true
    reader.close()
    if (retire) retired = fifo.shared.closed
  }
  const reservation = await reopen(fifo, PipeDirection.WRITE)
  expect(fired).toBe(true)
  return { fifo, reservation, retired }
}

test("retirement that wins against a reopen leaves the open a closed pipe", async () => {
  const { fifo, reservation, retired } = await reopenAgainstRetirement(true)
  expect(retired).toBe(true)
  expect(reservation).toBeUndefined()
  expect(fifo.shared.closed).toBe(true)
})

test("a reopen that wins against retirement keeps the pipe live", async () => {
  const { fifo, reservation } = await reopenAgainstRetirement(false)
  expect(reservation).toBeDefined()
  expect(fifo.shared.closed).toBe(false)
  fifo.pipe.bind(reservation!, cell(), cell()).close()
  expect(fifo.shared.closed).toBe(true)
})

test("a cancelled reopen gives up while the slot refuses it", async () => {
  const fifo = fifoPipe()
  const { reader, writer } = await relayReader(fifo)
  write(writer, "x")
  expect(reader.tryRead([new Uint8Array(8)])).toBeLessThan(0)
  fifo.pipe.pumpRelay()
  reader.close()
  // The relay never recovers the closed reader's byte, so the reopen keeps waiting.
  const controller = new AbortController()
  const pending = fifo.shared.reopenHolderSlot(HOLDER, PipeDirection.READ, controller.signal)
  controller.abort(new Error("cancelled"))
  expect(pending).rejects.toThrow("cancelled")
})

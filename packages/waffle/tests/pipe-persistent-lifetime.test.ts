import { expect, setDefaultTimeout, test } from "bun:test"
import {
  type PipeEndpoint,
  PipeController,
  PipeErrno,
  PipePublicationRegistry,
  attachPipeEndpoint,
  pipeReservationBytes,
} from "../proc/pipes.js"

/**
 * Hang cap for the 3001-writer loops. The registry loop takes 1.3 to 4 s on CI runners and once
 * passed Bun's 5 s default, which then acted as a timing assertion. This only catches a hang.
 */
const PIPE_LIFETIME_TEST_MS = 60_000
setDefaultTimeout(PIPE_LIFETIME_TEST_MS)

const byte = new Uint8Array([120])

test("one registry-backed worker pipe survives 3001 inherited writer identities", () => {
  const registry = new PipePublicationRegistry()
  registry.registerProcess(1)
  const pipe = new PipeController({ registry, relay: "manual" })
  const reader = pipe.retain(1, "read"),
    writer = pipe.retain(1, "write")
  const backing = registry.handle().buffer
  const allocated = new Int32Array(backing, 0, 1)
  const initialCells = Atomics.load(allocated, 0)
  const initialBytes = backing.byteLength
  let stale: PipeEndpoint | undefined
  try {
    for (let index = 0; index < 3001; index++) {
      const pid = index + 2
      registry.registerProcess(pid)
      const child = writer.forProcess(pid)
      const attached = attachPipeEndpoint(structuredClone(child.handle()))
      stale ??= attached
      expect(attached.tryWrite([byte])).toBe(1)
      expect(reader.tryRead([new Uint8Array(1)])).toBe(1)
      if (index % 2 === 0) attached.close()
      else registry.revoke(pid)
      registry.collectProcess(pid)
      expect(stale.tryWrite([byte])).toBe(-PipeErrno.BADF)
      expect(attached.handle().buffer.byteLength).toBe(pipeReservationBytes())
      expect(backing.byteLength).toBe(initialBytes)
      // One publication cell per child; a fresh direct writer slot also binds a reader
      // lease. A reclaimed slot returns the cell it replaces, so usage stops at 15 slots.
      const slots = Math.min(index + 1, 15)
      expect(Atomics.load(allocated, 0)).toBeLessThanOrEqual(initialCells + 2 * slots + 1)
      expect(registry.cellsInUse).toBe(initialCells + 2 * slots)
      expect(registry.processCount).toBe(1)
    }
    expect(writer.tryWrite([byte])).toBe(1)
    expect(reader.tryRead([new Uint8Array(1)])).toBe(1)
    writer.close()
    expect(reader.tryRead([new Uint8Array(1)])).toBe(0)
  } finally {
    registry.collectProcess(1)
    pipe.dispose()
  }
})

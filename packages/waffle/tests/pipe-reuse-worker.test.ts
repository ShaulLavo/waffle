import { expect, test } from "bun:test"
import { WorkerImage } from "../browser/process-broker/worker-image.js"
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js"
import { initializeBootstrapClaim, retireBootstrap } from "../core/control/bootstrap-claim.ts"
import { markStarted, outcomeWord } from "../proc/outcome.js"
import {
  PipeController,
  PipeErrno,
  PipePublicationRegistry,
  attachPipeEndpoint,
  pipeReservationBytes,
  pipeRingOffset,
} from "../proc/pipes.js"
import { WorkerPipeBroker } from "../proc/worker-pipes.js"
import { workerMessage as message } from "./fixtures/worker-message.ts"
function worker() {
  return new Worker(new URL("./fixtures/pipe-reuse-worker.ts", import.meta.url))
}

async function progress(gate: Int32Array, target: number): Promise<void> {
  for (;;) {
    const observed = Atomics.load(gate, 0)
    if (observed >= target) return
    await Atomics.waitAsync(gate, 0, observed).value
  }
}

test.each(["finish", "already dead", "deadline"] as const)(
  "stopping a Worker during reader reclaim (%s) lets the writer see hangup",
  async (scenario) => {
    const registry = new PipePublicationRegistry({ processCapacity: 8, cellsPerProcess: 4 })
    for (let pid = 1; pid <= 6; pid++) registry.registerProcess(pid)
    const pipe = new PipeController({ registry, capacity: 8, maxReaders: 2, relay: "manual" })
    const old = pipe.retain(2, "read")
    const reader = pipe.retain(3, "read")
    const writer = pipe.retain(1, "write")
    old.close()
    const claim = new Int32Array(new SharedArrayBuffer(4))
    initializeBootstrapClaim(claim)
    const gate = new Int32Array(new SharedArrayBuffer(4))
    const child = worker()
    const pool = new ReadyWorkerPool()
    const pipes = new WorkerPipeBroker({ relay: "manual" })
    pipes.attach(reader.handle())
    const start = { pid: 3, parentPid: 1, job: 1, generation: 1, executable: "/reclaim", at: {} }
    const outcome = outcomeWord()
    if (scenario === "already dead") markStarted(outcome)
    const image = new WorkerImage(start, new BigInt64Array(1), claim, outcome, pipes)
    const terminate = child.terminate.bind(child)
    let terminating = false
    child.terminate = () => {
      terminating = true
      return terminate()
    }
    image.construct(
      pool,
      () => child,
      () => ({ controlAllocated() {}, stopped() {}, failed() {} }),
      undefined,
      () => {},
    )
    try {
      const paused = message(child)
      child.postMessage({
        handle: { ...reader.handle(), bootstrapClaim: claim.buffer },
        gate,
        operation: "reclaim",
      })
      expect(await paused).toBe("paused")
      expect(retireBootstrap(claim)).toBe(false)
      const hangup = writer.waitReaderHangup()
      if (scenario === "already dead") await child.terminate()
      const stopping = image.terminate(false, undefined, () => {
        pipe.revoke(3)
        pipe.revoke(4)
      })
      if (scenario === "finish" && !terminating) {
        Atomics.store(gate, 0, 1)
        Atomics.notify(gate, 0)
      }
      await stopping
      await hangup
      expect(writer.tryWrite([new Uint8Array([1])])).toBe(-PipeErrno.PIPE)
      expect(writer.readiness().hangup).toBe(true)
      const next = pipe.retain(6, "read")
      expect(next.live).toBe(true)
      expect(next.slot).toBe(scenario === "finish" ? old.slot : reader.slot)
      const byte = Uint8Array.of(7)
      expect(writer.tryWrite([byte])).toBe(1)
      const received = new Uint8Array(1)
      expect(next.tryRead([received])).toBe(-PipeErrno.AGAIN)
      pipe.pumpRelay()
      expect(next.tryRead([received])).toBe(1)
      expect(received).toEqual(byte)
      const stopped = attachPipeEndpoint({ ...writer.handle(), bootstrapClaim: claim.buffer })
      expect(() => stopped.forProcess(5)).toThrow("process image is stopping")
    } finally {
      Atomics.store(gate, 0, 1)
      Atomics.notify(gate, 0)
      if (!terminating) await terminate()
      pool.dispose()
      pipes.dispose()
      pipe.dispose()
    }
  },
  15_000,
)

test("a pre-cloned blocked Bun Worker reads 3001 reused writer lifetimes", async () => {
  const pipe = new PipeController({ relay: "manual" })
  const reader = pipe.retain(1, "read"),
    root = pipe.retain(2, "write")
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const child = worker()
  try {
    const ready = message(child)
    child.postMessage({ handle: structuredClone(reader.handle()), gate, operation: "read" })
    expect(await ready).toBe("ready")
    const completed = message(child)
    for (let pid = 3; pid < 3004; pid++) {
      const writer = root.forProcess(pid)
      expect(writer.tryWrite([new Uint8Array([123])])).toBe(1)
      await progress(gate, pid - 2)
      writer.close()
    }
    pipe.revoke(1)
    expect(await completed).toBe(3001)
    expect(root.handle().buffer.byteLength).toBe(pipeReservationBytes())
  } finally {
    pipe.revoke(1)
    await child.terminate()
    pipe.dispose()
  }
}, 15000)

for (const terminate of [false, true]) {
  test(`a physically paused Bun Worker ${terminate ? "death quarantines" : "release fences"} its writer slot`, async () => {
    const pipe = new PipeController({
      capacity: 8,
      maxWriters: terminate ? 2 : 1,
      relay: "manual",
    })
    const reader = pipe.retain(1, "read"),
      writer = pipe.retain(2, "write")
    const other = terminate ? pipe.retain(3, "write") : undefined
    const gate = new Int32Array(new SharedArrayBuffer(4))
    const handle = writer.handle()
    const offset = pipeRingOffset(handle)
    const epoch = new Int32Array(handle.buffer, offset + 36, 1)
    const owner = new Int32Array(handle.buffer, offset, 1)
    const refs = new Int32Array(handle.buffer, offset + 4, 1)
    const child = worker()
    try {
      const paused = message(child)
      child.postMessage({ handle: structuredClone(handle), gate, operation: "pause" })
      expect(await paused).toBe("paused")
      expect(Atomics.load(epoch, 0)).toBe(1)
      pipe.revoke(2)
      expect(() => pipe.retain(4, "write")).toThrow("busy")
      expect(Atomics.load(owner, 0)).toBe(2)
      expect(Atomics.load(refs, 0)).toBe(-1)
      if (terminate) await child.terminate()
      else {
        const done = message(child)
        Atomics.store(gate, 0, 1)
        Atomics.notify(gate, 0)
        expect(await done).toBe(-PipeErrno.BADF)
      }
      expect(Atomics.load(epoch, 0)).toBe(terminate ? 1 : 0)
      other?.close()
      for (let pid = 4; pid < 24; pid++) {
        const next = pipe.retain(pid, "write")
        expect(next.tryWrite([new Uint8Array([123])])).toBe(1)
        const output = new Uint8Array(1)
        expect(reader.tryRead([output])).toBe(1)
        expect(output[0]).toBe(123)
        next.close()
      }
      expect(Atomics.load(epoch, 0)).toBe(terminate ? 1 : 20 * 256)
    } finally {
      if (!terminate) {
        Atomics.store(gate, 0, 1)
        Atomics.notify(gate, 0)
      }
      await child.terminate()
      pipe.dispose()
    }
  })
}

test.each(["reader", "pump"] as const)(
  "a stop during relay promotion leaves the %s able to finish the handoff",
  async (first) => {
    const registry = new PipePublicationRegistry({ processCapacity: 8, cellsPerProcess: 4 })
    for (const pid of [1, 2, 3]) registry.registerProcess(pid)
    const pipe = new PipeController({ registry, relay: "manual" })
    const reader = pipe.retain(1, "read")
    const writer = pipe.retain(2, "write")
    const pipes = new WorkerPipeBroker({ relay: "manual" })
    pipes.attach(reader.handle())
    const claim = new Int32Array(new SharedArrayBuffer(4))
    initializeBootstrapClaim(claim)
    const start = { pid: 3, parentPid: 1, job: 1, generation: 1, executable: "/reader", at: {} }
    const image = new WorkerImage(start, new BigInt64Array(1), claim, outcomeWord(), pipes, {
      stopUnwindMs: 0,
    })
    const pool = new ReadyWorkerPool()
    const child = worker()
    const gate = new Int32Array(new SharedArrayBuffer(4))
    try {
      image.construct(
        pool,
        () => child,
        () => ({ controlAllocated() {}, stopped() {}, failed() {} }),
        undefined,
        () => {},
      )
      const input = Uint8Array.of(11, 22, 33, 44)
      const result = new Uint8Array(input.length)
      expect(writer.tryWrite([input])).toBe(input.length)
      expect(reader.tryRead([result.subarray(0, 1)])).toBe(1)
      const paused = message(child)
      child.postMessage({
        handle: { ...writer.handle(), bootstrapClaim: claim.buffer },
        gate,
        operation: "promote",
      })
      expect(await paused).toBe("selecting relay")
      expect(retireBootstrap(claim)).toBe(false)
      expect(pipe.mode).toBe("direct")
      await image.terminate(false, undefined, () => pipe.revoke(start.pid))
      // No further write or close wakes the pipe before the pinned tail is delivered.
      const tail = result.subarray(1)
      if (first === "pump") pipes.pump()
      else expect(reader.tryRead([tail])).toBe(-PipeErrno.AGAIN)
      expect(pipe.mode).toBe("relay")
      if (first === "pump") expect(reader.tryRead([tail])).toBe(-PipeErrno.AGAIN)
      pipes.pump()
      expect(reader.tryRead([tail])).toBe(tail.length)
      expect(result).toEqual(input)
      writer.close()
      expect(reader.tryRead([tail])).toBe(0)
      reader.close()
      pipes.pump()
      expect(pipes.size).toBe(0)
      expect(registry.cellsInUse).toBe(0)
    } finally {
      Atomics.store(gate, 0, 1)
      Atomics.notify(gate, 0)
      await child.terminate()
      pool.dispose()
      pipes.dispose()
      pipe.dispose()
    }
  },
  15_000,
)

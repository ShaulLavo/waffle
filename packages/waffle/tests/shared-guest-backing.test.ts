import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { Worker } from "node:worker_threads"
import {
  bytes,
  pages,
  PAGE_BYTES,
  SharedMemoryLedger,
  SharedMemoryAdmissionError,
  declareSharedMemoryPlatform,
  type SharedGuestAlias,
  type SharedGuestBacking,
  type SharedGuestStop,
  type RuntimeReservations,
  type ProcessPlan,
} from "../memory/reservations.js"
import {
  CONTROL_GRANT_BYTES,
  CONTROL_GRANT_STATE_BYTES,
  createSharedControlAllocator,
} from "../memory/control.js"
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts"

/**
 * A loaded host can stretch an owned backing Worker's start to seconds. Every reply it owes gets
 * `CHILD_LIMIT_MS`, and a test covers the most replies any test here waits for in turn: L1
 * launches three Workers and idles each before its stop.
 */
const WORKER_REPLIES = 6
setDefaultTimeout(testCap(WORKER_REPLIES))

const owner = { directory: "ledger-test-directory", pid: 1, generation: 1 }
const exit = { kind: "exited", code: 0, status: 0 } as const
const heapBytes = 512 * PAGE_BYTES
const workerBytes = CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES
const platform = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(512 * 1024 ** 2),
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
})
const shape = {
  initialPages: pages(17),
  actualMaximumPages: pages(512),
  sourceMaximumPages: pages(16_384),
}
const workers = new Set<Worker>()
const runtimes = new Set<RuntimeReservations>()
const resources = new Set<() => void>()

afterEach(async () => {
  for (const release of resources) release()
  resources.clear()
  for (const worker of workers) await worker.terminate()
  workers.clear()
  for (const runtime of runtimes) runtime.dispose()
  runtimes.clear()
})

function setup(ledger = new SharedMemoryLedger(platform)) {
  const runtime = ledger.openRuntime(platform)
  runtimes.add(runtime)
  const backing = runtime.sharedGuests.create({ owner, ...shape })
  return { ledger, runtime, backing }
}
function plan(alias: SharedGuestAlias): ProcessPlan {
  return {
    pid: owner.pid,
    executable: "shared-guest-test",
    guest: { kind: "shared-alias", alias, owner },
    group: "none",
    controls: true,
    connection: true,
  }
}
const workerSource = `
const { parentPort } = require("node:worker_threads");
let memory;
parentPort.on("message", message => {
  if (message === "idle") {
    memory = undefined;
    parentPort.postMessage("idle");
    return;
  }
  memory = message.memory;
  new Uint8Array(memory.buffer)[0] = 73;
  parentPort.postMessage(memory.buffer.byteLength);
});
`
function message(worker: Worker): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => finish(new Error("Owned backing Worker deadline")),
      CHILD_LIMIT_MS,
    )
    const cleanup = () => {
      clearTimeout(timer)
      worker.off("message", receive)
      worker.off("error", failed)
      resources.delete(cleanup)
    }
    const finish = (error: Error | null, value?: unknown) => {
      cleanup()
      if (error) reject(error)
      else resolve(value)
    }
    const receive = (value: unknown) => finish(null, value)
    const failed = (error: Error) => finish(error)
    resources.add(cleanup)
    worker.once("message", receive)
    worker.once("error", failed)
  })
}
async function launched(runtime: RuntimeReservations, alias: SharedGuestAlias) {
  const ticket = runtime.admit(plan(alias))
  const worker = new Worker(workerSource, { eval: true })
  workers.add(worker)
  const running = ticket.launched()
  const borrowed = alias.transfer()
  const ready = message(worker)
  worker.postMessage({ memory: borrowed.memory })
  expect(await ready).toBe(shape.initialPages * PAGE_BYTES)
  const lifecycle: SharedGuestStop = {
    async idle() {
      const idle = message(worker)
      worker.postMessage("idle")
      expect(await idle).toBe("idle")
    },
    terminate: () => worker.terminate(),
    cleanup() {
      if (worker.threadId !== -1) throw new Error("Worker still alive after terminate")
      workers.delete(worker)
    },
  }
  return { worker, ticket, running, lifecycle, memory: borrowed.memory }
}
function imagesFence(backing: SharedGuestBacking) {
  return backing.fence({ kind: "images", revoked: Promise.resolve() })
}

test("L1 native initial 17 grows to 512 under one 32 MiB charge and initial-first physical stop", async () => {
  const { runtime, backing } = setup()
  const initial = backing.alias(1)
  const first = backing.alias(2)
  const second = backing.alias(3)
  const initialWorker = await launched(runtime, initial)
  const firstWorker = await launched(runtime, first)
  const secondWorker = await launched(runtime, second)
  expect(firstWorker.memory).toBe(initialWorker.memory)
  expect(initialWorker.memory).toBe(secondWorker.memory)
  expect(runtime.snapshot().reservedBytes).toBe(heapBytes + 3 * workerBytes)
  expect(runtime.snapshot().sharedGuests[0]).toMatchObject({ ...shape, chargedBytes: heapBytes })
  expect(firstWorker.memory.grow(495)).toBe(17)
  expect(firstWorker.memory.buffer.byteLength).toBe(heapBytes)
  expect(() => firstWorker.memory.grow(1)).toThrow(RangeError)
  expect(runtime.snapshot().reservedBytes).toBe(heapBytes + 3 * workerBytes)
  expect(
    runtime.snapshot().holders.find((holder) => holder.scope === "shared-guest"),
  ).toMatchObject({ declaredBytes: heapBytes, grownBytes: heapBytes })
  expect(() => initialWorker.running.stopped()).toThrow("physical stop")
  await initial.stop(initialWorker.lifecycle)
  // Its control grant state went only to the stopped Worker, so the stop returns it too.
  expect(runtime.snapshot().reservedBytes).toBe(heapBytes + 2 * workerBytes)
  expect(runtime.snapshot().sharedGuests[0]?.aliases.transferred).toBe(2)
  backing.seal(exit)
  await first.stop(firstWorker.lifecycle)
  await second.stop(secondWorker.lifecycle)
  await imagesFence(backing)
  expect(backing.retire()).toEqual({ kind: "awaiting-collection" })
  expect(runtime.snapshot().awaitingReleaseBytes).toBe(heapBytes)
  expect(runtime.snapshot().debtBytes).toBe(0)
})

test("L3 kill before transfer cancels reserved admission, never a launched possible recipient", async () => {
  const { runtime, backing } = setup()
  const initial = backing.alias(1)
  const ticket = runtime.admit(plan(initial))
  expect(() => runtime.admit(plan(initial))).toThrow("already admitted")
  backing.seal(exit)
  expect(() => initial.transfer()).toThrow("sealed")
  ticket.abort()
  initial.abortBeforeTransfer()
  await backing.fence({ kind: "no-agent" })
  expect(backing.retire().kind).toBe("awaiting-collection")
  // The aborted ticket never posted its control grant state, so its charge returned too.
  expect(runtime.snapshot().reservedBytes).toBe(heapBytes)
})

test("a no-agent rollback seals admission and retires without a process outcome", async () => {
  const { runtime, backing } = setup()
  // The main image's admission was refused after its backing was created: nothing launched.
  backing.alias(1).abortBeforeTransfer()
  await backing.fence({ kind: "no-agent" })
  expect(() => backing.alias(2)).toThrow("sealed")
  expect(backing.retire()).toEqual({ kind: "awaiting-collection" })
  expect(runtime.snapshot()).toMatchObject({ awaitingReleaseBytes: heapBytes, debtBytes: 0 })
})

test("L3 uncertain transfer cannot abort, repeated failure retains only one heap holder", async () => {
  const { runtime, backing } = setup()
  const initial = backing.alias(1)
  const worker = await launched(runtime, initial)
  expect(() => initial.abortBeforeTransfer()).toThrow("cannot abort")
  initial.failed(new Error("postMessage may have transferred"))
  initial.failed(new Error("duplicate transfer failure"))
  backing.fail(new Error("duplicate aggregate failure"))
  expect(backing.retire().kind).toBe("debt")
  expect(runtime.snapshot().debtBytes).toBe(heapBytes)
  await initial.stop(worker.lifecycle)
  expect(runtime.snapshot().debtBytes).toBe(heapBytes)
  expect(
    runtime.snapshot().holders.filter((holder) => holder.scope === "shared-guest"),
  ).toHaveLength(1)
})

test("L4 a failed stop retains the heap once plus independent Worker-control debt", async () => {
  const { ledger, runtime, backing } = setup()
  const initial = backing.alias(1)
  const sibling = backing.alias(2)
  const initialWorker = await launched(runtime, initial)
  const siblingWorker = await launched(runtime, sibling)
  const allocate = createSharedControlAllocator(
    siblingWorker.ticket.control,
    siblingWorker.running.controlAllocated,
  )
  allocate(16)
  backing.seal(exit)
  const stopped = initial.stop({
    ...initialWorker.lifecycle,
    async terminate() {
      await initialWorker.lifecycle.terminate()
      throw new Error("native termination failed")
    },
  })
  const stopError: unknown = await stopped.catch((error: unknown) => error)
  expect(stopError).toBeInstanceOf(AggregateError)
  expect(initial.stop(initialWorker.lifecycle)).toBe(stopped)
  // The failed stop already retained the backing as debt, so no fence can release it.
  expect(() => imagesFence(backing)).toThrow("requires sealed admission")
  expect(siblingWorker.worker.threadId).not.toBe(-1)
  expect(runtime.snapshot().sharedGuests[0]?.fence).toBe("pending")
  expect(runtime.snapshot().debtBytes).toBe(heapBytes + CONTROL_GRANT_BYTES)
  runtime.dispose()
  const fresh = ledger.openRuntime(platform)
  runtimes.add(fresh)
  expect(fresh.snapshot().debtBytes).toBe(heapBytes + 2 * CONTROL_GRANT_BYTES)
  expect(backing.retire().kind).toBe("debt")
})

test("L5 counted bounded constructor refusal refunds provisional holder and preserves contradiction cap", () => {
  const bounded = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(3 * 1024 ** 3),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
  let constructions = 0
  const ledger = new SharedMemoryLedger(bounded, undefined, undefined, () => {
    constructions++
    throw new RangeError("counted shared Memory refusal")
  })
  const runtime = ledger.openRuntime(bounded)
  runtimes.add(runtime)
  const held = runtime.admit({
    pid: 9,
    executable: "ordinary",
    guest: {
      kind: "declared",
      memories: [{ kind: "private", origin: "defined", maximumPages: pages(1) }],
    },
    group: "none",
    controls: true,
    connection: false,
  })
  const charged = runtime.snapshot().reservedBytes
  expect(() => runtime.sharedGuests.create({ owner, ...shape })).toThrow(SharedMemoryAdmissionError)
  expect(constructions).toBe(1)
  expect(runtime.snapshot()).toMatchObject({
    reservedBytes: charged,
    effectiveBudgetBytes: charged,
    sharedGuests: [],
    platform: { kind: "bounded", source: "application" },
    contradictions: [
      { label: "guest-memory", requestedBytes: heapBytes, totalChargedBytesAfterRefund: charged },
    ],
  })
  held.abort()
  runtime.dispose()
  const fresh = ledger.openRuntime(platform)
  runtimes.add(fresh)
  expect(fresh.snapshot().effectiveBudgetBytes).toBe(charged)
  expect(fresh.snapshot().contradictions).toHaveLength(1)
})

test("same-ledger scope, directory, PID, exact alias and separate controls authenticate admission", () => {
  const { ledger, runtime, backing } = setup()
  const alias = backing.alias(1)
  const original = plan(alias)
  const before = runtime.snapshot().reservedBytes
  const fresh = ledger.openRuntime(platform)
  runtimes.add(fresh)
  expect(() => fresh.admit(original)).toThrow("scope mismatch")
  const other = new SharedMemoryLedger(platform).openRuntime(platform)
  runtimes.add(other)
  expect(() => other.admit(original)).toThrow("scope mismatch")
  expect(() => runtime.admit({ ...original, pid: 2 })).toThrow("scope mismatch")
  expect(() =>
    runtime.admit({
      ...original,
      guest: { kind: "shared-alias", alias, owner: { ...owner, directory: "stale-directory" } },
    }),
  ).toThrow("scope mismatch")
  expect(() =>
    runtime.admit({ ...original, guest: { kind: "shared-alias", alias: { ...alias }, owner } }),
  ).toThrow("scope mismatch")
  expect(() => runtime.admit({ ...original, controls: false })).toThrow("independent controls")
  expect(() => runtime.admit({ ...original, group: "join" })).toThrow("independent controls")
  expect(() => runtime.admit({ ...original, connection: false })).toThrow(
    "independent controls and a connection",
  )
  expect(runtime.snapshot().reservedBytes).toBe(before)
  expect(runtime.check(original)).toEqual({ kind: "admitted" })
  const ticket = runtime.admit(original)
  expect(() => alias.transfer()).toThrow("launch before transfer")
  expect(() => alias.abortBeforeTransfer()).toThrow("cannot abort")
  ticket.abort()
  expect(() => runtime.admit(original)).toThrow("already admitted")
  expect(() => backing.alias(1)).toThrow("already reserved")
})

test("a cross-runtime alias is refused before the plan's owner or PID is read", () => {
  const { ledger, runtime, backing } = setup()
  const alias = backing.alias(1)
  const reads: string[] = []
  const watched: ProcessPlan = {
    ...plan(alias),
    get pid(): number {
      reads.push("pid")
      throw new Error("pid read")
    },
    guest: {
      kind: "shared-alias",
      alias,
      get owner(): typeof owner {
        reads.push("owner")
        throw new Error("owner read")
      },
    },
  }
  const fresh = ledger.openRuntime(platform)
  runtimes.add(fresh)
  const other = new SharedMemoryLedger(platform).openRuntime(platform)
  runtimes.add(other)
  for (const foreign of [fresh, other]) {
    expect(() => foreign.admit(watched)).toThrow("scope mismatch")
    expect(() => foreign.check(watched)).toThrow("scope mismatch")
  }
  expect(reads).toEqual([])
  expect(() => runtime.admit(watched)).toThrow("owner read")
  expect(reads).toEqual(["owner"])
})

test("an injected shared guest allocator is called with the ledger as this", () => {
  const receivers: unknown[] = []
  const ledger = new SharedMemoryLedger(
    platform,
    undefined,
    undefined,
    function (this: unknown, input) {
      receivers.push(this)
      return new WebAssembly.Memory({
        initial: input.initialPages,
        maximum: input.actualMaximumPages,
        shared: true,
      })
    },
  )
  setup(ledger)
  expect(receivers).toHaveLength(1)
  expect(receivers[0]).toBe(ledger)
})

test("shape and same-incarnation validation precede constructor, and budget refusal creates no heap", () => {
  const observed: unknown[] = []
  const ledger = new SharedMemoryLedger(platform, undefined, undefined, (input) => {
    observed.push(input)
    return new WebAssembly.Memory({
      initial: input.initialPages,
      maximum: input.actualMaximumPages,
      shared: true,
    })
  })
  const runtime = ledger.openRuntime(platform)
  runtimes.add(runtime)
  expect(() => runtime.sharedGuests.create({ owner, ...shape, initialPages: pages(513) })).toThrow(
    "Incompatible",
  )
  expect(() =>
    runtime.sharedGuests.create({ owner, ...shape, sourceMaximumPages: pages(511) }),
  ).toThrow("Incompatible")
  expect(observed).toEqual([])
  runtime.sharedGuests.create({ owner, ...shape })
  expect(observed).toEqual([shape])
  expect(() => runtime.sharedGuests.create({ owner, ...shape })).toThrow("incarnation already owns")
  expect(observed).toHaveLength(1)
  const tiny = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(PAGE_BYTES),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  const constrained = ledger.openRuntime(tiny)
  runtimes.add(constrained)
  expect(() => constrained.sharedGuests.create({ owner: { ...owner, pid: 2 }, ...shape })).toThrow(
    SharedMemoryAdmissionError,
  )
  expect(observed).toHaveLength(1)
  expect(constrained.snapshot().sharedGuests).toHaveLength(1)
})

test("a failed image and unfinished runtime disposal never become release", async () => {
  const { ledger, runtime, backing } = setup()
  const initial = backing.alias(1)
  const worker = await launched(runtime, initial)
  backing.seal(exit)
  initial.failed(new Error("transfer outcome unknown"))
  expect(runtime.snapshot().sharedGuests[0]?.aliases).toMatchObject({ retained: 1 })
  expect(backing.retire().kind).toBe("debt")
  await initial.stop(worker.lifecycle)
  expect(backing.retire().kind).toBe("debt")
  runtime.dispose()
  const fresh = ledger.openRuntime(platform)
  runtimes.add(fresh)
  expect(fresh.snapshot().debtBytes).toBe(heapBytes)
  const next = fresh.sharedGuests.create({ owner, ...shape })
  expect(next.id).not.toBe(backing.id)
  expect(() => fresh.admit(plan(initial))).toThrow("scope mismatch")
  initial.failed(new Error("late failure of the old incarnation"))
  expect(fresh.snapshot().sharedGuests.find((entry) => entry.id === next.id)?.phase).toBe("live")
  fresh.dispose()
  expect(fresh.snapshot().sharedGuests.every((entry) => entry.phase === "debt")).toBe(true)
  expect(fresh.snapshot().debtBytes).toBe(2 * heapBytes)
})

test("successful stop is cached before reentrant hooks and no-entry Workers can roll back", async () => {
  const { runtime, backing } = setup()
  const alias = backing.alias(1)
  const ticket = runtime.admit(plan(alias))
  const worker = new Worker(workerSource, { eval: true })
  workers.add(worker)
  ticket.launched()
  backing.seal(exit)
  let stops = 0
  const lifecycle: SharedGuestStop = {
    async idle() {
      expect(alias.stop(lifecycle)).toBe(stopping)
      const reply = message(worker)
      worker.postMessage("idle")
      expect(await reply).toBe("idle")
    },
    terminate() {
      stops++
      return worker.terminate()
    },
    cleanup() {
      workers.delete(worker)
    },
  }
  const stopping = alias.stop(lifecycle)
  expect(alias.stop(lifecycle)).toBe(stopping)
  const receipt = await stopping
  expect(receipt.alias).toBe(alias.id)
  expect(stops).toBe(1)
  await backing.fence({ kind: "no-agent" })
  expect(backing.retire().kind).toBe("awaiting-collection")
})

test("weak Memory and old/current SAB receipts share one holder, ignore duplicates, and never erase debt", async () => {
  const registrations: { id: number; target: WeakRef<object>; heap: boolean }[] = []
  let collect: (id: number) => void = () => {}
  const ledger = new SharedMemoryLedger(platform, undefined, (receive) => {
    collect = receive
    return {
      register(target, id) {
        registrations.push({
          id,
          target: new WeakRef(target),
          heap:
            target instanceof WebAssembly.Memory ||
            (target instanceof SharedArrayBuffer &&
              target.byteLength >= shape.initialPages * PAGE_BYTES),
        })
      },
    }
  })
  const { runtime, backing } = setup(ledger)
  await retireWithCapturedBuffers(runtime, backing)
  const heapReceipts = registrations.filter((item) => item.heap)
  expect(heapReceipts.length).toBeGreaterThanOrEqual(3)
  expect(runtime.snapshot().awaitingReleaseBytes).toBe(heapBytes)
  const first = heapReceipts[0]!
  collect(first.id)
  collect(first.id)
  expect(runtime.snapshot().awaitingReleaseBytes).toBe(heapBytes)
  for (const item of heapReceipts) collect(item.id)
  expect(runtime.snapshot().sharedGuests).toEqual([])
  const next = runtime.sharedGuests.create({ owner, ...shape })
  next.fail(new Error("retained original incarnation"))
  for (const item of registrations) {
    collect(item.id)
    collect(item.id)
  }
  expect(runtime.snapshot().debtBytes).toBe(heapBytes)
  expect(runtime.snapshot().sharedGuests[0]?.phase).toBe("debt")
})

async function retireWithCapturedBuffers(
  runtime: RuntimeReservations,
  backing: SharedGuestBacking,
) {
  const initial = backing.alias(1)
  const sibling = backing.alias(2)
  const worker = await launched(runtime, initial)
  const siblingWorker = await launched(runtime, sibling)
  worker.memory.grow(1)
  backing.seal(exit)
  await initial.stop(worker.lifecycle)
  await sibling.stop(siblingWorker.lifecycle)
  await imagesFence(backing)
  expect(backing.retire().kind).toBe("awaiting-collection")
}

test("failure recording the final grown buffer retains the same heap debt without a contradiction refund", async () => {
  let refuseReceipt = false
  const ledger = new SharedMemoryLedger(platform, undefined, () => ({
    register() {
      if (refuseReceipt) throw new Error("weak receipt registration failed")
    },
  }))
  const { runtime, backing } = setup(ledger)
  const initial = backing.alias(1)
  const sibling = backing.alias(2)
  const initialWorker = await launched(runtime, initial)
  const siblingWorker = await launched(runtime, sibling)
  siblingWorker.memory.grow(1)
  backing.seal(exit)
  await initial.stop(initialWorker.lifecycle)
  await sibling.stop(siblingWorker.lifecycle)
  await imagesFence(backing)
  refuseReceipt = true
  expect(() => backing.retire()).toThrow("receipt registration failed")
  expect(backing.retire().kind).toBe("debt")
  expect(runtime.snapshot()).toMatchObject({ debtBytes: heapBytes, contradictions: [] })
  runtime.dispose()
  expect(runtime.snapshot().sharedGuests).toHaveLength(1)
  expect(runtime.snapshot().debtBytes).toBe(heapBytes)
})

test("post-allocation receipt failure is sticky debt, not a refundable native constructor refusal", () => {
  const ledger = new SharedMemoryLedger(platform, undefined, () => ({
    register() {
      throw new RangeError("receipt infrastructure failed after construction")
    },
  }))
  const runtime = ledger.openRuntime(platform)
  runtimes.add(runtime)
  expect(() => runtime.sharedGuests.create({ owner, ...shape })).toThrow("receipt infrastructure")
  expect(runtime.snapshot()).toMatchObject({
    reservedBytes: heapBytes,
    debtBytes: heapBytes,
    contradictions: [],
    effectiveBudgetBytes: 512 * 1024 ** 2,
  })
  runtime.dispose()
  expect(ledger.openRuntime(platform).snapshot().debtBytes).toBe(heapBytes)
})

test("uncounted shared Memory refusal does not lower the existing policy cap", () => {
  const uncounted = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(heapBytes),
    counts: { fixedBuffer: true, sharedMemory: false, privateMemory: true },
  })
  let attempts = 0
  const ledger = new SharedMemoryLedger(uncounted, undefined, undefined, () => {
    attempts++
    throw new RangeError("uncounted native refusal")
  })
  const runtime = ledger.openRuntime(uncounted)
  runtimes.add(runtime)
  const before = runtime.snapshot()
  expect(() => runtime.sharedGuests.create({ owner, ...shape })).toThrow(SharedMemoryAdmissionError)
  expect(runtime.snapshot()).toEqual(before)
  expect(attempts).toBe(1)
})

test("an unposted exec backing retires its identity independently of its collection charge", async () => {
  const ids: number[] = []
  let collect: (id: number) => void = () => {}
  const ledger = new SharedMemoryLedger(platform, undefined, (receive) => {
    collect = receive
    return { register: (_target, id) => void ids.push(id) }
  })
  const { runtime, backing } = setup(ledger)
  const alias = backing.alias(1)
  const ticket = runtime.admit(plan(alias))
  const retry = () => runtime.sharedGuests.create({ owner, ...shape })
  expect(retry).toThrow("incarnation already owns")
  ticket.abort()
  backing.seal(exit)
  await backing.fence({ kind: "no-agent" })
  expect(retry).toThrow("incarnation already owns")
  expect(backing.retire().kind).toBe("awaiting-collection")
  const firstReceipts = ids.splice(0)
  const next = retry()
  expect(runtime.snapshot().reservedBytes).toBe(2 * heapBytes)
  expect(runtime.snapshot().awaitingReleaseBytes).toBe(heapBytes)
  expect(retry).toThrow("incarnation already owns")
  alias.failed(new Error("late failure of the old image"))
  backing.retire()
  for (const id of firstReceipts) collect(id)
  expect(runtime.snapshot().reservedBytes).toBe(heapBytes)
  expect(runtime.snapshot().sharedGuests).toMatchObject([{ id: next.id, phase: "live" }])
  expect(retry).toThrow("incarnation already owns")
})

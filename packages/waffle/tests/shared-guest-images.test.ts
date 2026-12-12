import { afterEach, expect, test } from "bun:test"
import { SharedMemoryHost } from "../browser/process-broker/threads/shared-memory.js"
import { RECHECK_MS } from "../core/lifetime.js"
import { CONTROL_GRANT_BYTES, CONTROL_GRANT_STATE_BYTES } from "../memory/control.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  pages,
  PAGE_BYTES,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  type ProcessPlan,
  type RuntimeReservations,
  type SharedGuestAlias,
  type SharedGuestBacking,
  type SharedGuestMemoryPlan,
  type SharedGuestStop,
} from "../memory/reservations.js"
import { SharedGuestFenceOrderError } from "../memory/shared-guest.js"

// T-I5, ledger half: a threaded process's shared backing retires on its images' witnesses only.

const owner = { directory: "images-test-directory", pid: 4, generation: 1 }
const exit = { kind: "exited", code: 0, status: 0 } as const
const shape = {
  initialPages: pages(17),
  actualMaximumPages: pages(512),
  sourceMaximumPages: pages(16_384),
}
const declaredBytes = shape.actualMaximumPages * PAGE_BYTES
const controlBytes = CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES
const platform = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(512 * 1024 ** 2),
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
})
const runtimes = new Set<RuntimeReservations>()

afterEach(() => {
  for (const runtime of runtimes) runtime.dispose()
  runtimes.clear()
})

/** A ledger whose shared-guest constructor and collection receipts the test observes. */
function observedLedger() {
  const constructed: SharedGuestMemoryPlan[] = []
  const receipts: number[] = []
  let collect: (id: number) => void = () => {}
  const ledger = new SharedMemoryLedger(
    platform,
    undefined,
    (receive) => {
      collect = receive
      return { register: (_target, id) => void receipts.push(id) }
    },
    (plan) => {
      constructed.push(plan)
      return new WebAssembly.Memory({
        initial: plan.initialPages,
        maximum: plan.actualMaximumPages,
        shared: true,
      })
    },
  )
  /** The engine collected every buffer and Memory wrapper registered so far. */
  const collectAll = () => {
    for (const id of receipts.splice(0)) collect(id)
  }
  return { ledger, constructed, collectAll }
}

function open(ledger: SharedMemoryLedger, budget = platform): RuntimeReservations {
  const runtime = ledger.openRuntime(budget)
  runtimes.add(runtime)
  return runtime
}

function imagePlan(alias: SharedGuestAlias, connection = true): ProcessPlan {
  return {
    pid: owner.pid,
    executable: "threaded",
    guest: { kind: "shared-alias", alias, owner },
    group: "none",
    controls: true,
    connection,
  }
}

/** Trusted stop hooks of a Worker that stops at once. */
const stopsAtOnce: SharedGuestStop = { idle() {}, terminate() {}, cleanup() {} }

/** Reserve, admit, launch and transfer image `tid`, as the page does before posting its start. */
function launchImage(runtime: RuntimeReservations, backing: SharedGuestBacking, tid: number) {
  const alias = backing.alias(tid)
  const ticket = runtime.admit(imagePlan(alias))
  ticket.launched()
  const { memory } = alias.transfer()
  return { alias, ticket, memory }
}

test("the backing is charged once at its declared maximum, and each image only its own controls", () => {
  const { ledger, constructed } = observedLedger()
  const runtime = open(ledger)
  const baseline = runtime.snapshot().reservedBytes
  const backing = runtime.sharedGuests.create({ owner, ...shape })
  expect(constructed).toEqual([shape])
  expect(runtime.snapshot().reservedBytes - baseline).toBe(declaredBytes)
  const main = launchImage(runtime, backing, 1)
  expect(runtime.snapshot().reservedBytes - baseline).toBe(declaredBytes + controlBytes)
  const sibling = launchImage(runtime, backing, 2)
  expect(runtime.snapshot().reservedBytes - baseline).toBe(declaredBytes + 2 * controlBytes)
  // Each image holds its own connection and control grant; both map the one memory.
  expect(sibling.ticket.control).not.toBe(main.ticket.control)
  expect(sibling.memory).toBe(main.memory)
  // Growth to the declared maximum charges nothing more.
  main.memory.grow(shape.actualMaximumPages - shape.initialPages)
  expect(runtime.snapshot().reservedBytes - baseline).toBe(declaredBytes + 2 * controlBytes)
  expect(runtime.snapshot().sharedGuests[0]).toMatchObject({
    chargedBytes: declaredBytes,
    aliases: { reserved: 0, transferred: 2, retained: 0 },
  })
})

test("an image without its own connection is refused before admission charges anything", () => {
  const { ledger } = observedLedger()
  const runtime = open(ledger)
  const backing = runtime.sharedGuests.create({ owner, ...shape })
  const alias = backing.alias(1)
  const before = runtime.snapshot().reservedBytes
  expect(() => runtime.admit(imagePlan(alias, false))).toThrow("independent controls")
  expect(() => runtime.admit({ ...imagePlan(alias), controls: false })).toThrow(
    "independent controls",
  )
  expect(runtime.snapshot().reservedBytes).toBe(before)
  expect(runtime.check(imagePlan(alias))).toEqual({ kind: "admitted" })
})

test("a budget below the declared maximum refuses the backing before construction", () => {
  const { ledger, constructed } = observedLedger()
  // The initial pages fit; the declared maximum does not, so nothing is constructed.
  const tight = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(declaredBytes - PAGE_BYTES),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  const runtime = open(ledger, tight)
  const baseline = runtime.snapshot().reservedBytes
  expect(() => runtime.sharedGuests.create({ owner, ...shape })).toThrow(SharedMemoryAdmissionError)
  expect(constructed).toEqual([])
  expect(runtime.snapshot().reservedBytes).toBe(baseline)
  expect(runtime.snapshot().sharedGuests).toEqual([])
})

test("an images fence before every image began stopping is refused and changes nothing", async () => {
  const { ledger } = observedLedger()
  const runtime = open(ledger)
  const backing = runtime.sharedGuests.create({ owner, ...shape })
  const main = launchImage(runtime, backing, 1)
  const sibling = launchImage(runtime, backing, 2)
  const unposted = backing.alias(3)
  const unpostedTicket = runtime.admit(imagePlan(unposted))
  backing.seal(exit)
  await main.alias.stop(stopsAtOnce)
  const fence = () => backing.fence({ kind: "images", revoked: Promise.resolve() })
  // The sibling is still mapped and nothing has asked it to stop.
  expect(fence).toThrow(SharedGuestFenceOrderError)
  const stopping = sibling.alias.stop(stopsAtOnce)
  // The reserved image never launched and was never aborted.
  expect(fence).toThrow(SharedGuestFenceOrderError)
  expect(backing.retire()).toEqual({ kind: "pending" })
  expect(runtime.snapshot().debtBytes).toBe(0)
  unpostedTicket.abort()
  await stopping
  expect(await fence()).toEqual({ backing: backing.id, kind: "fenced" })
  expect(backing.retire()).toEqual({ kind: "awaiting-collection" })
  expect(runtime.snapshot().debtBytes).toBe(0)
})

test("one disposal deadline covers all outstanding retirements and never proves exit", async () => {
  const { ledger } = observedLedger()
  const runtime = open(ledger)
  const backing = runtime.sharedGuests.create({ owner, ...shape })
  const main = launchImage(runtime, backing, 1)
  backing.seal(exit)
  const close = Promise.withResolvers<void>()
  const stopping = main.alias.stop({ ...stopsAtOnce, terminate: () => close.promise })
  const fence = backing.fence({ kind: "images", revoked: Promise.resolve() })
  const errors: unknown[] = []
  const delays: number[] = []
  let cleared = 0
  const host = new SharedMemoryHost(runtime, (error) => errors.push(error), {
    set(expire, ms) {
      delays.push(ms)
      return setTimeout(expire, 0)
    },
    clear(timer) {
      clearTimeout(timer)
      cleared++
    },
  })
  const retiring = host.track(
    fence.then(() => {
      backing.retire()
    }),
  )
  const other = host.track(close.promise)
  try {
    await host.joinRetirements()
    expect(delays).toEqual([RECHECK_MS])
    expect(cleared).toBe(1)
    expect(backing.retire().kind).toBe("pending")
    runtime.dispose()
    expect(backing.retire().kind).toBe("debt")
  } finally {
    close.resolve()
    await Promise.all([stopping, retiring, other])
  }
  expect(errors).toHaveLength(1)
  expect(backing.retire().kind).toBe("debt")
  expect(ledger.snapshot().debtBytes).toBeGreaterThanOrEqual(declaredBytes)
})

test("an image stop that fails under the fence keeps the whole backing as debt", async () => {
  const { ledger } = observedLedger()
  const runtime = open(ledger)
  const backing = runtime.sharedGuests.create({ owner, ...shape })
  const main = launchImage(runtime, backing, 1)
  const sibling = launchImage(runtime, backing, 2)
  backing.seal(exit)
  await main.alias.stop(stopsAtOnce)
  const idle = Promise.withResolvers<void>()
  const stuck: SharedGuestStop = {
    idle: () => idle.promise,
    terminate() {
      throw new Error("the sibling Worker did not stop")
    },
    cleanup() {},
  }
  const stopping = sibling.alias.stop(stuck)
  const fence = backing.fence({ kind: "images", revoked: Promise.resolve() })
  // Handle both rejections now: they settle together once the stop runs.
  const outcomes = Promise.allSettled([stopping, fence])
  idle.resolve()
  const [stopped, fenced] = await outcomes
  expect(stopped).toMatchObject({
    status: "rejected",
    reason: { message: "Shared guest Worker stop failed" },
  })
  expect(fenced).toMatchObject({
    status: "rejected",
    reason: { message: "Shared guest backing is retained as debt" },
  })
  expect(backing.retire()).toEqual({ kind: "debt" })
  // The failed Worker's own grants are debt too; the backing's share is its declared maximum.
  expect(runtime.snapshot().sharedGuests[0]).toMatchObject({
    chargedBytes: declaredBytes,
    fence: "failed",
    aliases: { retained: 1 },
  })
  expect(runtime.snapshot().debtBytes).toBeGreaterThanOrEqual(declaredBytes)
})

test("a filesystem revocation that fails to settle keeps the backing as debt", async () => {
  const { ledger } = observedLedger()
  const runtime = open(ledger)
  const backing = runtime.sharedGuests.create({ owner, ...shape })
  const main = launchImage(runtime, backing, 1)
  backing.seal(exit)
  await main.alias.stop(stopsAtOnce)
  // An external filesystem may still complete a claimed request into guest memory.
  const revoked = Promise.reject(new Error("filesystem lane did not settle"))
  await expect(backing.fence({ kind: "images", revoked })).rejects.toThrow(
    "filesystem lane did not settle",
  )
  expect(backing.retire()).toEqual({ kind: "debt" })
  expect(runtime.snapshot().debtBytes).toBe(declaredBytes)
})

test("the fence joins the revoke settlement and in-flight stops, then retires to baseline on proof", async () => {
  const { ledger, collectAll } = observedLedger()
  const runtime = open(ledger)
  const baseline = runtime.snapshot().reservedBytes
  const backing = runtime.sharedGuests.create({ owner, ...shape })
  const main = launchImage(runtime, backing, 1)
  const sibling = launchImage(runtime, backing, 2)
  const unposted = backing.alias(3)
  runtime.admit(imagePlan(unposted)).abort()
  backing.seal(exit)
  const revoke = Promise.withResolvers<void>()
  const idle = Promise.withResolvers<void>()
  await main.alias.stop(stopsAtOnce)
  const stopping = sibling.alias.stop({ ...stopsAtOnce, idle: () => idle.promise })
  let passed = false
  const fence = backing.fence({ kind: "images", revoked: revoke.promise }).then((receipt) => {
    passed = true
    return receipt
  })
  revoke.resolve()
  await Bun.sleep(0)
  // The sibling's stop has not proven its Worker gone: the fence still waits.
  expect(passed).toBe(false)
  expect(backing.retire()).toEqual({ kind: "pending" })
  idle.resolve()
  await stopping
  expect(await fence).toEqual({ backing: backing.id, kind: "fenced" })
  // Both stops returned their controls; the declared maximum awaits collection.
  expect(runtime.snapshot().reservedBytes - baseline).toBe(declaredBytes)
  expect(backing.retire()).toEqual({ kind: "awaiting-collection" })
  expect(runtime.snapshot().awaitingReleaseBytes).toBe(declaredBytes)
  collectAll()
  expect(runtime.snapshot().reservedBytes).toBe(baseline)
  expect(runtime.snapshot().sharedGuests).toEqual([])
  expect(runtime.snapshot().debtBytes).toBe(0)
})

test("each image tid reserves one alias per backing", () => {
  const { ledger } = observedLedger()
  const runtime = open(ledger)
  const backing = runtime.sharedGuests.create({ owner, ...shape })
  backing.alias(1)
  expect(() => backing.alias(1)).toThrow("already reserved")
  expect(() => backing.alias(-1)).toThrow("Invalid shared guest image tid")
  expect(runtime.snapshot().sharedGuests[0]?.aliases.reserved).toBe(1)
})

import {
  createSharedControlAllocator,
  consumedControlBytes,
  CONTROL_GRANT_BYTES,
  CONTROL_GRANT_STATE_BYTES,
} from "../memory/control.js"
import { afterEach, expect, test } from "bun:test"
import { reservationUpdates } from "../memory/runtime-budget.js"
import { AliasAdmission } from "../memory/shared-guest-phases.js"
import { collectGarbage } from "./collect-garbage.ts"
import {
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "./helpers/test-worker.js"
import {
  SharedMemoryLedger,
  SharedMemoryAdmissionError,
  bytes,
  pages,
  declareSharedMemoryPlatform,
  PAGE_BYTES,
  type RuntimeReservations,
  type ReservationAllocator,
  type ProcessPlan,
} from "../memory/reservations.js"
import { defaultSharedMemoryPlatform, validateDeclaration } from "../memory/platform.js"
import {
  parseModuleMemory,
  declareModuleMemory,
  moduleMemoryDeclarations,
} from "../memory/declarations.js"
import { startFailure } from "../proc/start-failure.js"
import { ProcessError } from "../core/control/errors.js"
import { MemoryGroups } from "../group/state.js"
import { GroupOp } from "../group/protocol.js"

useGlobalWorkerRestore(afterEach)
const counts = { fixedBuffer: true, sharedMemory: true, privateMemory: true }
/** A group memory's current buffer, as `MemoryGroupHandle.buffer()` hands it out. */
function sharedBuffer(memory: WebAssembly.Memory): SharedArrayBuffer {
  const buffer = memory.buffer
  if (!(buffer instanceof SharedArrayBuffer)) throw new TypeError("group memory is not shared")
  return buffer
}
/** The advertised filesystem cap beyond the root's own first segment: 95 segments of 16 MiB. */
const SEGMENT_CAPACITY = 95 * 16 * 1024 ** 2
const bounded = (n = 6 * 1024 ** 3) =>
  declareSharedMemoryPlatform({ kind: "bounded", budgetBytes: bytes(n), counts })
const unlimited = declareSharedMemoryPlatform({ kind: "unbounded" })
const plan = (n = 1): ProcessPlan => ({
  pid: 1,
  executable: "fixture",
  guest: {
    kind: "declared",
    memories: [{ kind: "private", origin: "defined", maximumPages: pages(n) }],
  },
  group: "none",
  connection: false,
  controls: false,
})
const allocations: ReservationAllocator = {
  buffer(shape) {
    return shape.kind === "fixed-buffer"
      ? new SharedArrayBuffer(shape.length)
      : new SharedArrayBuffer(shape.initial, { maxByteLength: shape.maximum })
  },
  memory(shape) {
    const max = shape.kind === "fixed" ? shape.pages : shape.maximumPages
    return new WebAssembly.Memory({
      initial: shape.kind === "fixed" ? max : 1,
      maximum: max,
      shared: true,
    })
  },
}

test("unbounded and bounded default group shapes stay pinned", () => {
  const unbounded = new SharedMemoryLedger(unlimited).openRuntime(unlimited)
  expect(unbounded.sizing.groupShape()).toEqual({ kind: "growable", maximumPages: pages(65_536) })
  const runtime = new SharedMemoryLedger(bounded()).openRuntime(bounded())
  expect(runtime.sizing.groupShape()).toEqual({ kind: "fixed", pages: pages(16_384) })
  expect(runtime.snapshot().reservedBytes).toBe(0)
})

test("guest declaration charge creates no page Memory and credits only successful physical stop", () => {
  let memoryCalls = 0
  const ledger = new SharedMemoryLedger(bounded(), {
    ...allocations,
    memory(shape) {
      memoryCalls++
      return allocations.memory(shape)
    },
  })
  const runtime = ledger.openRuntime(bounded())
  const ticket = runtime.admit(plan(2))
  expect(memoryCalls).toBe(0)
  expect(runtime.snapshot().reservedBytes).toBe(2 * PAGE_BYTES)
  const launched = ticket.launched()
  ticket.abort()
  expect(runtime.snapshot().reservedBytes).toBe(2 * PAGE_BYTES)
  launched.stopped()
  launched.stopped()
  expect(runtime.snapshot().reservedBytes).toBe(0)
  const failed = runtime.admit(plan(3)).launched()
  failed.failed([new Error("terminate failed")])
  failed.stopped()
  expect(runtime.snapshot().debtBytes).toBe(3 * PAGE_BYTES)
})

test("a ticket reports how far its admission got: admitted, launched or settled", () => {
  const runtime = new SharedMemoryLedger(bounded(), allocations).openRuntime(bounded())
  const aborted = runtime.admit(plan())
  expect(aborted.admission).toBe(AliasAdmission.Admitted)
  aborted.abort()
  expect(aborted.admission).toBe(AliasAdmission.Settled)
  const started = runtime.admit(plan())
  const launched = started.launched()
  expect(started.admission).toBe(AliasAdmission.Launched)
  started.abort()
  expect(started.admission).toBe(AliasAdmission.Launched)
  launched.stopped()
  expect(started.admission).toBe(AliasAdmission.Settled)
})

test("a connected admission reserves only its guest, with no request-arena headroom", () => {
  let calls = 0
  const platform = bounded(PAGE_BYTES)
  const runtime = new SharedMemoryLedger(platform, {
    ...allocations,
    buffer(shape) {
      calls++
      return allocations.buffer(shape)
    },
  }).openRuntime(platform)
  expect(runtime.check({ ...plan(), connection: true })).toEqual({ kind: "admitted" })
  const ticket = runtime.admit({ ...plan(), connection: true })
  expect(calls).toBe(0)
  expect(ticket).not.toHaveProperty("arena")
  expect(runtime.snapshot().reservedBytes).toBe(PAGE_BYTES)
  expect(runtime.snapshot().holders.map((holder) => holder.label)).toEqual(["guest-memory"])
  expect(() => runtime.admit(plan())).toThrow(SharedMemoryAdmissionError)
  ticket.abort()
  ticket.abort()
  expect(runtime.snapshot().reservedBytes).toBe(0)
})

test("exact group shapes are distinct and all addressable dirty pages are scrubbed on reuse", () => {
  const runtime = new SharedMemoryLedger(bounded()).openRuntime(bounded())
  const first = runtime.groups.create({ kind: "fixed", pages: pages(4) }, null)
  new Uint8Array(first.memory.buffer)[3 * PAGE_BYTES + 7] = 123
  runtime.groups.retire(first, true)
  const other = runtime.groups.create({ kind: "fixed", pages: pages(3) }, null)
  expect(other.memory).not.toBe(first.memory)
  const reused = runtime.groups.create({ kind: "fixed", pages: pages(4) }, null)
  expect(reused.memory).toBe(first.memory)
  expect(new Uint8Array(reused.memory.buffer)[3 * PAGE_BYTES + 7]).toBe(0)
  runtime.groups.expose(reused, sharedBuffer(reused.memory))
  runtime.groups.retire(reused, true)
  expect(runtime.groups.create({ kind: "fixed", pages: pages(4) }, null).memory).not.toBe(
    reused.memory,
  )
})

test("bounded real groups grant logical pages without growing and clear stray writes", () => {
  const runtime = new SharedMemoryLedger(bounded()).openRuntime(bounded())
  const groups = new MemoryGroups({ maximumPages: 8 }, runtime.groups, runtime.sizing)
  const first = groups.admit(1, "fixture", "new")
  const launched = first.launch()
  const buffer = launched.request.memory.buffer
  expect(buffer.byteLength).toBe(8 * PAGE_BYTES)
  new Uint8Array(buffer).fill(88, 3 * PAGE_BYTES, 4 * PAGE_BYTES)
  expect(groups.owner(first.group)?.request(first, GroupOp.GROW, 3)).toEqual([1])
  expect(new Uint8Array(buffer)[3 * PAGE_BYTES]).toBe(0)
  expect(buffer.byteLength).toBe(8 * PAGE_BYTES)
  for (const port of launched.transfer) (port as MessagePort).close()
  first.stopped()
  expect(() => first.group.buffer()).toThrow(ProcessError)
})

test("module declarations use actual imported and defined byte limits and errno 48 maps to ENOMEM", () => {
  const source = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 4, 1, 1, 1, 2])
  const module = new WebAssembly.Module(source)
  declareModuleMemory(module, source)
  expect(moduleMemoryDeclarations(module)).toEqual([
    { kind: "private", maximumPages: pages(2), origin: "defined" },
  ])
  const runtime = new SharedMemoryLedger(bounded(PAGE_BYTES)).openRuntime(bounded(PAGE_BYTES))
  try {
    runtime.admit({
      ...plan(),
      guest: { kind: "declared", memories: moduleMemoryDeclarations(module)! },
    })
    throw new Error("admitted")
  } catch (error) {
    expect(error).toBeInstanceOf(ProcessError)
    expect(startFailure(error)).toMatchObject({ error: "ENOMEM", code: 12 })
  }
  expect(
    parseModuleMemory(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 0, 1]))[0]
      ?.maximumPages,
  ).toBe(pages(65_536))
})

/** A ledger whose finalization callbacks run only when the test delivers them. */
function withheldFinalization(platform: ReturnType<typeof bounded>, source = allocations) {
  const receipts = new Map<object, number[]>()
  let deliver: (id: number) => void = () => {}
  const ledger = new SharedMemoryLedger(platform, source, (receive) => {
    deliver = receive
    return {
      register: (target, id) => void receipts.set(target, (receipts.get(target) ?? []).concat(id)),
    }
  })
  const collect = (target: object) => {
    for (const id of receipts.get(target) ?? []) deliver(id)
  }
  return { ledger, collect }
}

function observeCharges(owner: RuntimeReservations) {
  const subscribe = reservationUpdates(owner)
  if (!subscribe) throw new Error("Expected a bounded handle")
  const changes: number[] = []
  subscribe((total) => changes.push(total))
  return changes
}

test("meminfo publishes no intermediate refund for a headroom transfer, only a pool hit", () => {
  const platform = bounded()
  const owner = new SharedMemoryLedger(platform).openRuntime(platform)
  const changes = observeCharges(owner)
  const shape = owner.sizing.groupShape(2)
  const request = { ...plan(0), group: { create: shape } }
  const first = owner.admit(request)
  const group = owner.groups.create(shape, first.group)
  first.abort()
  expect(changes).toEqual([0, 2 * PAGE_BYTES])
  owner.groups.retire(group, true)
  const second = owner.admit(request)
  expect(owner.groups.create(shape, second.group)).toBe(group)
  second.abort()
  expect(changes).toEqual([0, 2 * PAGE_BYTES, 4 * PAGE_BYTES, 2 * PAGE_BYTES])
  owner.groups.retire(group, true)
  owner.dispose()
  expect(owner.snapshot().reservedBytes).toBe(0)
  expect(changes.at(-1)).toBe(2 * PAGE_BYTES)
})

test("meminfo publishes one net update per resized or refused group conversion", () => {
  const platform = bounded(3 * PAGE_BYTES)
  const owner = new SharedMemoryLedger(platform).openRuntime(platform)
  const changes = observeCharges(owner)
  const request = { ...plan(0), group: { create: owner.sizing.groupShape(1) } }
  const larger = owner.sizing.groupShape(2)
  const first = owner.admit(request)
  const group = owner.groups.create(larger, first.group)
  first.abort()
  const next = owner.admit(request)
  expect(() => owner.groups.create(larger, next.group)).toThrow(SharedMemoryAdmissionError)
  next.abort()
  expect(changes).toEqual([0, PAGE_BYTES, 2 * PAGE_BYTES, 3 * PAGE_BYTES, 2 * PAGE_BYTES])
  owner.groups.retire(group, true)
  owner.dispose()
})

test("meminfo refunds headroom once when native construction fails", () => {
  const platform = bounded()
  const owner = new SharedMemoryLedger(platform, {
    ...allocations,
    memory() {
      throw new RangeError("native refusal")
    },
  }).openRuntime(platform)
  const changes = observeCharges(owner)
  const shape = owner.sizing.groupShape(2)
  const ticket = owner.admit({ ...plan(0), group: { create: shape } })
  expect(() => owner.groups.create(shape, ticket.group)).toThrow(SharedMemoryAdmissionError)
  ticket.abort()
  expect(changes).toEqual([0, 2 * PAGE_BYTES, 0])
  owner.dispose()
})

test("meminfo failed resized construction keeps provisional admission private", () => {
  const platform = bounded(2 * PAGE_BYTES)
  let provisional: number | undefined
  const ledger = new SharedMemoryLedger(platform, {
    ...allocations,
    memory() {
      provisional = ledger.snapshot().reservedBytes
      expect(owner.check(plan()).kind).toBe("refused")
      throw new RangeError("resized native refusal")
    },
  })
  const owner = ledger.openRuntime(platform)
  const changes = observeCharges(owner)
  const ticket = owner.admit({ ...plan(0), group: { create: owner.sizing.groupShape(1) } })
  expect(() => owner.groups.create(owner.sizing.groupShape(2), ticket.group)).toThrow(
    SharedMemoryAdmissionError,
  )
  ticket.abort()
  expect(provisional).toBe(2 * PAGE_BYTES)
  expect(ledger.snapshot().reservedBytes).toBe(0)
  expect(changes).toEqual([0, PAGE_BYTES, 0])
  owner.dispose()
})

test("meminfo keeps the consumed part of a control grant charged throughout settlement", () => {
  const platform = bounded()
  const owner = new SharedMemoryLedger(platform).openRuntime(platform)
  const ticket = owner.admit({ ...plan(0), controls: true })
  const running = ticket.launched()
  createSharedControlAllocator(ticket.control, running.controlAllocated)(PAGE_BYTES)
  const changes = observeCharges(owner)
  running.stopped()
  expect(changes).toEqual([CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES, PAGE_BYTES])
  expect(owner.snapshot().debtBytes).toBe(PAGE_BYTES)
  owner.dispose()
})

test("meminfo recovers exact withdrawals from oversized promises before bounded admission", () => {
  const ledger = new SharedMemoryLedger(unlimited)
  const owner = ledger.openRuntime(unlimited)
  const root = owner.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(0) })
  const large = owner.dataCapacity(root, bytes(Number.MAX_SAFE_INTEGER))
  const small = owner.dataCapacity(root, bytes(2))
  large()
  large()
  expect(owner.snapshot().reservedBytes).toBe(2)
  small()
  expect(owner.snapshot().reservedBytes).toBe(0)
  const next = ledger.openRuntime(bounded(PAGE_BYTES - 1))
  expect(next.snapshot().availableBytes).toBe(PAGE_BYTES - 1)
  expect(next.check(plan()).kind).toBe("refused")
  next.dispose()
  owner.dispose()
})

test("meminfo saturates above every valid budget even at an unbounded peer's 64-bit wrap", () => {
  const platform = bounded(Number.MAX_SAFE_INTEGER)
  const ledger = new SharedMemoryLedger(platform)
  const owner = ledger.openRuntime(platform)
  const changes = observeCharges(owner)
  const peer = ledger.openRuntime(unlimited)
  const root = peer.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(0) })
  // 2048 promises of 2^53 - 1 bytes plus the remainder reach exactly 2^64 bytes.
  const count = 2048
  const refunds = Array.from({ length: count }, () =>
    peer.dataCapacity(root, bytes(Number.MAX_SAFE_INTEGER)),
  )
  const remainder = peer.dataCapacity(root, bytes(count))
  expect(changes.at(-1)).toBe(Number.MAX_SAFE_INTEGER)
  for (const refund of refunds) refund()
  expect(changes.at(-1)).toBe(count)
  remainder()
  expect(changes.at(-1)).toBe(0)
  peer.dispose()
  owner.dispose()
})

test("meminfo retains pending collection and debt and stops publishing on disposal", () => {
  const platform = bounded()
  const { ledger, collect } = withheldFinalization(platform)
  const owner = ledger.openRuntime(platform)
  const peer = ledger.openRuntime(platform)
  const buffer = peer.buffer("control", { kind: "fixed-buffer", length: bytes(PAGE_BYTES) })
  const changes = observeCharges(owner)
  const guest = peer.admit(plan(2)).launched()
  peer.dispose()
  expect(peer.snapshot()).toMatchObject({
    awaitingReleaseBytes: PAGE_BYTES,
    debtBytes: 2 * PAGE_BYTES,
  })
  expect(changes).toEqual([PAGE_BYTES, 3 * PAGE_BYTES])
  collect(buffer)
  owner.dispose()
  guest.stopped()
  expect(ledger.snapshot().reservedBytes).toBe(0)
  expect(changes).toEqual([PAGE_BYTES, 3 * PAGE_BYTES, 2 * PAGE_BYTES])
})

test("disposal returns what only the runtime held, with no finalization callback", () => {
  const platform = bounded(PAGE_BYTES * 5)
  const { ledger, collect } = withheldFinalization(platform)
  const first = ledger.openRuntime(platform)
  const lane = first.buffer("filesystem-root", {
    kind: "fixed-buffer",
    length: bytes(PAGE_BYTES * 3),
  })
  const slotTable = first.buffer("filesystem-slot-table", {
    kind: "fixed-buffer",
    length: bytes(PAGE_BYTES),
  })
  const idle = first.groups.create({ kind: "fixed", pages: pages(1) }, null)
  first.groups.retire(idle, true)
  first.dispose()
  // The page still reaches every backing, and no receipt is ever delivered.
  expect([lane.byteLength, slotTable.byteLength, idle.memory.buffer.byteLength]).toEqual([
    PAGE_BYTES * 3,
    PAGE_BYTES,
    PAGE_BYTES,
  ])
  const second = ledger.openRuntime(platform)
  expect(second.snapshot()).toMatchObject({ reservedBytes: 0, awaitingReleaseBytes: 0 })
  expect(
    second.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(PAGE_BYTES * 3) })
      .byteLength,
  ).toBe(PAGE_BYTES * 3)
  second.buffer("filesystem-slot-table", { kind: "fixed-buffer", length: bytes(PAGE_BYTES) })
  second.admit(plan(1)).launched().stopped()
  // A receipt that arrives after the release changes nothing.
  const reserved = second.snapshot().reservedBytes
  collect(lane)
  collect(slotTable)
  collect(idle.memory)
  expect(second.snapshot().reservedBytes).toBe(reserved)
})

test("a buffer handed out beyond the runtime keeps its charge through disposal", () => {
  const platform = bounded(PAGE_BYTES * 4)
  const { ledger, collect } = withheldFinalization(platform)
  const first = ledger.openRuntime(platform)
  const lane = () =>
    first.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(PAGE_BYTES) })
  const kept = lane()
  const handed = lane()
  first.expose(handed)
  // An exposed group is recorded as such when it retires; an idle one never was exposed.
  const group = first.groups.create({ kind: "growable", maximumPages: pages(2) }, null)
  first.groups.expose(group, sharedBuffer(group.memory))
  first.groups.retire(group, true)
  first.dispose()
  const second = ledger.openRuntime(platform)
  expect(second.snapshot().awaitingReleaseBytes).toBe(PAGE_BYTES * 3)
  expect(
    second
      .snapshot()
      .holders.map((holder) => holder.label)
      .toSorted(),
  ).toEqual(["filesystem-root", "memory-group"])
  collect(handed)
  collect(group.memory)
  collect(group.memory.buffer)
  collect(kept)
  expect(second.snapshot().reservedBytes).toBe(0)
})

test("a group with an unproven member exit keeps its backing and every posted buffer charged", () => {
  const platform = bounded(PAGE_BYTES * 8)
  const { ledger, collect } = withheldFinalization(platform)
  const first = ledger.openRuntime(platform)
  // Ended but draining: the group never retired, so a member Worker may still map anything.
  const draining = first.groups.create({ kind: "fixed", pages: pages(2) }, null)
  const lane = first.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(PAGE_BYTES) })
  const slotTable = first.buffer("filesystem-slot-table", {
    kind: "fixed-buffer",
    length: bytes(PAGE_BYTES),
  })
  const promise = first.dataCapacity(lane, bytes(PAGE_BYTES))
  first.dispose()
  const second = ledger.openRuntime(platform)
  // Only the capacity promise, which has no backing, returned.
  expect(second.snapshot().awaitingReleaseBytes).toBe(PAGE_BYTES * 4)
  for (const target of [draining.memory, lane, slotTable]) collect(target)
  expect(second.snapshot().reservedBytes).toBe(0)
  promise()
})

test("the ledger keeps no reference that would stop a group memory's receipt", async () => {
  const platform = bounded(PAGE_BYTES * 4)
  const targets: WeakRef<object>[] = []
  const ids: number[] = []
  let deliver: (id: number) => void = () => {}
  const ledger = new SharedMemoryLedger(platform, allocations, (receive) => {
    deliver = receive
    return {
      register(target, id) {
        targets.push(new WeakRef(target))
        ids.push(id)
      },
    }
  })
  const first = ledger.openRuntime(platform)
  ;(() => {
    const exposed = first.groups.create({ kind: "growable", maximumPages: pages(2) }, null)
    first.groups.expose(exposed, sharedBuffer(exposed.memory))
    first.groups.retire(exposed, true)
    first.groups.create({ kind: "fixed", pages: pages(1) }, null)
  })()
  first.dispose()
  await collectGarbage(() => targets.every((target) => target.deref() === undefined))
  expect(targets.filter((target) => target.deref() !== undefined)).toEqual([])
  for (const id of ids) deliver(id)
  expect(ledger.openRuntime(platform).snapshot().reservedBytes).toBe(0)
}, 15_000)

for (const pending of ["refunded", "exposed"] as const)
  test(`a native refusal while ${pending} backing awaits collection still learns a cap that counts it`, () => {
    // The engine holds 8 pages; the ledger declares 16.
    const platform = bounded(PAGE_BYTES * 16)
    const native = new Set<SharedArrayBuffer>()
    const held = () => Array.from(native, (buffer) => buffer.byteLength).reduce((a, b) => a + b, 0)
    const { ledger, collect } = withheldFinalization(platform, {
      ...allocations,
      buffer(shape) {
        if (shape.kind !== "fixed-buffer") return allocations.buffer(shape)
        if (held() + shape.length > PAGE_BYTES * 8) throw new RangeError("engine limit")
        const buffer = allocations.buffer(shape)
        native.add(buffer)
        return buffer
      },
    })
    const first = ledger.openRuntime(platform)
    const old = first.buffer("filesystem-root", {
      kind: "fixed-buffer",
      length: bytes(PAGE_BYTES * 4),
    })
    if (pending === "exposed") first.expose(old)
    first.dispose()
    const second = ledger.openRuntime(platform)
    const request = () =>
      second.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(PAGE_BYTES * 5) })
    expect(request).toThrow(SharedMemoryAdmissionError)
    // The old backing still occupies the engine, so the learned cap counts it.
    expect(second.snapshot()).toMatchObject({
      effectiveBudgetBytes: PAGE_BYTES * 4,
      contradictions: [
        {
          label: "filesystem-root",
          requestedBytes: PAGE_BYTES * 5,
          totalChargedBytesAfterRefund: PAGE_BYTES * 4,
        },
      ],
    })
    // Once the engine reclaims it, its bytes return below the cap rather than being lost.
    native.delete(old)
    collect(old)
    expect(
      second.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(PAGE_BYTES * 4) })
        .byteLength,
    ).toBe(PAGE_BYTES * 4)
  })

test("a control buffer a disposed runtime left awaiting collection does not stop cap learning", () => {
  const platform = bounded(PAGE_BYTES * 16)
  const held = { bytes: 0 }
  const { ledger } = withheldFinalization(platform, {
    ...allocations,
    buffer(shape) {
      if (shape.kind !== "fixed-buffer") return allocations.buffer(shape)
      if (held.bytes + shape.length > PAGE_BYTES * 8) throw new RangeError("engine limit")
      held.bytes += shape.length
      return allocations.buffer(shape)
    },
  })
  const first = ledger.openRuntime(platform)
  first.buffer("control", { kind: "fixed-buffer", length: bytes(4096) })
  first.dispose()
  const second = ledger.openRuntime(platform)
  expect(second.snapshot().awaitingReleaseBytes).toBe(4096)
  expect(() =>
    second.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(PAGE_BYTES * 9) }),
  ).toThrow(SharedMemoryAdmissionError)
  expect(second.snapshot()).toMatchObject({
    effectiveBudgetBytes: 4096,
    contradictions: [
      {
        label: "filesystem-root",
        requestedBytes: PAGE_BYTES * 9,
        totalChargedBytesAfterRefund: 4096,
      },
    ],
  })
})

test("guest shared controls have an enforced pre-allocation byte limit", () => {
  const grant = { kind: "bounded" as const, state: new SharedArrayBuffer(8), limit: 12 }
  const received: SharedArrayBuffer[] = []
  const allocate = createSharedControlAllocator(grant, (buffer) => received.push(buffer))
  expect(allocate(8).byteLength).toBe(8)
  expect(() => allocate(5)).toThrow(ProcessError)
  expect(received).toHaveLength(1)
  expect(consumedControlBytes(grant)).toBe(8)
  expect(allocate(4).byteLength).toBe(4)
  expect(consumedControlBytes(grant)).toBe(12)
})

test("publication failure after native control allocation remains consumed debt", () => {
  const platform = bounded()
  const runtime = new SharedMemoryLedger(platform).openRuntime(platform)
  const ticket = runtime.admit({ ...plan(0), controls: true })
  const launched = ticket.launched()
  const allocate = createSharedControlAllocator(ticket.control, () => {
    throw new Error("postMessage failed")
  })
  expect(() => allocate(16)).toThrow("postMessage failed")
  expect(consumedControlBytes(ticket.control)).toBe(16)
  launched.stopped()
  expect(runtime.snapshot().debtBytes).toBe(16)
  // The 8-byte grant state went only to the stopped Worker, so it returned with the stop.
  expect(runtime.snapshot().reservedBytes).toBe(16)
})

test("a memory group member's control grant state keeps its charge through the member's stop", () => {
  const platform = bounded()
  const runtime = new SharedMemoryLedger(platform).openRuntime(platform)
  const ticket = runtime.admit({ ...plan(0), controls: true, group: "join" })
  ticket.launched().stopped()
  expect(runtime.snapshot().reservedBytes).toBe(CONTROL_GRANT_STATE_BYTES)
})

test("transferred backing survives its creator stop without returning consumed quota", () => {
  const platform = bounded()
  const runtime = new SharedMemoryLedger(platform).openRuntime(platform)
  const ticket = runtime.admit({ ...plan(0), controls: true })
  const launched = ticket.launched()
  const allocate = createSharedControlAllocator(ticket.control, (buffer) =>
    launched.controlAllocated(buffer),
  )
  const buffer = allocate(32)
  const inherited = structuredClone(buffer)
  new Uint8Array(buffer)[0] = 91
  launched.stopped()
  expect(new Uint8Array(inherited)[0]).toBe(91)
  expect(runtime.snapshot().debtBytes).toBe(32)
  launched.stopped()
  expect(runtime.snapshot().debtBytes).toBe(32)
})

test("failed physical stop retains even unused guest control headroom", () => {
  const runtime = new SharedMemoryLedger(bounded()).openRuntime(bounded())
  const ticket = runtime.admit({ ...plan(0), controls: true })
  ticket.launched().failed([new Error("Worker.terminate failed")])
  expect(runtime.snapshot().debtBytes).toBe(CONTROL_GRANT_BYTES)
})

test("a simulated 6 GiB pool admits concurrent guests and active fixed groups", () => {
  const platform = bounded()
  let declared = 0
  const simulated: ReservationAllocator = {
    buffer(shape) {
      const n = shape.kind === "fixed-buffer" ? shape.length : shape.maximum
      if (declared + n > 6 * 1024 ** 3) throw new RangeError("simulated physical reservation pool")
      declared += n
      return allocations.buffer(shape)
    },
    memory(shape) {
      const n = (shape.kind === "fixed" ? shape.pages : shape.maximumPages) * PAGE_BYTES
      if (declared + n > 6 * 1024 ** 3) throw new RangeError("simulated physical reservation pool")
      declared += n
      return allocations.memory(shape)
    },
  }
  const runtime = new SharedMemoryLedger(platform, simulated).openRuntime(platform)
  const root = runtime.buffer("filesystem-root", {
    kind: "fixed-buffer",
    length: bytes(64 * 1024 ** 2),
  })
  // The data segments are admitted as one promise. Nothing is constructed for them here.
  const declaredBeforePromise = declared
  runtime.dataCapacity(root, bytes(SEGMENT_CAPACITY))
  expect(declared).toBe(declaredBeforePromise)
  const tickets = Array.from({ length: 4 }, (_, pid) =>
    runtime.admit({ ...plan(8192), pid, controls: true, connection: true }),
  )
  const running = tickets.map((ticket) => ticket.launched())
  const groups = new MemoryGroups({ maximumPages: 256 }, runtime.groups, runtime.sizing)
  const first = groups.admit(20, "a", "new"),
    second = groups.admit(21, "b", "new")
  const firstRequest = first.launch(),
    secondRequest = second.launch()
  expect(groups.owner(first.group)?.request(first, GroupOp.GROW, 2)).toEqual([1])
  expect(groups.owner(second.group)?.request(second, GroupOp.GROW, 3)).toEqual([1])
  for (const port of firstRequest.transfer.concat(secondRequest.transfer))
    if (port instanceof MessagePort) port.close()
  expect(runtime.snapshot().reservedBytes).toBeLessThan(6 * 1024 ** 3)
  expect(
    runtime.snapshot().holders.filter((holder) => holder.label === "guest-memory"),
  ).toHaveLength(4)
  expect(
    runtime.snapshot().holders.filter((holder) => holder.label === "filesystem-segment"),
  ).toEqual([
    {
      label: "filesystem-segment",
      shape: { kind: "capacity-promise", bytes: bytes(SEGMENT_CAPACITY) },
      scope: "runtime",
      state: "live",
      declaredBytes: SEGMENT_CAPACITY,
      grownBytes: null,
    },
  ])
  expect(root.byteLength).toBe(64 * 1024 ** 2)
  first.stopped()
  second.stopped()
  for (const ticket of running) ticket.stopped()
})

test("the filesystem's extra capacity is one promise with the charge the segment maxima had", () => {
  // No fixed buffer counts on this platform. The promise is charged in full regardless, as the
  // 95 growable segment maxima it replaces were.
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(2 * 1024 ** 3),
    counts: { fixedBuffer: false, sharedMemory: true, privateMemory: false },
  })
  const constructed: unknown[] = []
  const observed: ReservationAllocator = {
    buffer(shape) {
      constructed.push(shape)
      return allocations.buffer(shape)
    },
    memory: allocations.memory,
  }
  const collectors: { receive: (id: number) => void; ids: Map<object, number[]> }[] = []
  const ledger = new SharedMemoryLedger(platform, observed, (receive) => {
    const ids = new Map<object, number[]>()
    collectors.push({ receive, ids })
    return { register: (target, id) => void ids.set(target, (ids.get(target) ?? []).concat(id)) }
  })
  const runtime = ledger.openRuntime(platform)
  const root = runtime.buffer("filesystem-root", {
    kind: "fixed-buffer",
    length: bytes(PAGE_BYTES),
  })
  expect(runtime.snapshot().reservedBytes).toBe(0)
  constructed.length = 0
  const withdraw = runtime.dataCapacity(root, bytes(SEGMENT_CAPACITY))
  expect(constructed).toEqual([])
  expect(SEGMENT_CAPACITY).toBe(1_593_835_520)
  expect(runtime.snapshot().reservedBytes).toBe(SEGMENT_CAPACITY)
  const promise = () =>
    runtime.snapshot().holders.filter((holder) => holder.label === "filesystem-segment")
  expect(promise()).toEqual([
    {
      label: "filesystem-segment",
      shape: { kind: "capacity-promise", bytes: bytes(SEGMENT_CAPACITY) },
      scope: "runtime",
      state: "live",
      declaredBytes: SEGMENT_CAPACITY,
      grownBytes: null,
    },
  ])
  // It is its own holder: the root's record and ownership are untouched, nothing is a growable
  // buffer, and admission sees the whole amount before any consumer starts.
  expect(runtime.ownsBuffer("filesystem-root", root)).toBe(true)
  expect(runtime.snapshot().holders.some((holder) => holder.shape.kind === "growable-buffer")).toBe(
    false,
  )
  expect(runtime.snapshot().availableBytes).toBe(2 * 1024 ** 3 - SEGMENT_CAPACITY)
  // A second promise that does not fit is refused whole and records nothing.
  expect(() => runtime.dataCapacity(root, bytes(SEGMENT_CAPACITY))).toThrow(
    SharedMemoryAdmissionError,
  )
  expect(promise()).toHaveLength(1)
  expect(runtime.snapshot().reservedBytes).toBe(SEGMENT_CAPACITY)
  // Only this runtime's live root can carry one.
  expect(() => runtime.dataCapacity(new SharedArrayBuffer(8), bytes(1))).toThrow(TypeError)
  const control = runtime.buffer("control", { kind: "fixed-buffer", length: bytes(8) })
  expect(() => runtime.dataCapacity(control, bytes(1))).toThrow(TypeError)
  // Construction that fails afterwards withdraws it in the same unwind, exactly once.
  withdraw()
  withdraw()
  expect(promise()).toEqual([])
  expect(runtime.snapshot().reservedBytes).toBe(0)
  // A kept promise ends with the runtime: its segments lived in the stopped kernel Worker. A
  // receipt for the root that arrives afterwards changes nothing.
  runtime.dataCapacity(root, bytes(SEGMENT_CAPACITY))
  runtime.dispose()
  expect(promise()).toEqual([])
  expect(ledger.snapshot().reservedBytes).toBe(0)
  for (const id of collectors[0]!.ids.get(root) ?? []) collectors[0]!.receive(id)
  expect(ledger.snapshot().reservedBytes).toBe(0)
})

test("a growable buffer or shared memory is charged at its declared maximum, not what it holds", () => {
  // Safari reserves a growable SharedArrayBuffer's maxByteLength and a shared memory's maximum
  // up front. The ledger counts the same way: a zero initial length is not zero cost.
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(6 * 1024 ** 3),
    counts: { fixedBuffer: false, sharedMemory: true, privateMemory: false },
  })
  const runtime = new SharedMemoryLedger(platform).openRuntime(platform)
  const growableBytes = 1024 * PAGE_BYTES
  const growable = runtime.buffer("control", {
    kind: "growable-buffer",
    initial: 0,
    maximum: bytes(growableBytes),
  })
  expect(growable.byteLength).toBe(0)
  expect(runtime.snapshot().reservedBytes).toBe(growableBytes)
  const group = runtime.groups.create({ kind: "growable", maximumPages: pages(4096) }, null)
  expect(group.memory.buffer.byteLength).toBe(PAGE_BYTES)
  expect(runtime.snapshot().reservedBytes).toBe(growableBytes + 4096 * PAGE_BYTES)
  const charged = runtime
    .snapshot()
    .holders.map(({ label, declaredBytes, grownBytes }) => ({ label, declaredBytes, grownBytes }))
  expect(charged).toEqual([
    { label: "control", declaredBytes: growableBytes, grownBytes: 0 },
    { label: "memory-group", declaredBytes: 4096 * PAGE_BYTES, grownBytes: PAGE_BYTES },
  ])
})

test("shared imports and absent maxima are parsed, and memory64 fails closed", () => {
  const name = [1, 101, 1, 109]
  const imported = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 2, 9, 1].concat(name, [2, 3, 1, 2]))
  expect(parseModuleMemory(imported)).toEqual([
    { kind: "shared", origin: "imported", initialPages: pages(1), maximumPages: pages(2) },
  ])
  expect(() =>
    parseModuleMemory(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 4, 0])),
  ).toThrow(SharedMemoryAdmissionError)
})

test("a late finalization receipt cannot erase failed-stop debt", () => {
  const registered: { target: WeakRef<object>; id: number }[] = []
  let collect: (id: number) => void = () => {}
  const platform = bounded(PAGE_BYTES * 2)
  const ledger = new SharedMemoryLedger(platform, allocations, (receive) => {
    collect = receive
    return {
      register(target, id) {
        registered.push({ target: new WeakRef(target), id })
      },
    }
  })
  const first = ledger.openRuntime(platform)
  const buffer = first.buffer("filesystem-root", {
    kind: "fixed-buffer",
    length: bytes(PAGE_BYTES),
  })
  first.dispose()
  const second = ledger.openRuntime(platform)
  expect(second.snapshot().awaitingReleaseBytes).toBe(0)
  expect(registered[0]?.target.deref()).toBe(buffer)
  collect(registered[0]!.id)
  expect(second.snapshot().reservedBytes).toBe(0)
  const failed = second.admit(plan(1)).launched()
  failed.failed([new Error("native stop failed")])
  second.dispose()
  for (const receipt of registered) collect(receipt.id)
  expect(second.snapshot().debtBytes).toBe(PAGE_BYTES)
})

test("F3 native counted refusal refunds and lowers the cap without constructing a probe Worker", () => {
  let probes = 0
  const restoreWorker = swapGlobalWorker(
    new Proxy(realGlobalWorker, {
      construct() {
        probes++
        throw new Error("probe forbidden")
      },
    }),
  )
  try {
    const platform = bounded(PAGE_BYTES * 4)
    const runtime = new SharedMemoryLedger(platform, {
      ...allocations,
      buffer() {
        throw new RangeError("native counted refusal")
      },
    }).openRuntime(platform)
    const running = runtime.admit(plan(1)).launched()
    expect(() =>
      runtime.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(PAGE_BYTES) }),
    ).toThrow(SharedMemoryAdmissionError)
    expect(runtime.snapshot()).toMatchObject({
      budgetBytes: PAGE_BYTES * 4,
      effectiveBudgetBytes: PAGE_BYTES,
      reservedBytes: PAGE_BYTES,
      availableBytes: 0,
      contradictions: [
        {
          label: "filesystem-root",
          requestedBytes: PAGE_BYTES,
          totalChargedBytesAfterRefund: PAGE_BYTES,
        },
      ],
    })
    expect(runtime.check(plan())).toMatchObject({
      kind: "refused",
      error: { refusal: { kind: "budget", budget: PAGE_BYTES } },
    })
    running.stopped()
    expect(probes).toBe(0)
  } finally {
    restoreWorker()
  }
})

test("F7 contradiction ceiling survives release and larger bounded or unbounded declarations", () => {
  const platform = bounded(PAGE_BYTES * 8)
  const ledger = new SharedMemoryLedger(platform, {
    ...allocations,
    buffer() {
      throw new RangeError("contradiction")
    },
  })
  const first = ledger.openRuntime(platform)
  const held = first.admit(plan(3)).launched()
  expect(() =>
    first.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(PAGE_BYTES) }),
  ).toThrow(SharedMemoryAdmissionError)
  const history = first.snapshot().contradictions
  held.stopped()
  first.dispose()
  const larger = ledger.openRuntime(bounded(PAGE_BYTES * 16))
  expect(larger.snapshot()).toMatchObject({
    budgetBytes: PAGE_BYTES * 16,
    effectiveBudgetBytes: PAGE_BYTES * 3,
    availableBytes: PAGE_BYTES * 3,
    contradictions: history,
  })
  expect(larger.check(plan(4))).toMatchObject({
    kind: "refused",
    error: { refusal: { kind: "budget", budget: PAGE_BYTES * 3 } },
  })
  larger.dispose()
  const unbounded = ledger.openRuntime(unlimited)
  expect(unbounded.snapshot()).toMatchObject({
    budgetBytes: null,
    effectiveBudgetBytes: PAGE_BYTES * 3,
    availableBytes: PAGE_BYTES * 3,
    contradictions: history,
  })
  expect(unbounded.check(plan(4))).toMatchObject({
    kind: "refused",
    error: { refusal: { kind: "budget" } },
  })
  const second = unbounded.admit(plan(1)).launched()
  expect(() =>
    unbounded.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(PAGE_BYTES) }),
  ).toThrow(SharedMemoryAdmissionError)
  expect(unbounded.snapshot().effectiveBudgetBytes).toBe(PAGE_BYTES)
  expect(unbounded.snapshot().contradictions).toHaveLength(2)
  expect(history).toHaveLength(1)
  second.stopped()
  expect(unbounded.snapshot().availableBytes).toBe(PAGE_BYTES)
})

test("the omission default is issued once, refused as explicit input, and keeps a recorded cap", () => {
  expect(defaultSharedMemoryPlatform).toEqual({ kind: "unbounded", source: "default" })
  expect(Object.isFrozen(defaultSharedMemoryPlatform)).toBe(true)
  expect(validateDeclaration(unlimited)).toBe(unlimited)
  for (const input of [defaultSharedMemoryPlatform, null, { ...unlimited }])
    expect(() => validateDeclaration(input)).toThrow(TypeError)
  const platform = bounded(PAGE_BYTES * 8)
  const ledger = new SharedMemoryLedger(platform, {
    ...allocations,
    buffer() {
      throw new RangeError("contradiction")
    },
  })
  const first = ledger.openRuntime(platform)
  const held = first.admit(plan(3)).launched()
  expect(() =>
    first.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(PAGE_BYTES) }),
  ).toThrow(SharedMemoryAdmissionError)
  held.stopped()
  first.dispose()
  const omitted = ledger.openRuntime(defaultSharedMemoryPlatform)
  expect(omitted.snapshot()).toMatchObject({
    platform: defaultSharedMemoryPlatform,
    budgetBytes: null,
    effectiveBudgetBytes: PAGE_BYTES * 3,
    contradictions: [{ requestedBytes: PAGE_BYTES }],
  })
  expect(omitted.check(plan(4))).toMatchObject({
    kind: "refused",
    error: { refusal: { kind: "budget", budget: PAGE_BYTES * 3 } },
  })
  omitted.dispose()
})

for (const kind of ["fixed-buffer", "memory-group"] as const)
  test(`F8 uncounted ${kind} native refusal leaves counted debt cap and history alone`, () => {
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(PAGE_BYTES * 8),
      counts: { fixedBuffer: false, sharedMemory: false, privateMemory: true },
    })
    const runtime = new SharedMemoryLedger(platform, {
      buffer() {
        throw new RangeError("uncounted native refusal")
      },
      memory() {
        throw new RangeError("uncounted native refusal")
      },
    }).openRuntime(platform)
    const before = runtime.snapshot()
    const construct = () =>
      kind === "fixed-buffer"
        ? runtime.buffer("filesystem-root", { kind, length: bytes(PAGE_BYTES) })
        : runtime.groups.create({ kind: "fixed", pages: pages(1) }, null)
    const error: unknown = (() => {
      try {
        construct()
        return null
      } catch (failure) {
        return failure
      }
    })()
    expect(error).toMatchObject({
      refusal: {
        kind: "uncounted-platform",
        requestedBytes: PAGE_BYTES,
        cause: expect.any(RangeError),
      },
    })
    expect(runtime.snapshot()).toEqual(before)
  })

test("F6 reservation measurement-pending API is removed without deleting lifecycle settlement", async () => {
  const reservations = await Bun.file(new URL("../memory/reservations.ts", import.meta.url)).text()
  const broker = await Bun.file(new URL("../browser/process-broker.ts", import.meta.url)).text()
  const membership = await Bun.file(
    new URL("../browser/process-broker/group-membership.ts", import.meta.url),
  ).text()
  expect(reservations).not.toMatch(
    /\bremeasure\b|readonly measurementError:|measurement pending|settled\(\): Promise<void>/,
  )
  expect(broker).not.toContain("reservations.settled()")
  expect(membership).toContain(".stopped()")
  expect(new SharedMemoryLedger(unlimited).openRuntime(unlimited)).not.toHaveProperty("settled")
})

test("trusted declarations are chosen without probing and remain explicitly declared", () => {
  const restoreWorker = swapGlobalWorker(
    new Proxy(realGlobalWorker, {
      construct() {
        throw new Error("declaration must not probe")
      },
    }),
  )
  try {
    const platform = bounded()
    const runtime = new SharedMemoryLedger(platform).openRuntime(platform)
    expect(runtime.snapshot().platform.source).toBe("application")
    expect(runtime.snapshot().budgetBytes).toBe(6 * 1024 ** 3)
    expect(runtime.snapshot().effectiveBudgetBytes).toBe(6 * 1024 ** 3)
    expect(runtime.snapshot().contradictions).toEqual([])
    runtime.dispose()
  } finally {
    restoreWorker()
  }
})

test("a native refusal on an uncapped unbounded page records no cap", () => {
  const runtime = new SharedMemoryLedger(unlimited, {
    ...allocations,
    memory(shape) {
      if (shape.kind === "growable" && shape.maximumPages === 65_536)
        throw new RangeError("per-object cap")
      return allocations.memory(shape)
    },
  }).openRuntime(unlimited)
  expect(() => runtime.groups.create(runtime.sizing.groupShape(), null)).toThrow(
    SharedMemoryAdmissionError,
  )
  expect(runtime.groups.create(runtime.sizing.groupShape(16), null).memory).toBeDefined()
  expect(runtime.snapshot().effectiveBudgetBytes).toBeNull()
  expect(runtime.snapshot().contradictions).toEqual([])
})

function runtimeWithContradictionCap(cap: number) {
  const platform = bounded(cap + PAGE_BYTES)
  let refuse = true
  const ledger = new SharedMemoryLedger(platform, {
    ...allocations,
    buffer(shape) {
      if (refuse) throw new RangeError("counted contradiction")
      return allocations.buffer(shape)
    },
  })
  const first = ledger.openRuntime(platform)
  const running = first.admit(plan(cap / PAGE_BYTES)).launched()
  expect(() =>
    first.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(PAGE_BYTES) }),
  ).toThrow(SharedMemoryAdmissionError)
  refuse = false
  running.stopped()
  first.dispose()
  return ledger.openRuntime(unlimited)
}

test("F7 a finite cap preserves bounded control admission and existing quota settlement after an unbounded declaration", () => {
  const perRoot = CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES
  const cap = Math.ceil((2 * perRoot) / PAGE_BYTES) * PAGE_BYTES
  const capacity = Math.floor(cap / perRoot)
  const runtime = runtimeWithContradictionCap(cap)
  const root: ProcessPlan = { ...plan(0), controls: true }
  const tickets = Array.from({ length: capacity }, () => runtime.admit(root))
  expect(tickets.map((ticket) => ticket.control.kind)).toEqual(
    Array.from({ length: capacity }, () => "bounded"),
  )
  expect(runtime.snapshot().reservedBytes).toBe(capacity * perRoot)
  expect(runtime.check(root)).toMatchObject({
    kind: "refused",
    error: { refusal: { kind: "budget", budget: cap } },
  })
  expect(() => runtime.admit(root)).toThrow(SharedMemoryAdmissionError)
  const first = tickets[0]!
  const running = first.launched()
  const allocate = createSharedControlAllocator(first.control, (buffer) =>
    running.controlAllocated(buffer),
  )
  allocate(32)
  running.stopped()
  for (const ticket of tickets) ticket.abort()
  expect(runtime.snapshot()).toMatchObject({
    effectiveBudgetBytes: cap,
    debtBytes: 32,
    // Each grant state returned: one with its stopped Worker, the rest never left the page.
    reservedBytes: 32,
  })
  expect(runtime.snapshot().contradictions).toHaveLength(1)
  const before = runtime.snapshot().reservedBytes
  const disabled = runtime.admit(plan(0))
  expect(disabled.control.kind).toBe("unbounded")
  expect(runtime.snapshot().reservedBytes).toBe(before)
  disabled.abort()
  runtime.dispose()
})

test("F7 a finite cap still refuses undeclared guests after an unbounded declaration", () => {
  const runtime = runtimeWithContradictionCap(PAGE_BYTES)
  const unknown: ProcessPlan = { ...plan(0), guest: { kind: "undeclared" } }
  expect(runtime.check(unknown)).toMatchObject({
    kind: "refused",
    error: { refusal: { kind: "configuration", configuration: "undeclared-module-memory" } },
  })
  expect(() => runtime.admit(unknown)).toThrow(SharedMemoryAdmissionError)
  runtime.dispose()
  const uncapped = new SharedMemoryLedger(unlimited).openRuntime(unlimited)
  expect(uncapped.check(unknown)).toEqual({ kind: "admitted" })
  expect(uncapped.admit({ ...plan(0), controls: true }).control.kind).toBe("unbounded")
  uncapped.dispose()
})

test("release returns a live buffer's charge once, and never an exposed buffer's", () => {
  const platform = bounded(PAGE_BYTES * 4)
  const { ledger, collect } = withheldFinalization(platform)
  const runtime = ledger.openRuntime(platform)
  const lane = () =>
    runtime.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(PAGE_BYTES) })
  const kept = lane()
  const handed = lane()
  runtime.expose(handed)
  // A label that does not match is ignored.
  runtime.release("control", kept)
  expect(runtime.snapshot().reservedBytes).toBe(PAGE_BYTES * 2)
  runtime.release("filesystem-root", kept)
  runtime.release("filesystem-root", handed)
  expect(runtime.snapshot().reservedBytes).toBe(PAGE_BYTES)
  // A second release and a late receipt change nothing; the exposed buffer needs its own.
  runtime.release("filesystem-root", kept)
  collect(kept)
  expect(runtime.snapshot().reservedBytes).toBe(PAGE_BYTES)
  collect(handed)
  expect(runtime.snapshot().reservedBytes).toBe(0)
})
test("a disposed runtime can return its private buffer once it has the proof", () => {
  const platform = bounded(PAGE_BYTES * 4)
  const { ledger, collect } = withheldFinalization(platform)
  const runtime = ledger.openRuntime(platform)
  const shape = { kind: "fixed-buffer", length: bytes(PAGE_BYTES) } as const
  const kept = runtime.buffer("control", shape)
  const handed = runtime.buffer("control", shape)
  runtime.expose(handed)
  runtime.dispose()
  const next = ledger.openRuntime(platform)

  next.release("control", kept)
  runtime.release("pipe-registry", kept)
  runtime.release("control", handed)
  expect(next.snapshot().reservedBytes).toBe(PAGE_BYTES * 2)
  // The proof itself returns the charge, before any finalization receipt.
  runtime.release("control", kept)
  expect(next.snapshot().reservedBytes).toBe(PAGE_BYTES)
  runtime.release("control", kept)
  expect(next.snapshot().reservedBytes).toBe(PAGE_BYTES)
  collect(kept)
  expect(next.snapshot().reservedBytes).toBe(PAGE_BYTES)
  collect(handed)
  expect(next.snapshot().reservedBytes).toBe(0)
})

test("charge handles return a collected buffer's charge with finalization withheld and respect exposure", async () => {
  const platform = bounded(PAGE_BYTES * 6)
  const receiptIds: number[] = []
  let deliver: (id: number) => void = () => {}
  const ledger = new SharedMemoryLedger(platform, allocations, (receive) => {
    deliver = receive
    return { register: (_target, id) => void receiptIds.push(id) }
  })
  const runtime = ledger.openRuntime(platform)
  const allocate = () => {
    const sab = runtime.buffer("filesystem-root", {
      kind: "fixed-buffer",
      length: bytes(PAGE_BYTES),
    })
    return {
      ref: new WeakRef(sab),
      charge: runtime.charge("filesystem-root", sab)!,
    }
  }
  const released = allocate()
  const exposed = allocate()
  const alreadyCollected = allocate()
  exposed.charge.expose()
  expect(runtime.snapshot().reservedBytes).toBe(PAGE_BYTES * 3)
  // The handle does not keep the buffer alive, so GC can collect it before explicit release.
  expect(
    await collectGarbage(
      () =>
        released.ref.deref() === undefined &&
        exposed.ref.deref() === undefined &&
        alreadyCollected.ref.deref() === undefined,
    ),
  ).toBe(true)
  // Deliver the finalization receipt before explicit release for the third buffer.
  deliver(receiptIds[2]!)
  expect(runtime.snapshot().reservedBytes).toBe(PAGE_BYTES * 2)
  // Explicit release still refunds the unexposed buffer even after GC collected it.
  released.charge.release()
  exposed.charge.release()
  alreadyCollected.charge.release()
  expect(runtime.snapshot().reservedBytes).toBe(PAGE_BYTES)
  // Repeated release is a no-op; only its own receipt returns the exposed buffer.
  released.charge.release()
  expect(runtime.snapshot().reservedBytes).toBe(PAGE_BYTES)
  deliver(receiptIds[1]!)
  expect(runtime.snapshot().reservedBytes).toBe(0)
})

for (const disposeFirst of [false, true])
  test(`an unproven non-group stop keeps declared guest memory and control quota charged ${disposeFirst ? "when settled after disposal" : "before and after disposal"}`, () => {
    const guestPages = 32 // 2 MiB
    const guestMemoryBytes = guestPages * PAGE_BYTES
    const platform = bounded(guestMemoryBytes * 4 + CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES)
    const { ledger, collect } = withheldFinalization(platform)
    const runtime = ledger.openRuntime(platform)
    const ticket = runtime.admit({ ...plan(guestPages), controls: true })
    const launched = ticket.launched()
    const allocate = createSharedControlAllocator(ticket.control, (buffer) =>
      launched.controlAllocated(buffer),
    )
    allocate(32)
    const expectedWorkerCharge = guestMemoryBytes + CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES
    if (disposeFirst) {
      runtime.dispose()
      // Disposal marked guest memory and control quota as debt while proof is still pending.
      expect(runtime.snapshot().debtBytes).toBe(guestMemoryBytes + CONTROL_GRANT_BYTES)
      launched.stopped(false)
    } else {
      launched.stopped(false)
      // Before disposal, neither declared guest memory nor unused control quota is refunded.
      expect(runtime.snapshot().debtBytes).toBe(guestMemoryBytes + CONTROL_GRANT_BYTES)
      expect(runtime.snapshot().reservedBytes).toBe(expectedWorkerCharge)
      runtime.dispose()
    }
    const afterDispose = runtime.snapshot()
    expect(afterDispose.debtBytes).toBe(guestMemoryBytes + CONTROL_GRANT_BYTES)
    expect(afterDispose.holders.filter((holder) => holder.label === "guest-memory")).toHaveLength(1)
    expect(
      afterDispose.holders
        .filter((holder) => holder.label === "guest-control")
        .map((holder) => holder.declaredBytes),
    ).toEqual([CONTROL_GRANT_BYTES])
    expect(afterDispose.holders.filter((holder) => holder.label === "control")).toHaveLength(1)
    // Finalizing the control state still leaves the unproven guest memory and quota debt.
    if (ticket.control.kind === "bounded") collect(ticket.control.state)
    expect(runtime.snapshot().reservedBytes).toBe(guestMemoryBytes + CONTROL_GRANT_BYTES)
  })

test("a late positive exit proof refunds declared guest memory and unused control quota after disposal", () => {
  const guestPages = 32 // 2 MiB
  const guestMemoryBytes = guestPages * PAGE_BYTES
  const platform = bounded(guestMemoryBytes * 4 + CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES)
  const { ledger } = withheldFinalization(platform)
  const runtime = ledger.openRuntime(platform)
  const ticket = runtime.admit({ ...plan(guestPages), controls: true })
  const launched = ticket.launched()
  const allocate = createSharedControlAllocator(ticket.control, (buffer) =>
    launched.controlAllocated(buffer),
  )
  allocate(32)
  // Disposal runs while exit proof is still pending: guest memory and control quota stay charged.
  runtime.dispose()
  expect(runtime.snapshot().debtBytes).toBe(guestMemoryBytes + CONTROL_GRANT_BYTES)
  expect(runtime.snapshot().reservedBytes).toBe(
    guestMemoryBytes + CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES,
  )
  // Late positive exit proof refunds guest memory, unused control quota, and grant state.
  launched.stopped(true)
  const afterProof = runtime.snapshot()
  expect(afterProof.holders.filter((holder) => holder.label === "guest-memory")).toEqual([])
  expect(afterProof.holders.filter((holder) => holder.label === "control")).toEqual([])
  expect(afterProof.debtBytes).toBe(32)
  expect(afterProof.reservedBytes).toBe(32)
})

test("deferred buffer charges survive page wrapper collection until exit proof or unproven debt", () => {
  const platform = bounded(4 * 1024 * 1024)
  const { ledger, collect } = withheldFinalization(platform)
  const runtime = ledger.openRuntime(platform)
  const lane = runtime.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(4096) })
  const slot = runtime.buffer("filesystem-slot-table", {
    kind: "fixed-buffer",
    length: bytes(4096),
  })
  const exposed = runtime.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(4096) })
  const unproven = runtime.buffer("filesystem-slot-table", {
    kind: "fixed-buffer",
    length: bytes(4096),
  })
  const laneCharge = runtime.charge("filesystem-root", lane)!
  const slotCharge = runtime.charge("filesystem-slot-table", slot)!
  const exposedCharge = runtime.charge("filesystem-root", exposed)!
  const unprovenCharge = runtime.charge("filesystem-slot-table", unproven)!
  laneCharge.defer()
  slotCharge.defer()
  exposedCharge.defer()
  exposedCharge.expose()
  unprovenCharge.defer()

  // Page wrapper collection and runtime disposal must not refund any guest-mapped backing.
  collect(lane)
  collect(slot)
  collect(exposed)
  collect(unproven)
  runtime.dispose()
  expect(laneCharge.charged).toBe(true)
  expect(slotCharge.charged).toBe(true)
  expect(exposedCharge.charged).toBe(true)
  expect(unprovenCharge.charged).toBe(true)
  expect(runtime.snapshot().reservedBytes).toBe(4 * 4096)

  // Unproven exit converts the backing into permanent debt even after collection.
  unprovenCharge.unproven()
  unprovenCharge.release()
  expect(unprovenCharge.charged).toBe(true)
  expect(runtime.snapshot().debtBytes).toBe(4096)

  // Positive exit proof refunds private lanes/slot tables and retires an already-collected exposed lane.
  laneCharge.release()
  slotCharge.release()
  exposedCharge.undefer()
  expect(laneCharge.charged).toBe(false)
  expect(slotCharge.charged).toBe(false)
  expect(exposedCharge.charged).toBe(false)
  expect(runtime.snapshot().reservedBytes).toBe(4096)
  expect(runtime.snapshot().debtBytes).toBe(4096)
})

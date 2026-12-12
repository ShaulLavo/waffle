import { afterEach, expect, test } from "bun:test"
import { SharedFilesystem } from "../adapter/host.js"
import { runtimeKernelWorker } from "../browser/shared-fs.js"
import {
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  bytes,
  declareSharedMemoryPlatform,
} from "../memory/reservations.js"
import {
  VFS_CELL_BYTES,
  VFS_IDENTITY_COUNTER_BYTES,
  VFS_LANE_BYTES,
  VFS_OWNER_STATES_BYTES,
  VFS_SLOT_TABLE_BYTES,
  allocateVfsIdentity,
  createIdentityAllocator,
  VfsBacking,
  type VfsIdentity,
} from "../vfs/runtime-bridge.js"
import { FilesystemBuffers } from "../browser/shared-fs-lanes.js"
import { registerSendOrThrowPost } from "../core/worker-post.js"
import { kernelInitSent, VfsWorkerHostClient } from "../vfs/worker/host-client.js"
import type { OwnedKernelInit } from "../vfs/worker/protocol.js"
import { FakeLocks } from "./fixtures/fake-locks.js"
import { hookKernelRequests, kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

const IDENTITY_BYTES = VFS_LANE_BYTES + VFS_SLOT_TABLE_BYTES + 2 * VFS_CELL_BYTES

/** A bounded page ledger whose finalization receipts arrive only through `collect`. */
function withheldLedger(budgetBytes: number) {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budgetBytes),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  const receipts = new Map<object, number[]>()
  let deliver: (id: number) => void = () => {}
  const ledger = new SharedMemoryLedger(platform, undefined, (receive) => {
    deliver = receive
    return {
      register: (target, id) => void receipts.set(target, (receipts.get(target) ?? []).concat(id)),
    }
  })
  const collect = (target: object) => {
    for (const id of receipts.get(target) ?? []) deliver(id)
  }
  return { reservations: ledger.openRuntime(platform), collect }
}

function kernelSource(worker: object, embedder: boolean) {
  const factory = () => worker as unknown as Worker
  return embedder ? factory : runtimeKernelWorker(factory)
}

async function boundedFilesystem(embedderKernel = false) {
  const { reservations, collect } = withheldLedger(64 * 1024 * 1024)
  const Kernel = kernelWorkerClass()
  const kernel = new Kernel()
  const fs = new SharedFilesystem(
    { storage: "memory", worker: kernelSource(kernel, embedderKernel) },
    undefined,
    reservations,
    embedderKernel,
  )
  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    await fs.dispose()
    reservations.dispose()
  }
  cleanups.push(dispose)
  await fs.ready()
  return { reservations, fs, dispose, collect }
}

/** An identity's own section and revocation cells; `revocations[0]` is the runtime's. */
function ownCells(identity: VfsIdentity): SharedArrayBuffer[] {
  return [identity.sections, identity.revocations[1]!]
}

const WORD_BYTES = BigUint64Array.BYTES_PER_ELEMENT

test("meminfo refunds a cancelled handshake with finalization withheld", async () => {
  const { reservations } = withheldLedger(64 * 1024 ** 2)
  cleanups.push(() => reservations.dispose())
  const buffers = new FilesystemBuffers(reservations, true)
  const posts: string[] = []
  const worker = {
    postMessage(message: { type: string }) {
      posts.push(message.type)
    },
    terminate() {},
  } as unknown as Worker
  const { client, ready } = VfsWorkerHostClient.createForOwner(
    { mounts: [], ...buffers.kernelMemory() },
    worker,
    new FakeLocks() as unknown as LockManager,
  )
  const cancelled = ready.catch((error: unknown) => error)
  client.cancelUnsentStartup()
  await client.stopOwnedWorker()
  expect(await cancelled).toBeInstanceOf(Error)
  expect(posts).toEqual(["holdLifetime"])
  expect(reservations.snapshot().reservedBytes).toBe(WORD_BYTES)
  buffers.releaseKernelMemory(kernelInitSent(client))
  expect(reservations.snapshot().reservedBytes).toBe(0)
})

function refusingKernel(definite: boolean, embedder: boolean) {
  const { reservations } = withheldLedger(64 * 1024 ** 2)
  cleanups.push(() => reservations.dispose())
  let refuseStop = !embedder
  const worker = {
    postMessage() {
      throw new Error("init post refused")
    },
    terminate() {
      if (refuseStop) throw new Error("stop failed")
    },
  }
  if (definite) registerSendOrThrowPost(worker.postMessage)
  const fs = new SharedFilesystem(
    { worker: kernelSource(worker, embedder) },
    undefined,
    reservations,
    embedder,
  )
  const before = reservations.snapshot().reservedBytes
  const dispose = async () => {
    refuseStop = false
    // Only a possibly delivered init with a failed stop still owes a shutdown post.
    if (!embedder && !definite) await expect(fs.dispose()).rejects.toThrow("init post refused")
    else await fs.dispose()
  }
  cleanups.push(dispose)
  return { fs, dispose, refund: () => before - reservations.snapshot().reservedBytes }
}

for (const definite of [true, false]) {
  test(`meminfo accounts for a failed embedder init post (definite refusal ${definite})`, async () => {
    const { fs, refund } = refusingKernel(definite, true)
    await expect(fs.ready()).rejects.toThrow("init post refused")
    expect(fs.stopped).toBe(true)
    expect(refund()).toBe(definite ? WORD_BYTES : 0)
  })

  test(`meminfo holds possible mappings across a failed stop (definite refusal ${definite})`, async () => {
    const { fs, dispose, refund } = refusingKernel(definite, false)
    await expect(fs.ready()).rejects.toThrow("init post refused")
    expect(fs.stopped).toBe(false)
    expect(refund()).toBe(definite ? WORD_BYTES : 0)
    await dispose()
    expect(fs.stopped).toBe(true)
    expect(refund()).toBe(WORD_BYTES)
  })
}

for (const embedder of [true, false]) {
  test(`meminfo retires only the init control at proven kernel exit (embedder ${embedder})`, async () => {
    const { reservations, collect } = withheldLedger(64 * 1024 ** 2)
    cleanups.push(() => reservations.dispose())
    const Kernel = kernelWorkerClass()
    const worker = new Kernel()
    let counter: BigUint64Array<SharedArrayBuffer> | undefined
    hookKernelRequests(worker.kernel).onRequest = (message) => {
      if (message.type !== "init") return
      const config: OwnedKernelInit = message.config
      counter = config.reservedBytes
    }
    const fs = new SharedFilesystem(
      { worker: kernelSource(worker, embedder) },
      undefined,
      reservations,
      embedder,
    )
    cleanups.push(() => fs.dispose())
    await fs.ready()
    if (!counter) throw new Error("Missing kernel counter")
    const before = reservations.snapshot().reservedBytes
    expect(counter.buffer.byteLength).toBe(WORD_BYTES)
    expect(counter.buffer.growable).toBe(false)
    expect(reservations.ownsBuffer("control", counter.buffer)).toBe(true)
    expect(Number(Atomics.load(counter, 0))).toBe(before)
    // An embedder can change its copy without authorizing another byte on the page.
    Atomics.store(counter, 0, 0n)
    expect(reservations.snapshot().reservedBytes).toBe(before)
    expect(() =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(64 * 1024 ** 2) }),
    ).toThrow(SharedMemoryAdmissionError)
    const generalExposures: SharedArrayBuffer[] = []
    const expose = reservations.expose
    reservations.expose = (buffer) => {
      generalExposures.push(buffer)
      expose(buffer)
    }
    await fs.dispose()
    expect(generalExposures).toEqual([])
    expect(before - reservations.snapshot().reservedBytes).toBe(embedder ? 0 : WORD_BYTES)
    collect(counter.buffer)
    expect(before - reservations.snapshot().reservedBytes).toBe(WORD_BYTES)
    const later = reservations.buffer("control", { kind: "fixed-buffer", length: bytes(1024) })
    expect(Atomics.load(counter, 0)).toBe(0n)
    reservations.release("control", later)
  })
}

for (const [source, throws, owned] of [
  ["embedder", false, false],
  ["throwing embedder", true, false],
  ["runtime", false, true],
  ["throwing runtime", true, true],
] as const) {
  test(`meminfo public filesystem charges the retained init view by source (${source})`, async () => {
    const { reservations, collect } = withheldLedger(64 * 1024 ** 2)
    cleanups.push(() => reservations.dispose())
    const Kernel = kernelWorkerClass()
    const kernel = new Kernel()
    let retained: SharedArrayBuffer | undefined
    const post = kernel.postMessage.bind(kernel)
    kernel.postMessage = (message) => {
      if (message.type !== "init") return post(message)
      const config: OwnedKernelInit = message.config
      retained = config.reservedBytes?.buffer
      if (throws) throw new Error("captured init")
      post(message)
    }
    const factory = () => kernel as unknown as Worker
    const worker = owned ? runtimeKernelWorker(factory) : factory
    let reads = 0
    const options = {
      get worker() {
        reads++
        return worker
      },
    }
    const fs = new SharedFilesystem(options, undefined, reservations)
    cleanups.push(() => fs.dispose())
    const before = reservations.snapshot().reservedBytes
    if (throws) await expect(fs.ready()).rejects.toThrow("captured init")
    else await fs.ready()
    expect(reads).toBe(1)
    if (!retained) throw new Error("Expected the owned init view")
    const charge = reservations.charge("control", retained)!
    await fs.dispose()
    expect(charge.charged).toBe(!owned)
    expect(before - reservations.snapshot().reservedBytes).toBe(owned ? WORD_BYTES : 0)
    collect(retained)
    expect(charge.charged).toBe(false)
    expect(before - reservations.snapshot().reservedBytes).toBe(WORD_BYTES)
  })
}

test("meminfo allocates a word only for a bounded ledger-issued handle", () => {
  const platform = declareSharedMemoryPlatform({ kind: "unbounded" })
  const ledger = new SharedMemoryLedger(platform)
  const first = ledger.openRuntime(platform)
  const second = ledger.openRuntime(
    declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(1024),
      counts: { fixedBuffer: false, sharedMemory: true, privateMemory: true },
    }),
  )
  cleanups.push(
    () => first.dispose(),
    () => second.dispose(),
  )
  const adapter = { ...second }
  expect(new FilesystemBuffers(first, false).kernelMemory()).toEqual({})
  expect(new FilesystemBuffers(adapter, false).kernelMemory()).toEqual({ memoryBytes: 1024 })
  expect(ledger.snapshot().holders).toEqual([])
  const owned = new FilesystemBuffers(second, false)
  expect(owned.kernelMemory().reservedBytes?.byteLength).toBe(WORD_BYTES)
  expect(ledger.snapshot().reservedBytes).toBe(0)
  expect(ledger.snapshot().holders.map((h) => h.declaredBytes)).toEqual([WORD_BYTES])
  owned.releaseKernelMemory(false)
  expect(ledger.snapshot().holders).toEqual([])
})

test("meminfo subscriptions belong to individual filesystems sharing one handle", () => {
  const { reservations } = withheldLedger(64 * 1024 ** 2)
  cleanups.push(() => reservations.dispose())
  const first = new FilesystemBuffers(reservations, false)
  const second = new FilesystemBuffers(reservations, false)
  const a = first.kernelMemory().reservedBytes!
  const b = second.kernelMemory().reservedBytes!
  expect(a.buffer).not.toBe(b.buffer)
  expect(Number(Atomics.load(a, 0))).toBe(2 * WORD_BYTES)
  expect(Number(Atomics.load(b, 0))).toBe(2 * WORD_BYTES)
  first.releaseKernelMemory(false)
  expect(Number(Atomics.load(a, 0))).toBe(2 * WORD_BYTES)
  expect(Number(Atomics.load(b, 0))).toBe(WORD_BYTES)
  second.releaseKernelMemory(false)
  expect(reservations.snapshot().reservedBytes).toBe(0)
})

test("a page filesystem charges its counter, owner states and identity cells, and releases them", async () => {
  const { reservations, fs, dispose, collect } = await boundedFilesystem()
  const root = fs.rootIdentity
  expect(reservations.ownsBuffer("control", root.allocator)).toBe(true)
  expect(reservations.ownsBuffer("owner-states", root.ownerStates)).toBe(true)
  expect(reservations.ownsBuffer("control", root.revocations[0]!)).toBe(true)
  for (const cell of ownCells(root))
    expect(reservations.ownsBuffer("filesystem-cell", cell)).toBe(true)

  const before = reservations.snapshot().reservedBytes
  const identity = fs.createIdentity()
  expect(reservations.snapshot().reservedBytes - before).toBe(IDENTITY_BYTES)
  expect(identity.allocator).toBe(root.allocator)
  expect(identity.ownerStates).toBe(root.ownerStates)
  expect(identity.revocations[0]).toBe(root.revocations[0])
  for (const cell of ownCells(identity))
    expect(reservations.ownsBuffer("filesystem-cell", cell)).toBe(true)

  await dispose()
  // The root's own cells went only to the runtime's stopped Workers, so disposal returned them.
  const labels = reservations.snapshot().holders.map((holder) => holder.label)
  expect(labels.filter((label) => label === "filesystem-cell")).toHaveLength(2)
  // Every identity carries the counter, owner states and runtime revocation, and the handed-out
  // identity's cells left the runtime: each waits for its own receipt.
  const held = reservations.snapshot().reservedBytes
  const targets = [root.allocator, root.ownerStates, root.revocations[0]!]
  for (const target of targets.concat(ownCells(identity))) collect(target)
  expect(held - reservations.snapshot().reservedBytes).toBe(
    VFS_IDENTITY_COUNTER_BYTES + VFS_OWNER_STATES_BYTES + 3 * VFS_CELL_BYTES,
  )
  expect(
    reservations.snapshot().holders.filter((holder) => holder.label === "owner-states"),
  ).toEqual([])
})

for (const shortBy of [
  { name: "its first cell", bytes: IDENTITY_BYTES - VFS_CELL_BYTES + 1 },
  { name: "its lane", bytes: VFS_LANE_BYTES + VFS_SLOT_TABLE_BYTES },
  { name: "its slot table", bytes: 1 },
])
  test(`an identity refused at ${shortBy.name} returns every backing it reserved`, async () => {
    const { reservations, fs } = await boundedFilesystem()
    const available = reservations.snapshot().availableBytes!
    const filler = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(available - IDENTITY_BYTES + shortBy.bytes),
    })
    const before = reservations.snapshot().reservedBytes
    expect(() => fs.createIdentity()).toThrow(SharedMemoryAdmissionError)
    expect(reservations.snapshot().reservedBytes).toBe(before)
    reservations.release("control", filler)
    // The refusal drew no lane id: the next identity takes the one after the root's.
    const next = fs.createIdentity()
    expect(next.laneId).toBe(fs.rootIdentity.laneId + 1)
  })

test("a standalone mint rolls back its lane and cells, newest first, when its slot table is refused", () => {
  const rolledBack: string[] = []
  const names = new Map<SharedArrayBuffer, string>()
  const named = (name: string, length: number) => {
    const sab = new SharedArrayBuffer(length)
    names.set(sab, name)
    return sab
  }
  const allocator = createIdentityAllocator()
  expect(() =>
    allocateVfsIdentity({
      allocator,
      ownerEpoch: 1,
      rootRevocation: new SharedArrayBuffer(VFS_CELL_BYTES),
      backings: {
        allocateLane: () => named("lane", VFS_LANE_BYTES),
        allocateSlotTable: () => {
          throw new RangeError("refused")
        },
        allocateCell: () => named(`cell ${names.size}`, VFS_CELL_BYTES),
        rollback: (sab, kind) => void rolledBack.push(`${names.get(sab)} as ${kind}`),
      },
    }),
  ).toThrow("refused")
  expect(rolledBack).toEqual(["lane as lane", "cell 1 as cell", "cell 0 as cell"])
  // Nothing was drawn from the counter.
  const identity = allocateVfsIdentity({
    allocator,
    ownerEpoch: 1,
    rootRevocation: new SharedArrayBuffer(VFS_CELL_BYTES),
  })
  expect(identity.laneId).toBe(1)
})

test("a startup refused before any Worker exists returns the filesystem's buffers without a receipt", () => {
  // Room for the filesystem-wide buffers and the root's cells, not for its lane.
  const shared = VFS_IDENTITY_COUNTER_BYTES + VFS_OWNER_STATES_BYTES + VFS_CELL_BYTES + WORD_BYTES
  const { reservations } = withheldLedger(shared + 2 * VFS_CELL_BYTES + VFS_LANE_BYTES - 1)
  let workers = 0
  for (let attempt = 0; attempt < 3; attempt++) {
    expect(
      () =>
        new SharedFilesystem(
          {
            storage: "memory",
            worker: () => {
              workers++
              throw new Error("no Worker may start")
            },
          },
          undefined,
          reservations,
        ),
    ).toThrow(SharedMemoryAdmissionError)
    expect(reservations.snapshot().reservedBytes).toBe(0)
  }
  expect(workers).toBe(0)
  reservations.dispose()
})

test("an unproven process exit keeps the filesystem-wide buffers it mapped as debt", async () => {
  const { reservations, fs, dispose, collect } = await boundedFilesystem()
  const root = fs.rootIdentity
  const shared = [root.allocator, root.ownerStates, root.revocations[0]!]
  const identity = fs.createPrivateIdentity()
  fs.releaseLanes(identity, false)
  await dispose()
  for (const target of shared) collect(target)
  const debt = reservations
    .snapshot()
    .holders.filter((holder) => holder.state === "debt")
    .map((holder) => [holder.label, holder.declaredBytes])
  expect(debt).toEqual(
    expect.arrayContaining([
      ["control", VFS_IDENTITY_COUNTER_BYTES],
      ["owner-states", VFS_OWNER_STATES_BYTES],
      ["control", VFS_CELL_BYTES],
      ["filesystem-cell", VFS_CELL_BYTES],
    ]),
  )
})

test("an embedder kernel's exposure keeps the lane it received, not the cells it never did", async () => {
  const { reservations, fs } = await boundedFilesystem(true)
  const identity = fs.createPrivateIdentity()
  const connection = fs.connect(identity)
  cleanups.push(() => connection.port.close())
  await fs.drain()
  await fs.reapProcess(identity)
  fs.releaseLanes(identity, true)
  for (const cell of ownCells(identity))
    expect(reservations.ownsBuffer("filesystem-cell", cell)).toBe(false)
  expect(reservations.ownsBuffer("filesystem-root", identity.sab)).toBe(true)
  expect(reservations.ownsBuffer("filesystem-slot-table", identity.slotTable)).toBe(true)
})

for (const malformed of [VfsBacking.Lane, VfsBacking.SlotTable])
  test(`a malformed ${malformed} is rolled back with everything before it`, () => {
    const rolledBack: string[] = []
    const backing = (kind: typeof malformed, length: number) => () =>
      new SharedArrayBuffer(kind === malformed ? length - 1 : length)
    expect(() =>
      allocateVfsIdentity({
        allocator: createIdentityAllocator(),
        ownerEpoch: 1,
        rootRevocation: new SharedArrayBuffer(VFS_CELL_BYTES),
        backings: {
          allocateLane: backing(VfsBacking.Lane, VFS_LANE_BYTES),
          allocateSlotTable: backing(VfsBacking.SlotTable, VFS_SLOT_TABLE_BYTES),
          allocateCell: () => new SharedArrayBuffer(VFS_CELL_BYTES),
          rollback: (_sab, kind) => void rolledBack.push(kind),
        },
      }),
    ).toThrow("has the wrong size")
    const before: string[] = malformed === VfsBacking.SlotTable ? [VfsBacking.SlotTable] : []
    expect(rolledBack).toEqual(before.concat(VfsBacking.Lane, VfsBacking.Cell, VfsBacking.Cell))
  })

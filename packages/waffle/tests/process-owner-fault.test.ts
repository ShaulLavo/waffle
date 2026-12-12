import { OWNER_BODY_MAX_BYTES, OWNER_LANE_BYTES, OwnerRequestLane } from "../proc/owner/lane.js"
import { expect, spyOn, test } from "bun:test"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import { SharedFilesystem } from "../browser/shared-fs.js"
import type { OwnerRoots } from "../browser/process-broker/owner-roots.js"
import { ProcessOwnerHost } from "../browser/process-broker/process-owner.js"
import type { ProcessFilesystem, SpawnedFilesystem } from "../browser/process-broker/contracts.js"
import { DescriptorTable } from "../core/descriptors.js"
import { postSendsOrThrows, registerSendOrThrowPost } from "../core/worker-post.js"
import { NodeWorker } from "../adapter/node-worker.js"
import { SharedMemoryLedger, bytes, declareSharedMemoryPlatform } from "../memory/reservations.js"
import { commandTransferBytes } from "../proc/command-transfer.js"
import { controlLoad, packedControl } from "../proc/control.js"
import {
  directoryAdmissionVersion,
  findDirectoryProcess,
  idleDirectoryAdmission,
} from "../proc/directory.js"
import { START_DIAGNOSTIC_WORDS } from "../proc/start-diagnostic.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import { readOutcome } from "../proc/outcome.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import { encodeOwnerRequest } from "../proc/owner/request-codec.js"
import {
  ProcessOwnerService,
  type OwnerControlMessage,
  type OwnerPageMessage,
} from "../proc/owner/service.js"
import { WorkerLifetimeType } from "../core/worker-exit-lock.js"
import type { OwnerSpawnStep } from "../proc/owner/spawn.js"
import { PipeController, PipePublicationRegistry, type PipeSharedHandle } from "../proc/pipes.js"
import { pipeSharedHandle } from "../proc/pipe/shared-pipe.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessTable } from "../proc/table.js"
import type { ChildExitEvent, ProcessContext } from "../proc/types.js"
import {
  createWorkerProcessTransport,
  ownerAttachmentPort,
  WorkerProcessClient,
  workerProcessState,
  type OwnerSpawnPlan,
  type WorkerProcessOwner,
} from "../proc/worker-client.js"
import { wakeVfsLaneLost } from "../vfs/runtime-bridge.js"
import {
  AuthorityOpcode,
  LANE_TOTAL_BYTES,
  LaneState,
  WORD_OPCODE,
  WORD_OWNER_EPOCH,
  WORD_STATE,
} from "../vfs/transport/lane-layout.js"
import { collectGarbage } from "./collect-garbage.js"
import { testReservations } from "./fixtures/shared-memory-platform.js"
import {
  commandSpawn,
  emptyModule as executable,
  guestRequest as request,
  InProcessOwnerWorker,
  ownerHostOver,
  inProcessOwner,
  noDescriptors,
  spawnableFilesystem,
  pipeFreeOwnerHost,
  publishRaw,
} from "./owner-page-helpers.js"
import { createTestVfsIdentity } from "./vfs-test-fs.js"
import { kernelWorkerClass, type KernelWorkerFake } from "./fixtures/runtime-kernel-worker.js"
import type { KernelWorkerRequest } from "../vfs/worker/protocol.js"
import { PROCESS_WORDS } from "../proc/directory/admission.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"

/** A command image's host spawn: the page publishes on the image's own lane. */
function hostClientSpawn(client: WorkerProcessClient, channel: WorkerProcessOwner) {
  client.options.processOwner = channel
  return publishHostSpawn(client, client.pid, request)
}

/** A host spawn whose one binding is a kernel fd, so the owner waits on `SPAWN_FDS`. */
const vfsRequest = (plan: OwnerSpawnPlan): OwnerSpawnPlan => ({
  request: {
    ...plan.request,
    bindings: [{ fd: 3, reference: 0, rightsBase: 0n, rightsInheriting: 0n }],
    resources: [{ kind: "vfs", resource: "file", kernelFd: 4 }],
  },
  attachment: { entries: [{ kind: "vfs" }] },
})

/** Outcomes, not durations: the cap only turns a hang into a failure. */
async function settles<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const cap = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle`)), 10_000)
  })
  try {
    return await Promise.race([promise, cap])
  } finally {
    clearTimeout(timer)
  }
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 10_000
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`${what} never happened`)
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

const never = new Promise<void>(() => {})

/** A barrier that parks the owner forever at `step` and reports when it got there. */
function parkAt(step: OwnerSpawnStep) {
  const reached: OwnerSpawnStep[] = []
  return {
    reached,
    barrier: (at: OwnerSpawnStep) => {
      reached.push(at)
      return at === step ? never : undefined
    },
  }
}

interface FixtureOptions {
  readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void
  readonly beforePost?: (message: OwnerPageMessage) => void
  readonly worker?: () => Worker
  readonly quiesce?: () => void
  readonly stop?: () => void
  /** Page receipt runs this before it mints the child's identity. */
  readonly attach?: (child: SpawnedFilesystem) => void | Promise<void>
  /** Page receipt runs this when rolling back an attached child. */
  readonly rollback?: (child: SpawnedFilesystem) => void | Promise<void>
  /** Override the authority-lane methods on the test filesystem. */
  readonly authorityLane?: Pick<
    ProcessFilesystem,
    "openSpawnLane" | "fenceSpawnLane" | "releaseSpawnLane"
  >
}

async function fixture(options: FixtureOptions = {}) {
  const diagnostics: unknown[] = []
  const launched: number[] = []
  const exited: number[] = []
  /** The owner's authority lane on a kernel that never answers. */
  const kernel = {
    lane: new SharedArrayBuffer(LANE_TOTAL_BYTES),
    fenced: [] as number[],
    /** Whether the owner published a SPAWN_FDS the kernel could take. */
    cloning(): boolean {
      const ctrl = new Int32Array(kernel.lane)
      return (
        Atomics.load(ctrl, WORD_STATE) === LaneState.REQUEST_READY &&
        Atomics.load(ctrl, WORD_OPCODE) === AuthorityOpcode.SPAWN_FDS
      )
    },
    /** Loses the VFS kernel Worker: the page clears the lane's epoch and wakes it. */
    lose: () => wakeVfsLaneLost({ sab: kernel.lane }),
    /** The page's proof that the kernel Worker stopped. */
    stop: () => {},
    /** Exits the owner holds until that proof arrives. */
    held: 0,
  }
  Atomics.store(new Int32Array(kernel.lane), WORD_OWNER_EPOCH, 1)
  const identities = new ProcessIdentityAllocator()
  const table = new ProcessTable(identities)
  const registry = new ExecutableRegistry()
  const launch = (context: ProcessContext) => {
    launched.push(context.pid)
    return { terminate() {} }
  }
  registry.register("/guest", {
    module: executable,
    adapter: "test",
    interruptible: true,
    execution: { kind: "guest", launch },
  })
  const owner = inProcessOwner({
    ...(options.barrier ? { barrier: options.barrier } : {}),
    ...(options.beforePost ? { beforePost: options.beforePost } : {}),
    kernelBarrier: (step) => {
      if (step === "held") kernel.held++
    },
  })
  const broker = new BrowserProcessBroker({
    identities,
    table,
    registry,
    launch,
    reservations: testReservations(),
    processOwnerWorker: options.worker ?? owner.source,
    filesystem: spawnableFilesystem(
      {
        connect() {
          throw Error("this control never starts a Worker")
        },
        revoke() {},
        reap() {},
        async quiesce() {},
        openSpawnLane(stopped: () => void) {
          kernel.stop = stopped
          return {
            laneId: 7,
            sab: kernel.lane,
            ownerEpoch: 1,
            port: new MessageChannel().port2,
          }
        },
        async fenceSpawnLane(laneId: number) {
          kernel.fenced.push(laneId)
          return true
        },
        releaseSpawnLane() {},
        ...options.authorityLane,
      },
      {
        exited,
        ...(options.attach ? { attach: options.attach } : {}),
        ...(options.rollback ? { rollback: options.rollback } : {}),
      },
    ),
    onError(error) {
      diagnostics.push(error)
    },
  })
  const transport = createWorkerProcessTransport({ identity: identities.buffer, capacity: 6 })
  const root = {
    ...transport,
    commandTransfer: new SharedArrayBuffer(commandTransferBytes(transport.directory)),
  }
  await broker.ready()
  await broker.adoptCommandRoot(
    root,
    {
      memory: [],
      filesystem: createTestVfsIdentity(),
      ...(options.quiesce ? { quiesce: options.quiesce } : {}),
      stop: options.stop ?? (() => {}),
    },
    "byte-backed",
  )
  const descriptors = new DescriptorTable()
  const host = new WorkerProcessClient({
    transport: root,
    descriptors,
    codec: noDescriptors,
    postMessage() {},
  })
  return {
    broker,
    root,
    owner,
    kernel,
    diagnostics,
    launched,
    exited,
    /** A host spawn from the command root, as `runCommand` sends it. */
    spawn: async (shape?: (plan: OwnerSpawnPlan) => OwnerSpawnPlan) =>
      commandSpawn(broker, root, host, request, shape),
    worker: () => owner.workers[0]!,
    async close() {
      descriptors.dispose()
      await broker.dispose().catch(() => {})
    },
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

/** Every fault case ends the same way: the process layer is gone and the embedder knows. */
async function expectTornDown(f: Fixture, spawn: Promise<number>) {
  await expect(settles(spawn, "the pending spawn")).rejects.toMatchObject({
    name: "ProcessOwnerFault",
  })
  await until(
    () => f.diagnostics.some((error) => (error as Error).name === "ProcessOwnerFault"),
    "the embedder's fault report",
  )
  expect(readOutcome(workerProcessState(f.root).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: 9,
  })
  await expect(f.spawn()).rejects.toThrow()
  expect(f.launched).toEqual([])
}

test("an owner error between the prepare and commit turns refuses the spawn and fences the kernel lane", async () => {
  const park = parkAt("prepared")
  const f = await fixture({ barrier: park.barrier })
  try {
    const spawn = f.spawn()
    await until(() => park.reached.includes("prepared"), "the prepare turn")
    f.worker().fail()
    await expectTornDown(f, spawn)
    expect(f.kernel.fenced).toEqual([7])
  } finally {
    await f.close()
  }
})

test("terminating the owner while it waits on SPAWN_FDS fences the port that created the record", async () => {
  const f = await fixture()
  try {
    const spawn = f.spawn(vfsRequest)
    await until(() => f.kernel.cloning(), "SPAWN_FDS")
    f.worker().fail("terminated during SPAWN_FDS")
    await expectTornDown(f, spawn)
    // The kernel reaps whatever is still pending under the fenced tag.
    expect(f.kernel.fenced).toEqual([7])
  } finally {
    await f.close()
  }
})

/** Park one host spawn between turn P (enrolled) and turn C (unpublished). */
async function parkBetweenPAndC(options: Omit<FixtureOptions, "barrier"> = {}) {
  const park = parkAt("prepared")
  const f = await fixture({ ...options, barrier: park.barrier })
  const registry = (
    Reflect.get(f.broker, "rootDirectories") as {
      registryFor(pid: number): PipePublicationRegistry | undefined
    }
  ).registryFor(f.root.pid)!
  const before = registry.enrolledPids()
  const spawn = f.spawn()
  void spawn.catch(() => {})
  await until(() => park.reached.includes("prepared"), "the prepare turn")
  // P enrolled the child; C never published its row, and no receipt names it.
  const enrolled = registry.enrolledPids().filter((pid) => !before.includes(pid))
  expect(enrolled).toHaveLength(1)
  const child = enrolled[0]!
  expect(registry.isRevoked(child)).toBe(false)
  return { f, registry, spawn, child }
}

test("a fault between turns P and C revokes and collects the child P enrolled", async () => {
  const { f, registry, spawn, child } = await parkBetweenPAndC()
  try {
    f.worker().fail("terminated between P and C")
    await expectTornDown(f, spawn)
    await until(() => !registry.enrolledPids().includes(child), "the enrollment sweep")
    expect(registry.isRevoked(child)).toBe(true)
  } finally {
    await f.close()
  }
})

test("direct disposal between turns P and C revokes and collects the child P enrolled", async () => {
  const { f, registry, child } = await parkBetweenPAndC()
  try {
    await settles(f.broker.dispose(), "direct disposal")
    expect(registry.enrolledPids()).not.toContain(child)
    expect(registry.isRevoked(child)).toBe(true)
  } finally {
    await f.close()
  }
})

test("a fault whose first stop fails sweeps turn-P enrollments once a retried stop succeeds", async () => {
  const { f, registry, spawn, child } = await parkBetweenPAndC()
  const failure = new Error("process owner terminate failed")
  try {
    const worker = f.worker()
    const terminate = worker.terminate.bind(worker)
    const stop = spyOn(worker, "terminate").mockImplementation(() => {
      throw failure
    })
    try {
      worker.fail("terminated between P and C")
      await expectTornDown(f, spawn)
      await f.broker.processFaultSettled()
      // The owner's stop failed: the enrollment must not be swept while it may still run.
      expect(registry.enrolledPids()).toContain(child)
      expect(registry.isRevoked(child)).toBe(false)
      stop.mockImplementation(terminate)
      await settles(f.broker.dispose(), "retried disposal")
      expect(registry.enrolledPids()).not.toContain(child)
      expect(registry.isRevoked(child)).toBe(true)
    } finally {
      stop.mockRestore()
      worker.terminate()
    }
  } finally {
    await f.close()
  }
}, 30_000)

test("a failed owner stop still rejects pending spawns and fences kernel admission", async () => {
  const park = parkAt("prepared")
  const f = await fixture({ barrier: park.barrier })
  const failure = new Error("process owner terminate failed")
  const spawn = f.spawn()
  void spawn.catch(() => {})
  try {
    await until(() => park.reached.includes("prepared"), "the prepare turn")
    const worker = f.worker()
    const terminate = worker.terminate.bind(worker)
    const stop = spyOn(worker, "terminate").mockImplementation(() => {
      throw failure
    })
    try {
      worker.fail()
      expect(f.broker.processFault()?.error).toMatchObject({ name: "ProcessOwnerFault" })
      await expectTornDown(f, spawn)
      expect(f.kernel.fenced).toEqual([7])
      await f.broker.processFaultSettled()
      expect(stop).toHaveBeenCalledTimes(2)
      f.broker.suspend()
      expect(stop).toHaveBeenCalledTimes(3)
      const retry = f.broker.dispose()
      expect(f.broker.dispose()).toBe(retry)
      await expect(retry).rejects.toMatchObject({ errors: [failure] })
      expect(stop).toHaveBeenCalledTimes(4)
      stop.mockImplementation(terminate)
      await f.broker.dispose()
      expect(worker.terminated).toBe(true)
    } finally {
      stop.mockRestore()
      worker.terminate()
    }
  } finally {
    await f.close()
  }
}, 30_000)

test("owner fault teardown reports the owner fault and a failed process fence once each", async () => {
  const failure = new Error("controller fence failed")
  const { f, spawn } = await parkBetweenPAndC({
    quiesce() {
      throw failure
    },
  })
  try {
    f.worker().fail()
    await expectTornDown(f, spawn)
    const fault = await settles(f.broker.processFaultSettled(), "fault teardown")
    await expect(f.broker.dispose()).rejects.toBe(failure)
    expect(f.diagnostics.filter((error) => error === fault)).toHaveLength(1)
    expect(f.diagnostics.filter((error) => error === failure)).toHaveLength(1)
  } finally {
    await f.close()
  }
})

test("owner fault teardown still reports a separate controller stop failure", async () => {
  const failure = new Error("controller stop failed")
  const { f, spawn } = await parkBetweenPAndC({
    stop() {
      throw failure
    },
  })
  try {
    f.worker().fail()
    await expectTornDown(f, spawn)
    await settles(f.broker.processFaultSettled(), "fault teardown")
    const teardown = await f.broker.dispose().catch((error: unknown) => error)
    expect(teardown).toBeInstanceOf(AggregateError)
    expect(f.diagnostics).toContain(teardown)
  } finally {
    await f.close()
  }
})

test("broker disposal retries the owner even when a controller fence rejects", async () => {
  const park = parkAt("prepared")
  const failure = new Error("owner stop failed")
  const fenceFailure = new Error("controller fence failed")
  let stopped = false
  const f = await fixture({
    barrier: park.barrier,
    quiesce() {
      throw fenceFailure
    },
    stop() {
      stopped = true
    },
  })
  const spawn = f.spawn()
  void spawn.catch(() => {})
  try {
    await until(() => park.reached.includes("prepared"), "the prepare turn")
    const worker = f.worker()
    const stop = spyOn(worker, "terminate").mockImplementationOnce(() => {
      throw failure
    })
    await expect(settles(f.broker.dispose(), "disposal")).rejects.toBe(fenceFailure)
    expect(stop).toHaveBeenCalledTimes(2)
    expect(worker.terminated).toBe(true)
    expect(f.diagnostics).toContain(failure)
    expect(stopped).toBe(false)
    await expect(settles(spawn, "the pending spawn")).rejects.toThrow()
  } finally {
    f.owner.workers[0]?.terminate()
    await f.close()
  }
}, 30_000)

test("a launch payload that races the fault notice never launches its child", async () => {
  const f = await fixture()
  try {
    f.owner.hold()
    const child = await f.spawn()
    const payload = f.worker().payloads.get(child)!
    expect(payload).toBeDefined()
    f.worker().fail()
    // The payload arrives after the page noticed the fault: it is dropped, not admitted.
    await f.owner.deliver()
    await until(() => f.diagnostics.length > 0, "the embedder's fault report")
    expect(f.launched).toEqual([])
    expect(readOutcome(workerProcessState(payload.transport).signals.outcome)).toMatchObject({
      kind: "signaled",
      code: 9,
    })
    await expect(f.spawn()).rejects.toThrow()
  } finally {
    await f.close()
  }
})

const STAMP_WITNESS = 86 + START_DIAGNOSTIC_WORDS

function processRow(directory: SharedArrayBuffer, slot: number): BigInt64Array {
  return new BigInt64Array(directory, 32 + slot * PROCESS_WORDS * 8, PROCESS_WORDS)
}

test("a launch post that throws before delivery settles the published child's witness after fault fencing", async () => {
  let published: { readonly pid: number; readonly slot: number } | undefined
  let armedAtThrow = false
  let unresolvedAtThrow = false
  const f = await fixture({
    beforePost: (message) => {
      if (message.type !== "launch" || message.payload.kind !== "spawn") return
      const { pid, slot, directory } = message.payload.transport
      published = { pid, slot }
      armedAtThrow =
        Atomics.load(processRow(directory, slot), STAMP_WITNESS) === packedControl(pid, 1)
      unresolvedAtThrow = idleDirectoryAdmission(directory) === undefined
      throw new Error("launch post threw before delivery")
    },
  })
  try {
    const spawn = f.spawn()
    await expectTornDown(f, spawn)
    await f.broker.processFaultSettled()
    expect(published).toBeDefined()
    expect(armedAtThrow).toBe(true)
    expect(unresolvedAtThrow).toBe(true)
    expect(f.kernel.fenced).toEqual([7])
    // Post-publication failure: the published row stays in the directory and stays unconfirmed.
    const child = findDirectoryProcess(f.root, published!.pid)
    expect(child).toBeDefined()
    expect(controlLoad(child!.confirmed)).toBe(0)
    expect(controlLoad(child!.jobConfirmed)).toBe(0)
    // Witness settled and active unit returned separately from memory-group sealing (0 groups).
    expect(f.broker.unendedMemoryGroups()).toBe(0)
    expect(Atomics.load(processRow(f.root.directory, published!.slot), STAMP_WITNESS)).toBe(
      packedControl(published!.pid, 0),
    )
    expect(idleDirectoryAdmission(f.root.directory)).toBeDefined()
    expect(() => directoryAdmissionVersion(f.root.directory)).not.toThrow()
  } finally {
    await f.close()
  }
})

test("a launch post throw holds the published child's witness until a failed owner stop succeeds on retry", async () => {
  let published: { readonly pid: number; readonly slot: number } | undefined
  const stopFailure = new Error("process owner terminate failed")
  let stop!: ReturnType<typeof spyOn>
  let terminate!: () => void
  let worker!: InProcessOwnerWorker
  const f = await fixture({
    barrier: (step) => {
      if (step !== "prepared" || stop) return
      worker = f.worker()
      terminate = worker.terminate.bind(worker)
      stop = spyOn(worker, "terminate").mockImplementation(() => {
        throw stopFailure
      })
    },
    beforePost: (message) => {
      if (message.type !== "launch" || message.payload.kind !== "spawn") return
      published = { pid: message.payload.transport.pid, slot: message.payload.transport.slot }
      throw new Error("launch post threw before delivery")
    },
  })
  try {
    const spawn = f.spawn()
    try {
      await expectTornDown(f, spawn)
      await f.broker.processFaultSettled()
      expect(published).toBeDefined()
      expect(f.kernel.fenced).toEqual([7])
      // Owner stop has not succeeded yet: witness must stay armed while the owner could still run.
      expect(Atomics.load(processRow(f.root.directory, published!.slot), STAMP_WITNESS)).toBe(
        packedControl(published!.pid, 1),
      )
      expect(idleDirectoryAdmission(f.root.directory)).toBeUndefined()
      stop.mockImplementation(terminate)
      await settles(f.broker.dispose(), "retried disposal")
      expect(Atomics.load(processRow(f.root.directory, published!.slot), STAMP_WITNESS)).toBe(
        packedControl(published!.pid, 0),
      )
      expect(idleDirectoryAdmission(f.root.directory)).toBeDefined()
      expect(() => directoryAdmissionVersion(f.root.directory)).not.toThrow()
    } finally {
      stop?.mockRestore()
      worker?.terminate()
    }
  } finally {
    await f.close()
  }
}, 30_000)

test("a fault while a receipt waits between attach and registration rolls the attach back", async () => {
  let attached!: () => void
  const gate = new Promise<void>((resolve) => (attached = resolve))
  let attaching = false
  const f = await fixture({
    attach: async () => {
      attaching = true
      await gate
    },
  })
  try {
    const child = await f.spawn()
    const payload = f.worker().payloads.get(child)!
    await until(() => attaching, "the page's attach")
    f.worker().fail()
    attached()
    await until(() => f.exited.includes(payload.contextKey), "the receipt's rollback")
    await until(() => f.diagnostics.length > 0, "the embedder's fault report")
    expect(f.launched).toEqual([])
  } finally {
    await f.close()
  }
})

test("a receipt that attached before the fault refuses when its admission turn comes", async () => {
  const attachGate = Promise.withResolvers<void>()
  const queueGate = Promise.withResolvers<void>()
  const attaching: number[] = []
  const attached: number[] = []
  const f = await fixture({
    attach: async (child) => {
      attaching.push(child.contextKey)
      // The first child's attach is held, outside the shared admission queue.
      if (attaching.length === 1) await attachGate.promise
      attached.push(child.contextKey)
    },
  })
  // Another child's first turn holds the queue on the supervisor's activation.
  const admission: { ready(): Promise<unknown> } = Reflect.get(f.broker, "transport")
  const ready = admission.ready.bind(admission)
  let holding = false
  let held = 0
  const activation = spyOn(admission, "ready").mockImplementation(async () => {
    if (holding) {
      held++
      await queueGate.promise
    }
    return ready()
  })
  try {
    const first = await f.spawn()
    const payload = f.worker().payloads.get(first)!
    await until(() => attaching.length === 1, "the first attach")
    holding = true
    await f.spawn()
    await until(() => held === 1, "the second child's turn holding the queue")
    attachGate.resolve()
    await until(() => attached.includes(payload.contextKey), "the first attach")
    f.worker().fail()
    queueGate.resolve()
    const receipts = (Reflect.get(f.broker, "owners") as OwnerRoots).receipts
    await until(() => receipts.size === 0, "both receipts")
    await until(() => f.diagnostics.length > 0, "the embedder's fault report")
    // The page saw the fault before the first child's registration turn: it rolls back.
    expect(f.launched).toEqual([])
    expect(f.exited).toContain(payload.contextKey)
  } finally {
    attachGate.resolve()
    queueGate.resolve()
    activation.mockRestore()
    await f.close()
  }
})

test("losing the VFS kernel while the owner waits on SPAWN_FDS refuses that spawn", async () => {
  const f = await fixture()
  try {
    const spawn = f.spawn(vfsRequest).catch((error: unknown) => error)
    await until(() => f.kernel.cloning(), "SPAWN_FDS")
    f.kernel.lose()
    // The kernel may have taken the clone, so its rollback keeps the stamp unit until
    // the kernel stop proves the record gone.
    await until(() => f.kernel.held === 1, "the rollback's exit waiting for the stop")
    expect(idleDirectoryAdmission(f.root.directory)).toBeUndefined()
    f.kernel.stop()
    // EIO from the lost kernel, not a process-owner fault.
    expect(await settles(spawn, "the claimed spawn")).toMatchObject({ errno: 29 })
    // The rollback released the stamp unit: a drain sees no admission in flight.
    expect(() => directoryAdmissionVersion(f.root.directory)).not.toThrow()
    // The owner still serves: a spawn that needs no kernel fds succeeds.
    expect(await settles(f.spawn(), "a later spawn")).toBeGreaterThan(0)
    expect(f.diagnostics).toEqual([])
  } finally {
    await f.close()
  }
})

test("an owner that fails to start is a fault: the spawn fails and the embedder hears it", async () => {
  const f = await fixture({
    worker: () => {
      throw new Error("no process owner for you")
    },
  })
  try {
    await expect(f.spawn()).rejects.toMatchObject({ name: "ProcessOwnerFault" })
    await until(() => f.diagnostics.length > 0, "the embedder's fault report")
    await expect(f.spawn()).rejects.toThrow()
  } finally {
    await f.close()
  }
})

test("a fault rejects every pending host spawn before teardown can join its command", async () => {
  const park = parkAt("prepared")
  const worker = new InProcessOwnerWorker({ barrier: park.barrier })
  let command: Promise<unknown> = Promise.resolve()
  let teardown: Promise<void> | undefined
  const host: ProcessOwnerHost = new ProcessOwnerHost({
    ...pipeFreeOwnerHost,
    worker: () => worker as unknown as Worker,
    allocate: (length) => new SharedArrayBuffer(length),
    allocateGrowable: (initial, maximum) =>
      new SharedArrayBuffer(initial, { maxByteLength: maximum }),
    launch() {
      throw new Error("a parked spawn launched")
    },
    // Teardown joins the command before it disposes the owner, as broker disposal joins the
    // physical handles of host commands. Only an early rejection lets that join finish.
    fault: (_error, fence) => {
      teardown = fence.then(() => command).then(() => host.dispose())
    },
  })
  const root = createWorkerProcessTransport({ capacity: 4 })
  root.data = { pipeRegistry: new PipePublicationRegistry().handle() }
  const filesystem = createTestVfsIdentity()
  const image = host.registerImage(host.registerRoot(root, filesystem), root, filesystem, "command")
  const client = new WorkerProcessClient({
    transport: root,
    descriptors: new DescriptorTable(),
    codec: noDescriptors,
    postMessage() {},
  })
  // A host command waits on its spawn reply, as `runCommand` does.
  command = host
    .hostSpawn(image.key, () => hostClientSpawn(client, image.channel))
    .then(
      () => "spawned",
      (error: unknown) => error,
    )
  await until(() => park.reached.includes("prepared"), "the prepare turn")
  worker.fail()
  expect(teardown).toBeDefined()
  await settles(teardown!, "fault teardown")
  expect(await command).toMatchObject({ name: "ProcessOwnerFault" })
})

function registeredRootHost(worker: () => Worker) {
  const host = new ProcessOwnerHost({
    ...pipeFreeOwnerHost,
    worker,
    allocate: (length) => new SharedArrayBuffer(length),
    allocateGrowable: (initial, maximum) =>
      new SharedArrayBuffer(initial, { maxByteLength: maximum }),
    launch() {},
    fault() {},
  })
  const root = createWorkerProcessTransport({ capacity: 4 })
  root.data = { pipeRegistry: new PipePublicationRegistry().handle() }
  const filesystem = createTestVfsIdentity()
  const key = host.registerRoot(root, filesystem)
  return { host, root, filesystem, key }
}

test("a released root needs the owner's acknowledgement or a proven stop", async () => {
  for (const owner of ["unstarted", "started", "faulted"] as const) {
    const park = parkAt("prepared")
    const resume = Promise.withResolvers<void>()
    const worker = new InProcessOwnerWorker({
      barrier(step) {
        park.reached.push(step)
        if (step === "prepared") return resume.promise
      },
    })
    let started = false
    const { host, root, filesystem, key } = registeredRootHost(() => {
      started = true
      return worker as unknown as Worker
    })
    try {
      if (owner === "unstarted") {
        // An owner that never ran never saw the root, and a later start must not hand it over.
        const image = host.registerImage(key, root, filesystem, "command")
        // The owner's retirement acknowledgement only fulfills.
        void host.retireImage(image.key)
        expect(await settles(host.releaseRoot(key), "the root release")).toBe(true)
        const queued = Reflect.get(host, "queued") as { message: { type: string } }[]
        expect(
          queued.filter(({ message }) => message.type === "root" || message.type === "image"),
        ).toEqual([])
        expect(started).toBe(false)
        continue
      }
      if (owner === "started") {
        const image = host.registerImage(key, root, filesystem)
        // The owner's retirement acknowledgement only fulfills.
        void host.retireImage(image.key)
        expect(await settles(host.releaseRoot(key), "the root release")).toBe(true)
        continue
      }
      // A host spawn the owner accepted still writes the root's directory.
      const lateKey = host.registerRoot(root, filesystem)
      const image = host.registerImage(key, root, filesystem, "command")
      const client = new WorkerProcessClient({
        transport: root,
        descriptors: new DescriptorTable(),
        codec: noDescriptors,
        postMessage() {},
      })
      void host.hostSpawn(image.key, () => hostClientSpawn(client, image.channel)).catch(() => {})
      await until(() => park.reached.includes("prepared"), "the prepare turn")
      // The owner's retirement acknowledgement only fulfills.
      void host.retireImage(image.key)
      const released = host.releaseRoot(key)
      const stop = worker.terminate.bind(worker)
      worker.terminate = () => {
        worker.terminate = stop
        throw new Error("owner stop refused")
      }
      worker.fail()
      const late = host.releaseRoot(lateKey)
      const dropped: boolean[] = []
      void released.then((result) => dropped.push(result))
      void late.then((result) => dropped.push(result))
      await Promise.resolve()
      expect(dropped).toEqual([])
      expect(worker.terminated).toBe(false)
      resume.resolve()
      expect(await settles(released, "the running owner's acknowledgement")).toBe(true)
      expect(dropped).toEqual([true])
      host.retryStop()
      expect(await settles(late, "the later root release")).toBe(true)
      expect(worker.terminated).toBe(true)
    } finally {
      resume.resolve()
      host.dispose()
    }
  }
})

test("a root image's page-held attachment port closes when the image retires or the owner stops", async () => {
  for (const stop of ["retire", "dispose", "fault"] as const) {
    const worker = new InProcessOwnerWorker({})
    const host = ownerHostOver(worker)
    const root = createWorkerProcessTransport({ capacity: 4 })
    root.data = { pipeRegistry: new PipePublicationRegistry().handle() }
    const filesystem = createTestVfsIdentity()
    const image = host.registerImage(host.registerRoot(root, filesystem), root, filesystem)
    const closed = spyOn(image.channel.attachments as MessagePort, "close")
    const stops = {
      retire: () => host.retireImage(image.key),
      dispose: () => host.dispose(),
      fault: () => worker.fail(),
    }
    try {
      // Retirement's acknowledgement only fulfills, and disposal and failure return nothing.
      void stops[stop]()
      // Checked before disposal, which closes every port itself and would hide a missing close.
      await until(() => closed.mock.calls.length > 0, `the port close on ${stop}`)
    } finally {
      host.dispose()
    }
  }
})

test("a root refused during the fault fence leaves no host directory behind", () => {
  const host = new ProcessOwnerHost({
    ...pipeFreeOwnerHost,
    worker: () => new InProcessOwnerWorker() as unknown as Worker,
    allocate: (length) => new SharedArrayBuffer(length),
    allocateGrowable: (initial, maximum) =>
      new SharedArrayBuffer(initial, { maxByteLength: maximum }),
    launch() {},
    // The kernel fence stays pending: a root can still reach registration in this window.
    fault() {},
  })
  const root = (pid: number) => {
    const transport = createWorkerProcessTransport({ capacity: 4, pid })
    transport.data = { pipeRegistry: new PipePublicationRegistry().handle() }
    return transport
  }
  const filesystem = createTestVfsIdentity()
  host.registerRoot(root(1), filesystem)
  host.terminate()
  expect(() => host.registerRoot(root(2), filesystem)).toThrow("process owner was terminated")
  // Native stop released the accepted registration, and refusal enrolled no new backing.
  expect((Reflect.get(host, "ownerBackings") as Map<number, unknown>).size).toBe(0)
  host.dispose()
})

test("a stop proof sent inside the lane's opening that fails faults the owner before registration", () => {
  const worker = new InProcessOwnerWorker()
  const post = worker.postMessage.bind(worker)
  const sent: string[] = []
  worker.postMessage = (message: OwnerControlMessage) => {
    sent.push(worker.terminated ? `${message.type} after terminate` : message.type)
    if (message.type === "kernel-stopped") throw new Error("send refused")
    post(message)
  }
  const fenced: number[] = []
  let faults = 0
  const host = new ProcessOwnerHost({
    ...pipeFreeOwnerHost,
    worker: () => worker as unknown as Worker,
    kernel: {
      // A kernel already stopped runs the callback inside `open`.
      open(onStopped) {
        onStopped()
        return {
          laneId: 7,
          sab: new SharedArrayBuffer(LANE_TOTAL_BYTES),
          ownerEpoch: 1,
          port: new MessageChannel().port2,
        }
      },
      release() {},
      async fence(laneId) {
        fenced.push(laneId)
        return true
      },
    },
    allocate: (length) => new SharedArrayBuffer(length),
    allocateGrowable: (initial, maximum) =>
      new SharedArrayBuffer(initial, { maxByteLength: maximum }),
    launch() {},
    fault() {
      faults++
    },
  })
  const root = createWorkerProcessTransport({ capacity: 4 })
  root.data = { pipeRegistry: new PipePublicationRegistry().handle() }
  const filesystem = createTestVfsIdentity()
  const key = host.registerRoot(root, filesystem)
  expect(() => host.registerImage(key, root, filesystem)).toThrow(
    /process owner (send|kernel message) failed/,
  )
  expect(host.failed).toMatchObject({ name: "ProcessOwnerFault" })
  expect(faults).toBe(1)
  // The lane was tracked when the fault fenced it, and nothing went to the stopped owner.
  expect(fenced).toEqual([7])
  expect(sent).toEqual(["doorbell", "kernel", "kernel-stopped"])
  host.dispose()
})

test("a stop proof the page fails to send faults the owner instead of leaving it waiting", async () => {
  const worker = new InProcessOwnerWorker()
  const post = worker.postMessage.bind(worker)
  worker.postMessage = (message: OwnerControlMessage) => {
    if (message.type === "kernel-stopped") throw new Error("send refused")
    post(message)
  }
  let stopped: (() => void) | undefined
  let fences = 0
  let faults = 0
  const host = new ProcessOwnerHost({
    ...pipeFreeOwnerHost,
    worker: () => worker as unknown as Worker,
    kernel: {
      open(onStopped) {
        stopped = onStopped
        return {
          laneId: 7,
          sab: new SharedArrayBuffer(LANE_TOTAL_BYTES),
          ownerEpoch: 1,
          port: new MessageChannel().port2,
        }
      },
      release() {},
      async fence() {
        fences++
        return true
      },
    },
    allocate: (length) => new SharedArrayBuffer(length),
    allocateGrowable: (initial, maximum) =>
      new SharedArrayBuffer(initial, { maxByteLength: maximum }),
    launch() {},
    fault() {
      faults++
    },
  })
  const root = createWorkerProcessTransport({ capacity: 4 })
  root.data = { pipeRegistry: new PipePublicationRegistry().handle() }
  const filesystem = createTestVfsIdentity()
  host.registerImage(host.registerRoot(root, filesystem), root, filesystem)
  expect(stopped).toBeDefined()
  stopped!()
  expect(host.failed).toMatchObject({ name: "ProcessOwnerFault" })
  expect(faults).toBe(1)
  expect(fences).toBe(1)
  host.dispose()
})

/** An owner host on a real Worker whose stops fail, with a kernel lane that records releases. */
function laneOwnerWithFailedStop(epoch: unknown = 1) {
  const worker = new Worker(new URL("./fixtures/owner-probe-worker.ts", import.meta.url))
  const nativeStop = worker.terminate.bind(worker)
  const stop = spyOn(worker, "terminate").mockImplementation(() => {
    throw new Error("owner still running")
  })
  const released: number[] = []
  const host = new ProcessOwnerHost({
    ...pipeFreeOwnerHost,
    worker: () => worker,
    kernel: {
      open: () => ({
        laneId: 7,
        sab: new SharedArrayBuffer(LANE_TOTAL_BYTES),
        ownerEpoch: epoch as number,
        port: new MessageChannel().port2,
      }),
      async fence() {
        return true
      },
      release: (laneId) => void released.push(laneId),
    },
    allocate: (length) => new SharedArrayBuffer(length),
    allocateGrowable: (initial, maximum) =>
      new SharedArrayBuffer(initial, { maxByteLength: maximum }),
    launch() {},
    fault() {},
  })
  const root = createWorkerProcessTransport({ capacity: 4 })
  root.data = { pipeRegistry: new PipePublicationRegistry().handle() }
  const filesystem = createTestVfsIdentity()
  const key = host.registerRoot(root, filesystem)
  const register = () => host.registerImage(key, root, filesystem)
  return { worker, nativeStop, stop, released, host, register, key }
}

/** Whether the page still holds pipe `id`'s buffers for the owner's directory. */
function holdsOwnerPipe(host: ProcessOwnerHost, id: string): boolean {
  const holds: Map<number, Map<string, unknown>> = Reflect.get(host, "ownerPipes")
  return Array.from(holds.values()).some((pipes) => pipes.has(id))
}

const registeredPipe = (id: string) =>
  ({ id, buffer: new SharedArrayBuffer(64) }) as unknown as PipeSharedHandle

test("a registered pipe stays held for the owner through a failed stop, until one succeeds", async () => {
  const { nativeStop, stop, host, register, key } = laneOwnerWithFailedStop()
  try {
    register()
    host.pipeRegistered(key, registeredPipe("held"))
    expect(holdsOwnerPipe(host, "held")).toBe(true)
    host.dispose()
    expect(stop).toHaveBeenCalledTimes(1)
    // The owner may still map the pipe.
    expect(holdsOwnerPipe(host, "held")).toBe(true)
    stop.mockRestore()
    host.retryStop()
    await until(() => !holdsOwnerPipe(host, "held"), "owner exit")
  } finally {
    stop.mockRestore()
    nativeStop()
  }
})

test("an uncertain pipe registration send retains its hold across a failed stop until proven stop", async () => {
  const { worker, nativeStop, stop, host, register, key } = laneOwnerWithFailedStop()
  try {
    register()
    const send = worker.postMessage.bind(worker)
    worker.postMessage = (message: OwnerControlMessage, ...args: unknown[]) => {
      Reflect.apply(send, undefined, Array.of<unknown>(message).concat(args))
      if (message.type === "pipe-register") throw new Error("delivery not confirmed")
    }
    host.pipeRegistered(key, registeredPipe("uncertain"))
    expect(host.failed).toMatchObject({ name: "ProcessOwnerFault" })
    expect(stop).toHaveBeenCalledTimes(1)
    // The owner may have received the pipe registration and its stop failed: keep the hold.
    expect(holdsOwnerPipe(host, "uncertain")).toBe(true)
    stop.mockRestore()
    host.retryStop()
    await until(() => !holdsOwnerPipe(host, "uncertain"), "owner exit")
  } finally {
    stop.mockRestore()
    nativeStop()
  }
})

test("releasing a root before owner startup drops its queued pipe messages and holds", async () => {
  let started = false
  const { host, key } = registeredRootHost(() => {
    started = true
    return new InProcessOwnerWorker() as unknown as Worker
  })
  try {
    host.pipeRegistered(key, registeredPipe("pre-start-live"))
    host.pipeRegistered(key, registeredPipe("pre-start-retired"))
    host.pipeRetired(key, "pre-start-retired")
    expect(holdsOwnerPipe(host, "pre-start-live")).toBe(true)
    expect(await settles(host.releaseRoot(key), "pre-start root release")).toBe(true)
    expect(started).toBe(false)
    expect(holdsOwnerPipe(host, "pre-start-live")).toBe(false)
    expect(holdsOwnerPipe(host, "pre-start-retired")).toBe(false)
    const queued = Reflect.get(host, "queued") as { message: { type: string } }[]
    expect(queued).toEqual([])
  } finally {
    host.dispose()
  }
})

test("an authority lane the owner never received is released though its stop fails", () => {
  // The native send refuses to clone the lane message, so the owner never mapped the lane.
  const { nativeStop, stop, released, host, register } = laneOwnerWithFailedStop(() => 1)
  try {
    expect(register).toThrow()
    expect(host.failed).toMatchObject({ name: "ProcessOwnerFault" })
    expect(stop).toHaveBeenCalledTimes(1)
    expect(released).toEqual([7])
  } finally {
    stop.mockRestore()
    nativeStop()
    host.dispose()
  }
})

test("a kernel-released that races a failed stop still releases the authority lane", () => {
  const { worker, nativeStop, stop, released, host, register } = laneOwnerWithFailedStop()
  try {
    register()
    host.dispose()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(released).toEqual([])
    // The owner, still running, reports it dropped its view after the kernel's stop.
    worker.onmessage?.(new MessageEvent("message", { data: { type: "kernel-released" } }))
    expect(released).toEqual([7])
    // Its hold is gone; the registrations stay held until a stop succeeds.
    const holds = Array.from(
      (Reflect.get(host, "ownerBackings") as Map<PropertyKey, unknown>).keys(),
    )
    expect(holds.some((key) => typeof key === "symbol")).toBe(false)
    expect(holds.length).toBeGreaterThan(0)
  } finally {
    stop.mockRestore()
    nativeStop()
  }
})

test("a retired pipe's hold ends once the owner reports it dropped the pipe", async () => {
  const worker = new InProcessOwnerWorker()
  const { host, key, root, filesystem } = chargedOwner(() => worker as unknown as Worker)
  const pipes = [new PipeController({ relay: "manual" }), new PipeController({ relay: "manual" })]
  const [retired, live] = pipes.map((pipe) => pipe.retain(root.pid, "read"))
  try {
    host.registerImage(key, root, filesystem)
    host.pipeRegistered(key, pipeSharedHandle(retired!.handle()))
    host.pipeRegistered(key, pipeSharedHandle(live!.handle()))
    host.pipeRetired(key, retired!.handle().id)
    await until(() => !holdsOwnerPipe(host, retired!.handle().id), "the owner's pipe-retired")
    expect(holdsOwnerPipe(host, live!.handle().id)).toBe(true)
  } finally {
    host.dispose()
    for (const end of [retired, live]) end!.close()
    for (const pipe of pipes) pipe.dispose()
  }
})
function chargedOwner(worker: () => Worker, reservations = testReservations()) {
  const host = new ProcessOwnerHost({
    ...pipeFreeOwnerHost,
    worker,
    allocate: (length) =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
    allocateGrowable: (initial, maximum) =>
      reservations.buffer("control", { kind: "growable-buffer", initial, maximum: bytes(maximum) }),
    release: (lane) => reservations.release("control", lane),
    launch() {},
    fault() {},
  })
  const root = createWorkerProcessTransport({ capacity: 4 })
  root.data = { pipeRegistry: new PipePublicationRegistry().handle() }
  const filesystem = createTestVfsIdentity()
  const key = host.registerRoot(root, filesystem)
  return { host, reservations, root, filesystem, key }
}

test("an image keeps its root backing until an accepted host spawn settles", async () => {
  const prepared = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const worker = new InProcessOwnerWorker({
    barrier(step) {
      if (step !== "prepared") return
      prepared.resolve()
      return release.promise
    },
  })
  const { host, root, filesystem, key } = chargedOwner(() => worker as unknown as Worker)
  const descriptors = new DescriptorTable()
  const client = new WorkerProcessClient({
    transport: root,
    descriptors,
    codec: noDescriptors,
    postMessage() {},
  })
  const image = host.registerImage(key, root, filesystem, "command")
  const backings = Reflect.get(host, "ownerBackings") as Map<number, { readonly root?: unknown }>
  const rootBacking = backings.get(key)
  const pending = host.hostSpawn(image.key, () => hostClientSpawn(client, image.channel))
  void pending.catch(() => {})
  try {
    await settles(prepared.promise, "owner accepted the host spawn")
    // The owner's retirement acknowledgement only fulfills.
    void host.retireImage(image.key)
    void host.retireImage(image.key)
    const dropped = host.releaseRoot(key)
    // Retirement rejects the accepted spawn's waiter at once, and refuses a later one.
    await expect(settles(pending, "retired image spawn")).rejects.toThrow(
      "command image has retired",
    )
    const refused = host.hostSpawn(image.key, () => hostClientSpawn(client, image.channel))
    await expect(settles(refused, "spawn after retirement")).rejects.toThrow(
      "command image has retired",
    )
    // A round trip lets any premature retirement receipt arrive on this thread.
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(rootBacking).toBeDefined()
    expect(backings.get(key)).toBe(rootBacking)
    expect(backings.get(image.key)?.root).toBe(rootBacking)
    release.resolve()
    await expect(settles(dropped, "root retirement acknowledgement")).resolves.toBe(true)
    expect(backings.has(image.key)).toBe(false)
    expect(backings.has(key)).toBe(false)
  } finally {
    release.resolve()
    descriptors.dispose()
    host.dispose()
    await pending.catch(() => {})
  }
}, 30_000)

test("a failed owner startup returns the image lane it never shared", () => {
  const { host, reservations, root, filesystem, key } = chargedOwner(() => {
    throw new Error("owner creation failed")
  })
  try {
    expect(() => host.registerImage(key, root, filesystem, "guest")).toThrow(
      "owner creation failed",
    )
    expect(reservations.snapshot().reservedBytes).toBe(
      host.fault.byteLength + host.doorbell.byteLength,
    )
  } finally {
    host.dispose()
  }
})

function ownerWithFailedStop() {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(1024 ** 3),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const worker = new Worker(new URL("./fixtures/owner-probe-worker.ts", import.meta.url))
  const nativeStop = worker.terminate.bind(worker)
  const stop = spyOn(worker, "terminate").mockImplementation(() => {
    throw new Error("owner still running")
  })
  const fixture = chargedOwner(() => worker, reservations)
  const { filesystem } = fixture
  const invalid = { ...filesystem, caller: { ...filesystem.caller, rejectClone() {} } }
  return { ...fixture, worker, nativeStop, stop, invalid }
}

for (const phase of ["direct", "startup"] as const) {
  for (const delivery of ["rejected", "uncertain"] as const) {
    test(`a ${delivery} ${phase} image send keeps only backing the owner could hold`, async () => {
      const { reservations, worker, nativeStop, stop, host, root, filesystem, key, invalid } =
        ownerWithFailedStop()
      try {
        if (phase === "direct") host.registerImage(key, root, filesystem)
        const before = reservations.snapshot().reservedBytes
        if (delivery === "uncertain") {
          const send = worker.postMessage.bind(worker)
          worker.postMessage = (message: OwnerControlMessage, ...args: unknown[]) => {
            Reflect.apply(send, undefined, Array.of<unknown>(message).concat(args))
            if (message.type === "image") throw new Error("delivery not confirmed")
          }
        }
        expect(() =>
          host.registerImage(key, root, delivery === "rejected" ? invalid : filesystem),
        ).toThrow()
        await collectGarbage()
        expect(reservations.snapshot().reservedBytes).toBe(
          // The owner may map an image it may have received: its lane and its whole body region.
          before + (delivery === "uncertain" ? OWNER_LANE_BYTES + OWNER_BODY_MAX_BYTES : 0),
        )
        if (phase === "direct" && delivery === "rejected") {
          expect(host.failed).toBeUndefined()
          expect(stop).not.toHaveBeenCalled()
        } else {
          expect(host.failed).toMatchObject({ name: "ProcessOwnerFault" })
          expect(stop).toHaveBeenCalledTimes(1)
        }
        stop.mockImplementation(nativeStop)
        host.dispose()
        if (delivery === "uncertain")
          await until(() => reservations.snapshot().reservedBytes === before, "owner exit refund")
      } finally {
        stop.mockRestore()
        nativeStop()
      }
    }, 30_000)
  }
}

test("a failed startup flush drops a later host spawn's attachment it never served", async () => {
  const { reservations, nativeStop, stop, host, root, key, invalid } = ownerWithFailedStop()
  // A command image starts the owner lazily: its first host spawn flushes the invalid image.
  const image = host.registerImage(key, root, invalid, "command")
  const before = reservations.snapshot().reservedBytes
  const spawn = () =>
    host.hostSpawn(image.key, async () => {
      const cell = reservations.buffer("control", { kind: "fixed-buffer", length: bytes(4) })
      const plan = { ...request, bindings: [], resources: [], launchData: true }
      publishRaw(image.channel, encodeOwnerRequest(plan), { entries: [], data: { cell } })
      return never.then(() => 0)
    })
  try {
    await expect(spawn()).rejects.toMatchObject({ name: "ProcessOwnerFault" })
    expect(stop).toHaveBeenCalledTimes(1)
    await collectGarbage(() => reservations.snapshot().reservedBytes === before)
    expect(reservations.snapshot().reservedBytes).toBe(before)
  } finally {
    stop.mockRestore()
    nativeStop()
  }
}, 30_000)

test("a group member's owner lane stays charged after both sides retire the image", async () => {
  const worker = new InProcessOwnerWorker({})
  const released: SharedArrayBuffer[] = []
  const host = ownerHostOver(worker, { release: (buffer) => void released.push(buffer) })
  const root = createWorkerProcessTransport({ capacity: 4 })
  root.data = { pipeRegistry: new PipePublicationRegistry().handle() }
  const filesystem = createTestVfsIdentity()
  const rootKey = host.registerRoot(root, filesystem)
  const member = host.registerImage(rootKey, root, filesystem, "guest")
  const single = host.registerImage(rootKey, root, filesystem, "guest")
  const lanes = Reflect.get(host, "guestLanes") as Map<number, unknown>
  try {
    // The owner still has the lane. The member's stop cannot prove its guest view is gone.
    host.imageStopped(member.key, false)
    expect(lanes.has(member.key)).toBe(true)
    host.imageStopped(single.key, true)
    // The owner's retirement acknowledgement only fulfills.
    void host.retireImage(member.key)
    void host.retireImage(single.key)
    // The owner answers in order, so the member's drop was handled before this one's.
    await until(() => released.includes(single.channel.lane), "the single image's lane")
    expect(released).toEqual([single.channel.lane, single.channel.body])
    expect(lanes.size).toBe(0)
  } finally {
    host.dispose()
  }
})

for (const end of ["disposal", "fault"] as const) {
  test(`an owner that survives ${end} retains its image lanes until it stops`, async () => {
    const worker = new Worker(new URL("./fixtures/owner-probe-worker.ts", import.meta.url))
    const realStop = worker.terminate.bind(worker)
    const stop = spyOn(worker, "terminate").mockImplementation(() => {
      throw new Error("owner still running")
    })
    const { host, reservations, root, filesystem, key } = chargedOwner(() => worker)
    const guest = host.registerImage(key, root, filesystem, "guest").key
    const member = host.registerImage(key, root, filesystem, "guest").key
    const charged = reservations.snapshot().reservedBytes
    const laneBytes = (charged - host.fault.byteLength - host.doorbell.byteLength) / 2
    expect(laneBytes).toBeGreaterThan(0)
    const lanes = Reflect.get(host, "guestLanes") as Map<number, unknown>
    try {
      const ready = Promise.withResolvers<void>()
      worker.addEventListener("message", (event: MessageEvent) => {
        if (event.data.type === "echo") ready.resolve()
      })
      worker.postMessage({ type: "echo", id: 1 })
      await settles(ready.promise, "owner received the lanes")
      if (end === "fault") host.terminate()
      else host.dispose()
      host.imageStopped(guest, true)
      host.imageStopped(member, false)
      await collectGarbage()
      expect(lanes.has(guest)).toBe(true)
      expect(lanes.has(member)).toBe(true)
      expect(reservations.snapshot().reservedBytes).toBe(charged)
      stop.mockImplementation(realStop)
      host.dispose()
      await until(() => lanes.size === 0, "owner exit")
      expect(reservations.snapshot().reservedBytes).toBe(charged - laneBytes)
    } finally {
      stop.mockRestore()
      realStop()
    }
  }, 30_000)
}

/** Fail one post-reservation browser admission hook while parking its filesystem rollback. */
async function parkFailedBrowserAdmission() {
  const undo = Promise.withResolvers<void>()
  const f = await fixture({ rollback: () => undo.promise })
  const hook = spyOn(
    f.broker as unknown as { acquireProcess(): void },
    "acquireProcess",
  ).mockImplementationOnce(() => {
    throw new Error("post-reservation admission hook failed")
  })
  try {
    const child = await f.spawn()
    await until(() => f.exited.length === 1, "the staged rollback to start")
    const row = findDirectoryProcess(f.root, child)
    expect(row).toBeDefined()
    return { f, undo, child, row: row! }
  } finally {
    hook.mockRestore()
  }
}

test("disposing the browser broker during a parked failed-admission rollback still confirms and retires the child", async () => {
  const { f, undo, child, row } = await parkFailedBrowserAdmission()
  try {
    const disposing = f.broker.dispose()
    for (let turn = 0; turn < 5; turn++) await Promise.resolve()
    expect(findDirectoryProcess(f.root, child)).toBeDefined()
    expect(controlLoad(row.confirmed)).toBe(0)
    undo.resolve()
    await settles(disposing, "browser disposal")
    expect(f.launched).toEqual([])
    expect(f.exited).toHaveLength(1)
    expect(findDirectoryProcess(f.root, child)).toBeUndefined()
  } finally {
    undo.resolve()
    await f.close()
  }
})

test("a failed rollback during browser broker disposal leaves the child unconfirmed", async () => {
  const { f, undo, child, row } = await parkFailedBrowserAdmission()
  const failure = new Error("staged filesystem rollback failed")
  try {
    const disposing = f.broker.dispose()
    undo.reject(failure)
    await expect(settles(disposing, "browser disposal")).rejects.toMatchObject({ cause: failure })
    expect(f.launched).toEqual([])
    expect(findDirectoryProcess(f.root, child)).toBeDefined()
    expect(controlLoad(row.confirmed)).toBe(0)
  } finally {
    await f.close()
  }
})

test("direct kill during a parked failed-admission rollback defers waitForExit and exit observers until rollback finishes", async () => {
  const { f, undo, child, row } = await parkFailedBrowserAdmission()
  try {
    const supervisor = await f.broker.ready()
    let waited: ChildExitEvent["result"] | undefined
    const exitWait = supervisor.waitForExit(f.root.pid, child).then((result) => {
      waited = result
      return result
    })
    const observed: ChildExitEvent[] = []
    const stopObserving = supervisor.onChildExit((event) => {
      if (event.pid === child) observed.push(event)
    })
    try {
      await f.broker.kill(child, 9)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(waited).toBeUndefined()
      expect(observed).toEqual([])
      expect(controlLoad(row.confirmed)).toBe(0)
      undo.resolve()
      const result = await settles(exitWait, "host exit wait")
      expect(result).toMatchObject({ kind: "signaled", code: 9 })
      expect(observed).toHaveLength(1)
      expect(observed[0]!.result).toMatchObject({ kind: "signaled", code: 9 })
      expect(controlLoad(row.confirmed)).toBe(1)
      expect(f.launched).toEqual([])
    } finally {
      stopObserving()
    }
  } finally {
    undo.resolve()
    await f.close()
  }
})

test("a rejected authority fence keeps turn-P enrollments until the kernel proves stopped", async () => {
  const fenceError = new Error("authority lane fence rejected")
  const { f, registry, child } = await parkBetweenPAndC({
    authorityLane: {
      async fenceSpawnLane() {
        throw fenceError
      },
    },
  })
  try {
    await settles(f.broker.dispose(), "disposal with rejected fence")
    expect(f.diagnostics).toContain(fenceError)
    expect(registry.enrolledPids()).toContain(child)
    expect(registry.isRevoked(child)).toBe(false)
    // Retrying owner stop without fence proof still does not sweep.
    f.broker.suspend()
    expect(registry.enrolledPids()).toContain(child)
    expect(registry.isRevoked(child)).toBe(false)
    // Once the kernel proves stopped, the retained enrollment is swept.
    f.kernel.stop()
    expect(registry.enrolledPids()).not.toContain(child)
    expect(registry.isRevoked(child)).toBe(true)
  } finally {
    await f.close()
  }
})

test("a held successful authority fence keeps turn-P enrollments until acknowledged", async () => {
  const gate = Promise.withResolvers<void>()
  let fenceStarted = false
  const { f, registry, child } = await parkBetweenPAndC({
    authorityLane: {
      async fenceSpawnLane() {
        fenceStarted = true
        await gate.promise
        return true
      },
    },
  })
  try {
    const disposing = f.broker.dispose()
    await until(() => fenceStarted, "authority fence start")
    expect(f.worker().terminated).toBe(true)
    expect(registry.enrolledPids()).toContain(child)
    expect(registry.isRevoked(child)).toBe(false)
    gate.resolve()
    await settles(disposing, "disposal after acknowledged fence")
    expect(registry.enrolledPids()).not.toContain(child)
    expect(registry.isRevoked(child)).toBe(true)
  } finally {
    gate.resolve()
    await f.close()
  }
})

test("an unacknowledged production SharedFilesystem fence keeps turn-P enrollments until the kernel Worker stops", async () => {
  const Kernel = kernelWorkerClass()
  const fake = new Kernel() as KernelWorkerFake & {
    onerror: ((event: ErrorEvent) => void) | null
    postMessage(message: KernelWorkerRequest): void
    terminate(): void
  }
  const heldFences: KernelWorkerRequest[] = []
  const post = fake.postMessage.bind(fake)
  fake.postMessage = (message: KernelWorkerRequest) => {
    if (message.type === "fenceSpawnLane") heldFences.push(message)
    else post(message)
  }
  let terminateAttempts = 0
  const realTerminate = fake.terminate.bind(fake)
  fake.terminate = () => {
    if (terminateAttempts++ === 0) throw new Error("kernel terminate failed")
    realTerminate()
  }
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: () => fake as unknown as Worker,
  })
  await fs.ready()
  const { f, registry, child } = await parkBetweenPAndC({
    authorityLane: {
      openSpawnLane: (stopped) => fs.openSpawnLane(stopped),
      fenceSpawnLane: (laneId) => fs.fenceSpawnLane(laneId),
      releaseSpawnLane: (laneId) => fs.releaseSpawnLane(laneId),
    },
  })
  try {
    const disposing = f.broker.dispose()
    await until(() => heldFences.length === 1, "the production fence RPC")
    // The kernel is lost while its first terminate fails, leaving the fence unacknowledged.
    fake.onerror?.({ message: "kernel crashed" } as ErrorEvent)
    await settles(disposing, "disposal after unacknowledged production fence")
    expect(registry.enrolledPids()).toContain(child)
    expect(registry.isRevoked(child)).toBe(false)
    // Once filesystem disposal actually terminates the kernel Worker, the enrollment is swept.
    await fs.dispose().catch(() => {})
    expect(registry.enrolledPids()).not.toContain(child)
    expect(registry.isRevoked(child)).toBe(true)
  } finally {
    await f.close()
    await fs.dispose().catch(() => {})
  }
})

test("retiring an unstarted command image drops its join, lane, and queue before refunding its area", async () => {
  const reservations = testReservations()
  let started = false
  let releaseSawLivePageView = false
  const host: ProcessOwnerHost = new ProcessOwnerHost({
    ...pipeFreeOwnerHost,
    worker: () => {
      started = true
      throw new Error("owner worker must not start for unstarted command retirement")
    },
    allocate: (length) =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
    allocateGrowable: (initial, maximum) =>
      reservations.buffer("control", { kind: "growable-buffer", initial, maximum: bytes(maximum) }),
    release: (buffer) => {
      const lanes = Reflect.get(host, "lanes") as Map<number, unknown>
      if (host.joins.size > 0 || lanes.size > 0) releaseSawLivePageView = true
      reservations.release("control", buffer)
    },
    launch() {},
    fault() {},
  })
  const root = createWorkerProcessTransport({ capacity: 4 })
  root.data = { pipeRegistry: new PipePublicationRegistry().handle() }
  const filesystem = createTestVfsIdentity()
  const baseline = reservations.snapshot().reservedBytes
  const rootKey = host.registerRoot(root, filesystem)
  const image = host.registerImage(rootKey, root, filesystem, "command")
  const lanes = Reflect.get(host, "lanes") as Map<number, unknown>
  try {
    expect(reservations.snapshot().reservedBytes).toBe(
      baseline + OWNER_LANE_BYTES + OWNER_BODY_MAX_BYTES,
    )
    // The owner's retirement acknowledgement only fulfills.
    void host.retireImage(image.key)
    expect(await settles(host.releaseRoot(rootKey), "unstarted root release")).toBe(true)
    const queued = Reflect.get(host, "queued") as unknown[]
    const backings = Reflect.get(host, "ownerBackings") as Map<unknown, unknown>
    expect(started).toBe(false)
    expect(queued).toEqual([])
    expect(host.joins.has(image.key)).toBe(false)
    expect(lanes.has(image.key)).toBe(false)
    expect(backings.size).toBe(0)
    expect(releaseSawLivePageView).toBe(false)
    expect(reservations.snapshot().reservedBytes).toBe(baseline)
  } finally {
    host.dispose()
  }
})

test("a retired unstarted command keeps its request area charged until counted pipe notices drain", async () => {
  let started = false
  const { host, reservations, root, filesystem, key } = chargedOwner(() => {
    started = true
    throw new Error("owner worker must not start for unstarted command retirement")
  })
  const baseline = reservations.snapshot().reservedBytes
  const image = host.registerImage(key, root, filesystem, "command")
  const lanes = Reflect.get(host, "lanes") as Map<number, unknown>
  const pipe = new PipeController({ relay: "manual" })
  const end = pipe.retain(root.pid, "read")
  try {
    const withArea = baseline + OWNER_LANE_BYTES + OWNER_BODY_MAX_BYTES
    expect(reservations.snapshot().reservedBytes).toBe(withArea)
    // Count and post a pipe notice before retiring; delivery happens on a later message turn.
    ownerAttachmentPort(image.channel).postPipe(end.handle())
    // The owner's retirement acknowledgement only fulfills.
    void host.retireImage(image.key)
    expect(await settles(host.releaseRoot(key), "unstarted root release")).toBe(true)
    expect(started).toBe(false)
    expect(Reflect.get(host, "queued") as unknown[]).toEqual([])
    // The join is still draining the counted pipe notice, so both the lane view and charge stay.
    expect(host.joins.has(image.key)).toBe(true)
    expect(lanes.has(image.key)).toBe(true)
    expect(reservations.snapshot().reservedBytes).toBe(withArea)
    await until(() => !host.joins.has(image.key), "counted pipe notice drain")
    expect(lanes.has(image.key)).toBe(false)
    expect(Reflect.get(host, "queued") as unknown[]).toEqual([])
    expect(reservations.snapshot().reservedBytes).toBe(baseline)
  } finally {
    host.dispose()
    end.close()
    pipe.dispose()
  }
})

test("a retired started command keeps its request area charged until its join drains counted pipe notices", async () => {
  const worker = new InProcessOwnerWorker()
  const { host, reservations, root, filesystem, key } = chargedOwner(
    () => worker as unknown as Worker,
  )
  const baseline = reservations.snapshot().reservedBytes
  // Start the owner with a sibling image, then register the command image under test.
  const keeper = host.registerImage(key, root, filesystem, "embedder")
  const withKeeper = reservations.snapshot().reservedBytes
  const command = host.registerImage(key, root, filesystem, "command")
  const withCommand = withKeeper + OWNER_LANE_BYTES + OWNER_BODY_MAX_BYTES
  const lanes = Reflect.get(host, "lanes") as Map<number, unknown>
  const backings = Reflect.get(host, "ownerBackings") as Map<number, unknown>
  try {
    expect(reservations.snapshot().reservedBytes).toBe(withCommand)
    // Announce one pipe notice on the lane without delivering it yet.
    new OwnerRequestLane(
      { lane: command.channel.lane, body: command.channel.body },
      command.channel.doorbell,
    ).announce()
    // The owner's retirement acknowledgement only fulfills.
    void host.retireImage(command.key)
    // Wait for the owner Worker to drop its view and send `image-settled`.
    await until(() => !backings.has(command.key), "owner image-settled")
    // The join still awaits the counted pipe notice, so the page lane and area charge remain.
    expect(host.joins.has(command.key)).toBe(true)
    expect(lanes.has(command.key)).toBe(true)
    expect(reservations.snapshot().reservedBytes).toBe(withCommand)
    // Abandoning or delivering the notice releases the join, drops the lane, and refunds the area.
    host.joins.terminated(command.key)
    await until(() => !host.joins.has(command.key), "join release")
    expect(lanes.has(command.key)).toBe(false)
    expect(reservations.snapshot().reservedBytes).toBe(withKeeper)
    expect(keeper.key).toBeGreaterThan(0)
    expect(baseline).toBeGreaterThan(0)
  } finally {
    host.dispose()
  }
})

test("an owner confirm reply reports an auto-reap only for the literal true", async () => {
  for (const [autoReaped, expected] of [
    [true, true],
    [false, false],
    [1, false],
    ["true", false],
  ] as const) {
    const worker = new InProcessOwnerWorker()
    const post = worker.postMessage.bind(worker)
    worker.postMessage = (message: OwnerControlMessage) => {
      if (message.type !== OwnerControlType.CONFIRM_PROCESS) return post(message)
      // A reply that skipped the owner's typing: the page must not trust its autoReaped.
      const data = { ...message, type: OwnerPageType.PROCESS_CONFIRMED, job: 0, autoReaped }
      queueMicrotask(() => worker.onmessage?.({ data } as MessageEvent))
    }
    const { host, key } = registeredRootHost(() => worker as unknown as Worker)
    try {
      const confirmed = await settles(host.confirmProcess(key, 1, 2), "the owner's confirm reply")
      expect(confirmed.autoReaped).toBe(expected)
    } finally {
      host.dispose()
    }
  }
})

test("a refused post drops only that message when the Worker's own post sends or throws", () => {
  // The browser's native Worker post and Node's NodeWorker post both qualify; a wrapper does not.
  expect(postSendsOrThrows(Worker.prototype.postMessage)).toBe(true)
  expect(postSendsOrThrows(NodeWorker.prototype.postMessage)).toBe(true)
  for (const sendsOrThrows of [true, false]) {
    const worker = new InProcessOwnerWorker()
    const post = worker.postMessage.bind(worker)
    let refuseRoots = false
    const refusing = (message: OwnerControlMessage) => {
      if (refuseRoots && message.type === OwnerControlType.ROOT) throw new Error("post refused")
      post(message)
    }
    if (sendsOrThrows) registerSendOrThrowPost(refusing)
    worker.postMessage = refusing
    let faults = 0
    const host = new ProcessOwnerHost({
      ...pipeFreeOwnerHost,
      worker: () => worker as unknown as Worker,
      allocate: (length) => new SharedArrayBuffer(length),
      allocateGrowable: (initial, maximum) =>
        new SharedArrayBuffer(initial, { maxByteLength: maximum }),
      launch() {},
      fault() {
        faults++
      },
    })
    const root = () => {
      const transport = createWorkerProcessTransport({ capacity: 4 })
      transport.data = { pipeRegistry: new PipePublicationRegistry().handle() }
      return transport
    }
    // The first root's image starts the owner; the second root is posted directly.
    const first = root()
    const filesystem = createTestVfsIdentity()
    host.registerImage(host.registerRoot(first, filesystem), first, filesystem)
    const backings = (Reflect.get(host, "ownerBackings") as Map<number, unknown>).size
    refuseRoots = true
    expect(() => host.registerRoot(root(), filesystem)).toThrow(
      sendsOrThrows ? "post refused" : /process owner send failed/,
    )
    expect(host.failed === undefined).toBe(sendsOrThrows)
    expect(faults).toBe(sendsOrThrows ? 0 : 1)
    // A dropped root leaves no backing behind; the first root is untouched.
    if (sendsOrThrows)
      expect((Reflect.get(host, "ownerBackings") as Map<number, unknown>).size).toBe(backings)
    host.dispose()
  }
})

test("a lifetime reply the page fails to receive faults the owner instead of rejecting unobserved", async () => {
  const refused = new Error("lifetime reply refused")
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  try {
    const posted: OwnerPageMessage[] = []
    const service = new ProcessOwnerService(
      {
        postMessage(message) {
          if ((message as { type: string }).type === WorkerLifetimeType.REPORT) throw refused
          posted.push(message)
        },
      },
      undefined,
      undefined,
      undefined,
      null,
    )
    // Without Web Locks the arm is never held, and the owner still answers without a client.
    service.handle({ type: WorkerLifetimeType.HOLD, arm: { exit: "exit", anchors: [] } })
    const cap = performance.now() + 5_000
    while (posted.length === 0 && performance.now() < cap)
      await new Promise<void>((resolve) => setTimeout(resolve, 1))
    expect(posted).toEqual([{ type: OwnerPageType.FAULT, message: String(refused) }])
    // Unhandled rejections are reported after the microtask queue drains.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
})

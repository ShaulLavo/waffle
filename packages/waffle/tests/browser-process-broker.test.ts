import { bytes, type RuntimeReservations } from "../memory/reservations.js"
import { testReservations } from "./fixtures/shared-memory-platform.js"
import { startFixtureChild } from "./fixtures/browser-process-child.js"
import { onAbandonedTest, swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { TaggedCells, controlLoad } from "../proc/control.js"
import {
  collectDirectoryJob,
  collectDirectoryProcess,
  confirmDirectoryProcess,
  findDirectoryJob,
} from "../proc/directory.js"
import { afterEach, expect, spyOn, test } from "bun:test"
import {
  BrowserProcessBroker,
  type ProcessController,
  type ProcessFilesystem,
} from "../browser/process-broker.js"
import type { RootDirectories } from "../browser/process-broker/root-directories.js"
import type { DescriptorTransport } from "../browser/process-broker/descriptor-transport.js"
import type { TerminalOutputs } from "../browser/process-broker/terminal-outputs.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessTable } from "../proc/table.js"
import type { RootProcessOptions } from "../proc/supervisor.js"
import type { WorkerProcessBroker } from "../proc/worker-broker.js"
import {
  createWorkerProcessTransport,
  ownerAttachmentPort,
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client.js"
import { ProcessErrno, type ProcessExit, type SpawnRequest } from "../proc/types.js"
import {
  attachOwner,
  guestChannel,
  inProcessOwner,
  spawnableFilesystem,
  spawnFromRoot,
} from "./owner-page-helpers.js"
import { DescriptorTable } from "../core/descriptors.js"
import {
  connectTestVfsPair as connectFilesystemIdentity,
  createTestVfsIdentity as createFilesystemIdentity,
} from "./vfs-test-fs.js"
import { revokeVfsIdentity as revokeFilesystem, type VfsIdentity } from "../vfs/runtime-bridge.js"
import { createSignalState, type SignalTransport, SignalClaim } from "../proc/signals.js"

useGlobalWorkerRestore(afterEach)
import {
  OutcomeCell,
  claimOutcome,
  markStarted,
  outcomeWord,
  readOutcome,
} from "../proc/outcome.js"
import {
  type PipeEndpoint,
  PipeErrno,
  PipePublicationRegistry,
  type PipeReservation,
} from "../proc/pipes.js"
import { pipeSharedHandle, SharedPipe } from "../proc/pipe/shared-pipe.js"
import { claimBootstrap } from "../core/control/bootstrap-claim.ts"
import { WorkerPipeHost, type WorkerPipeBroker } from "../proc/worker-pipes.js"
import { mainImageOwner } from "./fixtures/image-owner.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"

function chargedRegistry(
  reservations: RuntimeReservations,
  options: ConstructorParameters<typeof PipePublicationRegistry>[0] = {},
): PipePublicationRegistry {
  return new PipePublicationRegistry({
    ...options,
    allocate: (initial, maximum) =>
      reservations.buffer("pipe-registry", {
        kind: "growable-buffer",
        initial,
        maximum: bytes(maximum),
      }),
  })
}

/** A process table whose registry holds one interruptible empty-module `fixture` executable. */
function interruptibleFixtureProcesses() {
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities),
    registry = new ExecutableRegistry()
  registry.register("fixture", {
    adapter: "fixture",
    module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
    interruptible: true,
  })
  return { identities, table, registry }
}

/** A broker whose supervisor activation is counted and whose launches are never expected. */
function lazyBroker() {
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities)
  let activations = 0
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry: new ExecutableRegistry(),
    activate: async () => {
      activations++
      return import("../proc/index.js")
    },
    filesystem: unusedFilesystem(),
    launch() {
      throw new Error("unused")
    },
  })
  return { identities, table, broker, activations: () => activations }
}

function unusedFilesystem(): ProcessFilesystem {
  return spawnableFilesystem({
    connect() {
      throw new Error("unused")
    },
    revoke() {},
    reap() {},
    async quiesce() {},
  })
}

type InProcessOwner = ReturnType<typeof inProcessOwner>
const fixtureRequest: SpawnRequest = {
  executable: "fixture",
  argv: [],
  env: {},
  cwd: "/",
  job: -1,
  fds: [],
}

/**
 * Commit a spawn from an adopted page root through an in-process owner and keep its launch
 * payload away from the page: the child's directory row exists, nothing on the page knows it.
 */
async function commitChild(
  broker: BrowserProcessBroker,
  owner: InProcessOwner,
  client: WorkerProcessClient,
  request: Partial<SpawnRequest> = {},
) {
  attachOwner(broker, client)
  owner.hold()
  const pid = await publishHostSpawn(client, client.pid, { ...fixtureRequest, ...request })
  const payload = owner.workers.at(-1)!.payloads.get(pid)!
  return { pid, payload, transport: payload.transport }
}

/** Wait until every in-flight receipt has registered, refused, or settled. */
async function settledReceipts(broker: BrowserProcessBroker) {
  const owners: { readonly receipts: { readonly pending: number } } = Reflect.get(broker, "owners")
  const receipts = owners.receipts
  const deadline = performance.now() + 10_000
  while (receipts.pending) {
    if (performance.now() > deadline) throw new Error("spawn receipts did not settle")
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

/** Deliver every held payload and wait until the page settled `pid`. */
async function admitChild(broker: BrowserProcessBroker, owner: InProcessOwner, pid: number) {
  await owner.deliver()
  await broker.admitted(pid)
}
/**
 * Spawn `executable` from an adopted page root through the in-process owner. The page starts the
 * child as it admits it, so a test that acts before the start settles gates the fixture's module.
 */
async function ownerFixtureChild(
  broker: BrowserProcessBroker,
  identities: ProcessIdentityAllocator,
  executable: string,
  argv: string[] = [],
) {
  const { root, notices, client } = adoptedRootClientFixture(identities, 8)
  await broker.adoptRuntimeRoot(root, { memory: [] })
  attachOwner(broker, client)
  const pid = await spawnFromRoot(broker, client, { executable, argv })
  const supervisor = await broker.ready()
  const job = supervisor.jobOf(pid)
  /** The root collects the child's background job once it is empty, as a page embedder does. */
  const reap = async () => {
    let result: ProcessExit | null = null
    await until(() => (result = client.waitJob(root.pid, job)) !== null)
    while (notices.length) await broker.runtimeMessage(notices.shift()!, root.pid)
    return result!
  }
  return { root: root.pid, supervisor, pid, reap }
}

/** A registry module factory that settles with `outcome` only once the test opens it. */
function gatedModule(outcome: () => WebAssembly.Module) {
  const gate = Promise.withResolvers<void>()
  return { module: () => gate.promise.then(outcome), open: () => gate.resolve() }
}
const emptyModule = () => new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))

function pipeClientFixture(identities: ProcessIdentityAllocator) {
  const root = createWorkerProcessTransport({
    pid: identities.pid(),
    job: identities.job(),
    identity: identities.buffer,
  })
  root.data = { filesystem: createFilesystemIdentity() }
  const messages: WorkerProcessMessage[] = [],
    descriptors = new DescriptorTable()
  const host = new WorkerPipeHost({ transport: root })
  const client = new WorkerProcessClient({
    transport: root,
    descriptors,
    codec: host.codec(),
    postMessage: (message) => messages.push(message),
  })
  return { root, messages, descriptors, client, host }
}

/** A runtime root client whose descriptor codec is never used; spawn notices land in `notices`. */
function adoptedRootClientFixture(identities: ProcessIdentityAllocator, capacity: number) {
  const root = createWorkerProcessTransport({
    pid: identities.pid(),
    job: identities.job(),
    identity: identities.buffer,
    capacity,
  })
  root.data = { filesystem: createFilesystemIdentity() }
  const descriptors = new DescriptorTable(),
    notices: WorkerProcessMessage[] = []
  const client = new WorkerProcessClient({
    transport: root,
    descriptors,
    codec: {
      export() {
        throw new Error("unused")
      },
      import() {
        throw new Error("unused")
      },
      discard() {},
    },
    postMessage: (message) => notices.push(message),
  })
  return { root, descriptors, notices, client }
}

test("one browser process owner admits multiple roots with shared monotonically allocated identities", async () => {
  const identities = new ProcessIdentityAllocator()
  const table = new ProcessTable(identities)
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry: new ExecutableRegistry(),
    filesystem: unusedFilesystem(),
    launch() {
      throw new Error("unknown adapter")
    },
  })
  try {
    const first = createWorkerProcessTransport({
      pid: identities.pid(),
      job: identities.job(),
      identity: identities.buffer,
    })
    const second = createWorkerProcessTransport({
      pid: identities.pid(),
      job: identities.job(),
      identity: identities.buffer,
    })
    first.data = { filesystem: createFilesystemIdentity() }
    second.data = { filesystem: createFilesystemIdentity() }
    await broker.adoptRuntimeRoot(first, { memory: [] })
    const supervisor = await broker.ready()
    await broker.adoptRuntimeRoot(second, { memory: [] })
    expect(supervisor.table).toBe(table)
    expect(supervisor.get(workerProcessState(first).pid)?.parentPid).toBe(0)
    expect(supervisor.get(workerProcessState(second).pid)?.parentPid).toBe(0)
    expect(workerProcessState(second).pid).toBeGreaterThan(workerProcessState(first).pid)
    await broker.rootExit(workerProcessState(first).pid, 0)
    expect(supervisor.get(workerProcessState(second).pid)?.result).toBeNull()
  } finally {
    await broker.dispose()
  }
})

test("root admission cannot create a live process behind concurrent disposal", async () => {
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities)
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry: new ExecutableRegistry(),
    filesystem: unusedFilesystem(),
    launch() {
      throw new Error("unused")
    },
  })
  const admission = broker.adoptRoot({ memory: [], pid: identities.pid(), job: identities.job() })
  const disposal = broker.dispose()
  await expect(admission).rejects.toThrow(/disposed/)
  await disposal
  expect(Array.from(table.values())).toHaveLength(0)
})

test("revocation never allocates a process in an unrelated root pipe registry", async () => {
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities)
  const reservations = testReservations()
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations,
    identities,
    table,
    registry: new ExecutableRegistry(),
    filesystem: unusedFilesystem(),
    launch() {
      throw new Error("unused")
    },
  })
  const roots = [0, 1].map(() => {
    const transport = createWorkerProcessTransport({
      pid: identities.pid(),
      job: identities.job(),
      identity: identities.buffer,
    })
    transport.data = {
      filesystem: createFilesystemIdentity(),
      pipeRegistry: chargedRegistry(reservations, {
        processCapacity: 1,
        cellsPerProcess: 1,
        maxCells: 1,
      }).handle(),
    }
    return transport
  })
  try {
    for (const root of roots) await broker.adoptRuntimeRoot(root, { memory: [] })
    await broker.ready()
    for (const root of roots) await broker.rootExit(workerProcessState(root).pid, 0)
    expect(
      roots.map((root) => {
        try {
          workerProcessState(root)
          return false
        } catch {
          return true
        }
      }),
    ).toEqual([true, true])
    expect(Array.from(table.values())).toHaveLength(0)
  } finally {
    await broker.dispose()
  }
})

test("failed direct root activation retains its consumer fence and stop capability", async () => {
  const proc = await import("../proc/index.js")
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities)
  const failure = new Error("partial root initialization failed")
  let release!: () => void
  const fence = new Promise<void>((resolve) => {
    release = resolve
  })
  let revoked = 0,
    stopped = 0,
    descriptorsReleased = 0
  class PartialSupervisor extends proc.ProcessSupervisor {
    override createRoot(options: RootProcessOptions): never {
      const pid = super.createRoot(options)
      this.get(pid)!.image.descriptors.open(
        {
          kind: "terminal",
          read: () => 0,
          write: () => 0,
          readiness: () => ({ readable: false, writable: true, hangup: false }),
        },
        0n,
        0n,
        () => {
          descriptorsReleased++
        },
      )
      throw failure
    }
  }
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry: new ExecutableRegistry(),
    activate: async () => ({ ...proc, ProcessSupervisor: PartialSupervisor }),
    onError() {},
    filesystem: spawnableFilesystem({
      connect() {
        throw new Error("unused")
      },
      revoke() {
        revoked++
      },
      reap() {},
      quiesce: () => fence,
    }),
    launch() {
      throw new Error("unused")
    },
  })
  try {
    await expect(
      broker.adoptRoot(
        { memory: [], pid: identities.pid(), job: identities.job() },
        {
          filesystem: createFilesystemIdentity(),
          stop() {
            stopped++
          },
        },
      ),
    ).rejects.toBe(failure)
    const disposal = broker.dispose()
    expect(revoked).toBe(1)
    expect(stopped).toBe(0)
    expect(descriptorsReleased).toBe(1)
    release()
    await disposal
    expect(stopped).toBe(1)
    expect(Array.from(table.values())).toHaveLength(0)
  } finally {
    release()
    await broker.dispose()
  }
})

test("adopting and closing a pipe-only root never activates a supervisor", async () => {
  const { identities, table, broker, activations } = lazyBroker()
  try {
    const root = createWorkerProcessTransport({
      pid: identities.pid(),
      job: identities.job(),
      identity: identities.buffer,
    })
    root.data = { filesystem: createFilesystemIdentity() }
    await broker.adoptRuntimeRoot(root, { memory: [] })
    await broker.rootExit(workerProcessState(root).pid, 0)
    expect(activations()).toBe(0)
    expect(Array.from(table.values())).toHaveLength(0)
  } finally {
    await broker.dispose()
  }
})

test("explicit lazy root identities advance the shared allocator before activation", async () => {
  const { identities, table, broker, activations } = lazyBroker()
  try {
    broker.reserveRoot({ pid: 1, job: 1 })
    expect(broker.reserveRoot({})).toBe(2)
    broker.reserveRoot({ pid: 40, job: 70 })
    expect(identities.pid()).toBe(41)
    expect(identities.job()).toBe(71)
    expect(activations()).toBe(0)
    expect(Array.from(table.values())).toHaveLength(0)
    const supervisor = await broker.ready()
    expect(supervisor.get(1)?.job).toBe(1)
    expect(supervisor.get(2)?.job).toBe(2)
    expect(supervisor.get(40)?.job).toBe(70)
    for (const pid of [1, 2, 40]) {
      expect(supervisor.get(pid)!.processIdentity).toEqual({ pid, parentPid: 0 })
      expect(Object.isFrozen(supervisor.get(pid)!.processIdentity)).toBe(true)
    }
  } finally {
    await broker.dispose()
  }
})

test("job kill publishes every lazy direct and runtime root before callbacks and activation", async () => {
  const proc = await import("../proc/index.js")
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities)
  let releaseActivation!: (value: typeof proc) => void
  const activation = new Promise<typeof proc>((resolve) => {
    releaseActivation = resolve
  })
  const signals = (): SignalTransport => ({
    signalState: createSignalState(),
    outcome: outcomeWord(),
    interrupt: new Int32Array(new SharedArrayBuffer(4)),
    requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
  })
  const first = signals(),
    second = signals(),
    unrelated = signals()
  const job = identities.job(),
    otherJob = identities.job()
  const generic = createWorkerProcessTransport({
    pid: identities.pid(),
    job,
    identity: identities.buffer,
  })
  generic.data = { filesystem: createFilesystemIdentity() }
  const genericState = workerProcessState(generic)
  const snapshots: (number | null)[][] = []
  const snapshot = () =>
    snapshots.push(
      [first, second, genericState.signals, unrelated].map(
        (state) => readOutcome(state.outcome)?.status ?? null,
      ),
    )
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry: new ExecutableRegistry(),
    activate: () => activation,
    filesystem: unusedFilesystem(),
    launch() {
      throw new Error("unused")
    },
  })
  let killing: Promise<void> | undefined
  try {
    const firstPid = broker.reserveRoot(
      { pid: identities.pid(), job, ...first },
      { wake: snapshot },
    )
    const secondPid = broker.reserveRoot(
      { pid: identities.pid(), job, ...second },
      { wake: snapshot },
    )
    const otherPid = broker.reserveRoot(
      { pid: identities.pid(), job: otherJob, ...unrelated },
      { wake: snapshot },
    )
    await broker.adoptRuntimeRoot(generic, { memory: [], wake: snapshot })
    killing = broker.killJob(job, 9)
    const deadline = performance.now() + 5_000
    while (snapshots.length < 4 && performance.now() < deadline) await Bun.sleep(1)
    expect(readOutcome(first.outcome)?.status).toBe(137)
    expect(readOutcome(second.outcome)?.status).toBe(137)
    expect(readOutcome(genericState.signals.outcome)?.status).toBe(137)
    expect(readOutcome(unrelated.outcome)).toBeNull()
    expect(snapshots).toHaveLength(4)
    for (const observed of snapshots) expect(observed).toEqual([137, 137, 137, null])
    expect(Array.from(table.values())).toHaveLength(0)
    releaseActivation(proc)
    await killing
    const supervisor = await broker.ready()
    expect(supervisor.get(firstPid)?.result?.status).toBe(137)
    expect(supervisor.get(secondPid)?.result?.status).toBe(137)
    // Runtime roots also wait for the asynchronous shared-resource cleanup fence.
    expect(await supervisor.waitForExit(0, genericState.pid)).toMatchObject({ status: 137 })
    expect(supervisor.get(otherPid)?.result).toBeNull()
  } finally {
    releaseActivation(proc)
    try {
      await killing
    } finally {
      await broker.dispose()
    }
  }
})

test("disposal settles every consumer stop before disposing fenced relays and reports every failure", async () => {
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities)
  const stopFailure = new Error("first consumer stop failed"),
    pipeFailure = new Error("relay cleanup failed")
  let releaseFence!: () => void, releaseStop!: () => void, startedStop!: () => void
  const fence = new Promise<void>((resolve) => {
    releaseFence = resolve
  })
  const stop = new Promise<void>((resolve) => {
    releaseStop = resolve
  })
  const stopping = new Promise<void>((resolve) => {
    startedStop = resolve
  })
  const events: string[] = []
  const reservations = testReservations()
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations,
    identities,
    table,
    registry: new ExecutableRegistry(),
    filesystem: spawnableFilesystem({
      connect() {
        throw new Error("unused")
      },
      revoke() {},
      reap() {},
      quiesce: () => fence,
    }),
    launch() {
      throw new Error("unused")
    },
  })
  const roots = [0, 1].map(() => {
    const root = createWorkerProcessTransport({
      pid: identities.pid(),
      job: identities.job(),
      identity: identities.buffer,
    })
    const registry = chargedRegistry(reservations)
    registry.registerProcess(root.pid)
    root.data = { filesystem: createFilesystemIdentity(), pipeRegistry: registry.handle() }
    return { root, registry }
  })
  // An embedder's root posts its pipe notices on its owner channel's attachment port.
  const host = new WorkerPipeHost({
    transport: roots[0]!.root,
    registry: roots[0]!.registry,
    notice: (handle) =>
      ownerAttachmentPort(broker.processOwner(roots[0]!.root.pid)).postPipe(handle),
  })
  const pipes = Reflect.get(broker, "pipes") as WorkerPipeBroker
  const disposePipes = pipes.dispose.bind(pipes)
  pipes.dispose = () => {
    events.push("pipes")
    disposePipes()
    throw pipeFailure
  }
  let endpoints: ReturnType<WorkerPipeHost["createPipe"]> | undefined
  let disposal: Promise<unknown> | undefined
  try {
    await broker.adoptRuntimeRoot(roots[0]!.root, {
      memory: [],
      stop() {
        events.push("first-stop")
        throw stopFailure
      },
    })
    await broker.adoptRuntimeRoot(roots[1]!.root, {
      memory: [],
      async stop() {
        events.push("second-stop")
        startedStop()
        await stop
        events.push("second-stopped")
      },
    })
    endpoints = host.createPipe()
    await until(() => pipes.size === 1)
    disposal = broker.dispose().then(
      () => undefined,
      (error) => error,
    )
    for (const { root, registry } of roots)
      expect(registry.isRevoked(workerProcessState(root).pid)).toBe(true)
    expect(events).toEqual([])
    releaseFence()
    await stopping
    expect(events).toEqual(["first-stop", "second-stop"])
    releaseStop()
    const failure = await disposal
    expect(events).toEqual(["first-stop", "second-stop", "second-stopped", "pipes"])
    expect(pipes.size).toBe(0)
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toEqual([stopFailure, pipeFailure])
  } finally {
    releaseFence()
    releaseStop()
    if (disposal) await disposal
    else await broker.dispose().catch(() => {})
    endpoints?.[0].close()
    endpoints?.[1].close()
    disposePipes()
  }
})

test("a rejected filesystem fence does not stop consumers or force relay disposal", async () => {
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities)
  const failure = new Error("filesystem still owns admitted work")
  let rejectFence!: (reason: unknown) => void
  const fence = new Promise<void>((_resolve, reject) => {
    rejectFence = reject
  })
  let stops = 0,
    relayDisposals = 0
  const reservations = testReservations()
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations,
    identities,
    table,
    registry: new ExecutableRegistry(),
    onError() {},
    filesystem: spawnableFilesystem({
      connect() {
        throw new Error("unused")
      },
      revoke() {},
      reap() {},
      quiesce: () => fence,
    }),
    launch() {
      throw new Error("unused")
    },
  })
  const root = createWorkerProcessTransport({
    pid: identities.pid(),
    job: identities.job(),
    identity: identities.buffer,
  })
  const registry = chargedRegistry(reservations)
  registry.registerProcess(root.pid)
  root.data = { filesystem: createFilesystemIdentity(), pipeRegistry: registry.handle() }
  const host = new WorkerPipeHost({
    transport: root,
    registry,
    notice: (handle) => ownerAttachmentPort(broker.processOwner(root.pid)).postPipe(handle),
  })
  const pipes = Reflect.get(broker, "pipes") as WorkerPipeBroker,
    disposePipes = pipes.dispose.bind(pipes)
  pipes.dispose = () => {
    relayDisposals++
    disposePipes()
  }
  let endpoints: ReturnType<WorkerPipeHost["createPipe"]> | undefined
  let disposal: Promise<unknown> | undefined
  try {
    await broker.adoptRuntimeRoot(root, {
      memory: [],
      stop() {
        stops++
      },
    })
    endpoints = host.createPipe()
    await until(() => pipes.size === 1)
    disposal = broker.dispose().then(
      () => undefined,
      (error) => error,
    )
    rejectFence(failure)
    expect(await disposal).toBe(failure)
    expect(stops).toBe(0)
    expect(relayDisposals).toBe(0)
  } finally {
    rejectFence(failure)
    if (disposal) await disposal
    else await broker.dispose().catch(() => {})
    // These local endpoints are the test's only physical consumers; close both before
    // manually cleaning the deliberately retained relay after the simulated fence failure.
    endpoints?.[0].close()
    endpoints?.[1].close()
    disposePipes()
  }
})

test("a kill after disposal stays harmless when the supervisor never started", async () => {
  const { broker } = lazyBroker()
  const pid = broker.reserveRoot({})
  await broker.dispose()
  await expect(broker.kill(pid, 15)).resolves.toBeUndefined()
})

for (const operation of ["process", "job"] as const)
  test(`a ${operation} kill tolerates disposal while awaiting activation`, async () => {
    const identities = new ProcessIdentityAllocator(),
      table = new ProcessTable(identities)
    const broker = new BrowserProcessBroker({
      processOwnerWorker: inProcessOwner().source,
      reservations: testReservations(),
      identities,
      table,
      registry: new ExecutableRegistry(),
      filesystem: unusedFilesystem(),
      launch() {
        throw new Error("unused")
      },
    })
    let killing: Promise<void> | undefined, disposal: Promise<void> | undefined
    try {
      const pid = await broker.adoptRoot({ memory: [] }),
        supervisor = await broker.ready()
      const root = supervisor.get(pid)!
      killing = operation === "process" ? broker.kill(pid, 9) : broker.killJob(root.job, 9)
      expect(readOutcome(root.outcome)?.status).toBe(137)
      disposal = broker.dispose()
      await killing
      await disposal
    } finally {
      await Promise.allSettled([killing, disposal])
      await broker.dispose()
    }
  })

for (const kind of ["direct", "runtime"] as const)
  test(`one hundred completed ${kind} roots release reservations and historical callbacks without activation`, async () => {
    const identities = new ProcessIdentityAllocator(),
      table = new ProcessTable(identities)
    let activations = 0,
      stops = 0,
      retired = 0
    const filesystem = createFilesystemIdentity()
    const reservations = testReservations()
    const broker = new BrowserProcessBroker({
      processOwnerWorker: inProcessOwner().source,
      reservations,
      identities,
      table,
      registry: new ExecutableRegistry(),
      activate: async () => {
        activations++
        return import("../proc/index.js")
      },
      filesystem: unusedFilesystem(),
      launch() {
        throw new Error("unused")
      },
    })
    try {
      for (let run = 0; run < 100; run++) {
        const controller = {
          retired() {
            retired++
          },
        }
        let pid: number
        if (kind === "direct") pid = broker.reserveRoot({}, controller)
        else {
          const root = createWorkerProcessTransport({
            pid: identities.pid(),
            job: identities.job(),
            identity: identities.buffer,
          })
          root.data = {
            filesystem,
            pipeRegistry: chargedRegistry(reservations, {
              processCapacity: 1,
              cellsPerProcess: 1,
              maxCells: 4,
            }).handle(),
          }
          pid = workerProcessState(root).pid
          await broker.adoptRuntimeRoot(root, { memory: [], ...controller })
        }
        const stop = broker.captureRootStop(pid, () => {
          stops++
        })
        await broker.rootExit(pid, 0)
        await stop()
        expect(broker.transportFor(pid)).toBeUndefined()
      }
      expect(activations).toBe(0)
      expect(retired).toBe(100)
      expectRootOwnersEmpty(broker)
      expect(Array.from(table.values())).toHaveLength(0)
      await broker.dispose()
      expect(stops).toBe(100)
      expect(retired).toBe(100)
    } finally {
      await broker.dispose()
    }
  })

test("root retirement waits for the filesystem fence", async () => {
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities)
  let release!: () => void
  const fence = new Promise<void>((resolve) => {
    release = resolve
  })
  let retired = 0
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry: new ExecutableRegistry(),
    filesystem: unusedFilesystem(),
    launch() {
      throw new Error("unused")
    },
  })
  let completion: Promise<void> | undefined
  try {
    const controller = {
      quiesce: () => fence,
      retired() {
        retired++
      },
    }
    const pid = broker.reserveRoot({}, controller)
    completion = broker.rootExit(pid, 0)
    expect(retired).toBe(0)
    expect(registeredControllers(broker).has(pid)).toBe(true)
    release()
    await completion
    expect(retired).toBe(1)
    expect(registeredControllers(broker).has(pid)).toBe(false)
  } finally {
    release()
    await completion
    await broker.dispose()
  }
})

test("a pending admission lease retains a completed root until released exactly once", async () => {
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities)
  let retired = 0
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry: new ExecutableRegistry(),
    filesystem: unusedFilesystem(),
    launch() {
      throw new Error("unused")
    },
  })
  let release: (() => void) | undefined
  try {
    const controller = {
      retired() {
        retired++
      },
    }
    const pid = broker.reserveRoot({}, controller)
    release = broker.retainRoot(pid)
    await broker.rootExit(pid, 0)
    expect(retired).toBe(0)
    expect(brokerRootDirectories(broker).reserved(pid)).toBeDefined()
    release()
    release()
    expect(retired).toBe(1)
    expect(brokerRootDirectories(broker).reserved(pid)).toBeUndefined()
  } finally {
    release?.()
    await broker.dispose()
  }
})

test("a long-running runtime root does not retain settled child filesystem fences", async () => {
  const { identities, table, registry } = interruptibleFixtureProcesses()
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry,
    filesystem: unusedFilesystem(),
    // A launched child's physical stop is scheduled only after its quiescence was published,
    // which drops its settled fence while the child is still registered.
    launch: (context) => ({
      terminate() {
        fencesAtStop.push(fences.has(context.pid))
      },
    }),
  })
  const fencesAtStop: boolean[] = []
  const fences = Reflect.get(broker, "fences") as Map<number, Promise<void>>
  let fence: Promise<void>
  const controller = { quiesce: () => fence }
  let release: (() => void) | undefined
  const { root, descriptors, notices, client } = adoptedRootClientFixture(identities, 8)
  try {
    await broker.adoptRuntimeRoot(root, { memory: [] })
    attachOwner(broker, client)
    const supervisor = await broker.ready()
    for (let iteration = 0; iteration < 64; iteration++) {
      // Joining the root's job lets each individual wait recycle the child's directory slot.
      const child = await spawnFromRoot(broker, client, { job: client.job })
      await supervisor.start(child)
      fence = new Promise<void>((resolve) => {
        release = resolve
      })
      broker.registerController(child, controller)
      const completion = supervisor.waitForExit(root.pid, child)
      supervisor.exit(child, 0)
      expect(fences.has(child)).toBe(true)
      expect(table.get(child)?.result).toBeNull()
      release!()
      await completion
      expect(fencesAtStop).toEqual([false])
      fencesAtStop.length = 0
      let reaped: ProcessExit | null = null
      await until(() => (reaped = client.wait(root.pid, child)) !== null)
      expect(reaped).toMatchObject({ kind: "exited", code: 0 })
      while (notices.length) await broker.runtimeMessage(notices.shift()!, root.pid)
      expect(fences.size).toBe(0)
    }
    expect(table.get(root.pid)?.result).toBeNull()
  } finally {
    release?.()
    descriptors.dispose()
    await broker.dispose()
  }
})

for (const operation of ["states", "revoke"] as const)
  test(`browser ${operation} enumeration skips a concurrently collected unrelated process`, async () => {
    const owner = inProcessOwner()
    const identities = new ProcessIdentityAllocator(),
      table = new ProcessTable(identities)
    const broker = new BrowserProcessBroker({
      reservations: testReservations(),
      identities,
      table,
      registry: new ExecutableRegistry(),
      filesystem: unusedFilesystem(),
      processOwnerWorker: owner.source,
      launch() {
        throw new Error("unused")
      },
    })
    const { root, descriptors, client } = adoptedRootClientFixture(identities, 2)
    let load: ReturnType<typeof spyOn> | undefined
    try {
      await broker.adoptRuntimeRoot(root, { memory: [] })
      const notice = await commitChild(broker, owner, client)
      const child = workerProcessState(notice.transport)
      claimOutcome(child.signals.outcome, { kind: "exited", code: 0 })
      confirmDirectoryProcess(notice.transport)
      const originalLoad = TaggedCells.prototype.load
      let collected = false
      load = spyOn(TaggedCells.prototype, "load").mockImplementation(function (
        this: TaggedCells,
        index = 0,
      ) {
        // Collect the next row while decoding the root. Bare-slot snapshots have already
        // included that child and subsequently throw; captured enumeration safely skips it.
        if (!collected && this.buffer === root.directory && this.id === client.pid && index === 2) {
          collected = true
          collectDirectoryJob(root.directory, child.jobSlot, child.job)
        }
        return originalLoad.call(this, index)
      })
      if (operation === "states") {
        const states = (Reflect.get(broker, "states") as () => { pid: number }[]).call(broker)
        expect(states.map((state) => state.pid)).toEqual([client.pid])
      } else expect(() => broker.revokeRuntimeProcess(-1)).not.toThrow()
      expect(collected).toBe(true)
    } finally {
      load?.mockRestore()
      descriptors.dispose()
      await broker.dispose()
    }
  })

test("suspension still fences and stops every consumer when a Worker collects a captured process", async () => {
  const owner = inProcessOwner()
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities)
  let stops = 0,
    retired = 0,
    fenced = 0
  const diagnostics: unknown[] = []
  const broker = new BrowserProcessBroker({
    reservations: testReservations(),
    identities,
    table,
    registry: new ExecutableRegistry(),
    onError: (error) => diagnostics.push(error),
    processOwnerWorker: owner.source,
    filesystem: spawnableFilesystem({
      connect() {
        throw new Error("unused")
      },
      revoke() {},
      reap() {},
      async quiesce() {
        fenced++
      },
    }),
    launch() {
      throw new Error("unused")
    },
  })
  const { root, descriptors, client } = adoptedRootClientFixture(identities, 2)
  let load: ReturnType<typeof spyOn> | undefined
  try {
    await broker.adoptRuntimeRoot(root, {
      memory: [],
      stop() {
        stops++
      },
      retired() {
        retired++
      },
    })
    const notice = await commitChild(broker, owner, client)
    const child = workerProcessState(notice.transport),
      rootState = workerProcessState(root)
    claimOutcome(child.signals.outcome, { kind: "exited", code: 0 })
    confirmDirectoryProcess(notice.transport)
    const originalLoad = TaggedCells.prototype.load
    let collected = false
    load = spyOn(TaggedCells.prototype, "load").mockImplementation(function (
      this: TaggedCells,
      index = 0,
    ) {
      // All shared states have been decoded by now. Collection during the preceding
      // root's signal publication invalidates a later member of that captured array.
      if (
        !collected &&
        this.buffer === root.directory &&
        this.id === root.pid &&
        this.byteOffset === rootState.signals.requestedSignal.byteOffset
      ) {
        collected = true
        collectDirectoryJob(root.directory, child.jobSlot, child.job)
      }
      return originalLoad.call(this, index)
    })
    const disposal = broker.dispose()
    await expect(disposal).resolves.toBeUndefined()
    expect(broker.dispose()).toBe(disposal)
    expect(collected).toBe(true)
    expect(fenced).toBeGreaterThan(0)
    expect(stops).toBe(1)
    expect(retired).toBe(1)
    expect(diagnostics).toEqual([])
    expectRootOwnersEmpty(broker)
  } finally {
    load?.mockRestore()
    descriptors.dispose()
    await broker.dispose().catch(() => {})
  }
})

test("suspension skips consumed shared outcomes still retained in completed host records", async () => {
  const { identities, table, registry } = interruptibleFixtureProcesses()
  let stopped = 0,
    retired = 0
  const diagnostics: unknown[] = []
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry,
    onError: (error) => diagnostics.push(error),
    filesystem: unusedFilesystem(),
    launch() {
      return { terminate() {} }
    },
  })
  const { root, descriptors, notices, client } = adoptedRootClientFixture(identities, 2)
  try {
    await broker.adoptRuntimeRoot(root, {
      memory: [],
      stop() {
        stopped++
      },
      retired() {
        retired++
      },
    })
    attachOwner(broker, client)
    const pid = await spawnFromRoot(broker, client)
    const supervisor = await broker.ready()
    const child = workerProcessState(broker.transportFor(pid)!)
    const completion = supervisor.waitForExit(client.pid, pid)
    supervisor.exit(pid, 23)
    await completion
    expect(client.waitJob(client.pid, child.job)?.code).toBe(23)
    // The shared consuming receipt is still queued, so the host retains this completed row.
    expect(notices.at(-1)?.operation).toBe("reap-job")
    expect(table.get(pid)?.result?.code).toBe(23)
    expect(() => readOutcome(child.signals.outcome)).toThrow("collected")
    await expect(broker.dispose()).resolves.toBeUndefined()
    expect(stopped).toBe(1)
    expect(retired).toBe(1)
    expect(diagnostics).toEqual([])
    expect(Array.from(table.values())).toHaveLength(0)
  } finally {
    descriptors.dispose()
    await broker.dispose().catch(() => {})
  }
})

for (const phase of ["publication", "outcome snapshot"] as const)
  test(`whole-job signalling continues after collection during ${phase}`, async () => {
    const owner = inProcessOwner()
    const identities = new ProcessIdentityAllocator(),
      table = new ProcessTable(identities)
    const broker = new BrowserProcessBroker({
      reservations: testReservations(),
      identities,
      table,
      registry: new ExecutableRegistry(),
      filesystem: unusedFilesystem(),
      processOwnerWorker: owner.source,
      launch() {
        throw new Error("unused")
      },
    })
    const { root, descriptors, client } = adoptedRootClientFixture(identities, 3)
    let guard: ReturnType<typeof spyOn> | undefined
    try {
      await broker.adoptRuntimeRoot(root, { memory: [] })
      const request = {
        executable: "fixture",
        argv: [],
        env: {},
        cwd: "/",
        job: client.job,
        fds: [],
      }
      const dead = await commitChild(broker, owner, client, request)
      const live = await commitChild(broker, owner, client, request)
      const child = workerProcessState(dead.transport),
        sibling = workerProcessState(live.transport),
        rootState = workerProcessState(root)
      claimOutcome(child.signals.outcome, { kind: "exited", code: 0 })
      confirmDirectoryProcess(dead.transport)
      let collected = false
      if (phase === "publication") {
        const originalLoad = TaggedCells.prototype.load
        guard = spyOn(TaggedCells.prototype, "load").mockImplementation(function (
          this: TaggedCells,
          index = 0,
        ) {
          if (
            !collected &&
            this.buffer === root.directory &&
            this.id === root.pid &&
            this.byteOffset === rootState.signals.requestedSignal.byteOffset
          ) {
            collected = true
            collectDirectoryProcess(dead.transport)
          }
          return originalLoad.call(this, index)
        })
      } else {
        const originalCheck = OutcomeCell.prototype.check
        guard = spyOn(OutcomeCell.prototype, "check").mockImplementation(function (
          this: OutcomeCell,
        ) {
          if (
            !collected &&
            this.buffer === root.directory &&
            this.pid === child.pid &&
            controlLoad(rootState.signals.requestedSignal) === 9 &&
            controlLoad(sibling.signals.requestedSignal) === 9
          ) {
            collected = true
            collectDirectoryProcess(dead.transport)
          }
          originalCheck.call(this)
        })
      }
      await expect(broker.killJob(client.job, 9)).resolves.toBeUndefined()
      expect(collected).toBe(true)
      expect(readOutcome(sibling.signals.outcome)).toMatchObject({ kind: "signaled", code: 9 })
      expect(controlLoad(sibling.signals.requestedSignal)).toBe(9)
    } finally {
      guard?.mockRestore()
      descriptors.dispose()
      await broker.dispose()
    }
  })

test("a completed runtime root retains queued background descendants until their job is reaped", async () => {
  const { identities, table, registry } = interruptibleFixtureProcesses()
  const processOwner = inProcessOwner()
  let retired = 0,
    launches = 0
  const broker = new BrowserProcessBroker({
    reservations: testReservations(),
    identities,
    table,
    registry,
    processOwnerWorker: processOwner.source,
    filesystem: unusedFilesystem(),
    launch() {
      launches++
      return { terminate() {} }
    },
  })
  const { root, descriptors, client } = pipeClientFixture(identities)
  try {
    const controller = {
      retired() {
        retired++
      },
    }
    await broker.adoptRuntimeRoot(root, { memory: [], ...controller })
    const owner = Reflect.get(broker, "transport") as WorkerProcessBroker
    expect(() => owner.releaseRoot(client.pid)).toThrow(/unconfirmed or unreaped/)
    const { pid: childPid } = await commitChild(broker, processOwner, client, {
      argv: ["fixture"],
    })
    await broker.rootExit(client.pid, 0)
    expect(() => owner.releaseRoot(client.pid)).toThrow(/unconfirmed or unreaped/)
    expect(retired).toBe(0)
    expect(broker.transportFor(client.pid)).toBe(root)
    await admitChild(broker, processOwner, childPid)
    const supervisor = await broker.ready()
    expect(launches).toBe(1)
    const childJob = supervisor.get(childPid)!.job
    expect(supervisor.canWaitJob(client.pid, childJob)).toBe(true)
    expect(retired).toBe(0)
    supervisor.exit(childPid, 0)
    await supervisor.waitForExit(client.pid, childPid)
    expect(retired).toBe(0)
    expect(() => owner.releaseRoot(client.pid)).toThrow(/unconfirmed or unreaped/)
    expect(supervisor.waitJob(client.pid, childJob)?.status).toBe(0)
    expect(retired).toBe(1)
    expect(broker.transportFor(client.pid)).toBeUndefined()
    expect(broker.transportFor(childPid)).toBeUndefined()
    expect(Array.from(table.values())).toHaveLength(0)
  } finally {
    descriptors.dispose()
    await broker.dispose()
  }
})

test("reentrant disposal shares one promise and stops each consumer once", async () => {
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities)
  let stops = 0,
    nested: Promise<void> | undefined
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry: new ExecutableRegistry(),
    filesystem: unusedFilesystem(),
    launch() {
      throw new Error("unused")
    },
  })
  broker.reserveRoot(
    {},
    {
      revoke() {
        nested = broker.dispose()
      },
      stop() {
        stops++
      },
    },
  )
  const outer = broker.dispose()
  try {
    expect(nested).toBe(outer)
    await outer
    expect(stops).toBe(1)
  } finally {
    await Promise.allSettled([outer, nested])
  }
})

for (const terminal of ["cleanup-error", "exit", "error"] as const)
  test(`generic child ${terminal} reports cleanup diagnostics without inventing an acknowledgement`, async () => {
    const workers: FakeWorker[] = [],
      channels: MessagePort[] = [],
      diagnostics: unknown[] = []
    class FakeWorker {
      onmessage: ((event: MessageEvent) => void) | null = null
      onerror: ((event: ErrorEvent) => void) | null = null
      terminations = 0
      constructor() {
        workers.push(this)
      }
      postMessage(request: import("../browser/worker.js").RuntimeWorkerRequest) {
        claimBootstrap(request.runtimeProcess)
      }
      terminate() {
        this.terminations++
      }
      emit(data: unknown) {
        this.onmessage?.({ data } as MessageEvent)
      }
    }
    const restoreWorker = swapGlobalWorker(FakeWorker)
    const { identities, table, registry } = interruptibleFixtureProcesses()
    let releaseFence!: () => void,
      reaped = 0
    const fence = new Promise<void>((resolve) => {
      releaseFence = resolve
    })
    const broker = new BrowserProcessBroker({
      processOwnerWorker: inProcessOwner().source,
      reservations: testReservations(),
      identities,
      table,
      registry,
      onError: (error) => diagnostics.push(error),
      filesystem: spawnableFilesystem({
        connect(identity) {
          const { client, server } = connectFilesystemIdentity(identity)
          channels.push(client.port, server.port)
          return client
        },
        revoke() {},
        reap() {
          reaped++
        },
        quiesce: () => fence,
      }),
      launch: (context) =>
        broker.launchWorker(context, {
          worker: "http://localhost/fixture-worker.js",
          request: { module: context.module, args: context.request.argv, env: context.request.env },
        }),
    })
    const { root, descriptors, client } = pipeClientFixture(identities)
    try {
      await broker.adoptRuntimeRoot(root, { memory: [] })
      attachOwner(broker, client)
      const pid = await spawnFromRoot(broker, client, { argv: ["fixture"] })
      const supervisor = await broker.ready()
      const transport = broker.transportFor(pid)!
      claimOutcome(workerProcessState(transport).signals.outcome, { kind: "exited", code: 7 })
      workers[0]!.emit({
        type: terminal,
        code: 7,
        message: "guest cleanup failed",
        cleanupErrors: ["descriptor release failed"],
      })
      expect(diagnostics).toHaveLength(1)
      expect(String(diagnostics[0])).toContain("descriptor release failed")
      expect(reaped).toBe(terminal === "cleanup-error" ? 0 : 1)
      if (terminal === "cleanup-error") {
        expect(supervisor.get(pid)?.result).toBeNull()
        expect(controlLoad(workerProcessState(transport).confirmed, 0)).toBe(0)
        expect(workers[0]!.terminations).toBe(0)
      }
      releaseFence()
      expect((await supervisor.waitForExit(client.pid, pid)).status).toBe(7)
      expect(workers[0]!.terminations).toBe(1)
    } finally {
      releaseFence()
      try {
        descriptors.dispose()
        await broker.dispose()
      } finally {
        for (const port of channels) port.close()
        restoreWorker()
      }
    }
  })

for (const diagnostic of ["host", "controller"] as const)
  test(`an admitted child's startup failure reaches the ${diagnostic} before its inherited stderr closes`, async () => {
    const identities = new ProcessIdentityAllocator(),
      table = new ProcessTable(identities),
      registry = new ExecutableRegistry()
    const failure = new Error("fixture compiler refused this source")
    const compiler = gatedModule(() => {
      throw failure
    })
    registry.register("fixture", { adapter: "fixture", module: compiler.module })
    const events: string[] = [],
      output: string[] = [],
      reports: unknown[] = [],
      source = new DescriptorTable()
    const broker = new BrowserProcessBroker({
      processOwnerWorker: inProcessOwner().source,
      reservations: testReservations(),
      identities,
      table,
      registry,
      filesystem: unusedFilesystem(),
      onError(error) {
        events.push("report")
        reports.push(error)
      },
      launch() {
        throw new Error("must not launch failed source")
      },
    })
    try {
      const { supervisor, pid } = await ownerFixtureChild(broker, identities, "fixture", [
        "fixture",
      ])
      const fd = source.open(
        {
          kind: "terminal",
          read: () => 0,
          write() {
            throw new Error("startup diagnostics must not use blocking writes")
          },
          tryWrite(chunks) {
            events.push("diagnostic")
            output.push(new TextDecoder().decode(chunks[0]!))
            return chunks.reduce((sum, chunk) => sum + chunk.length, 0)
          },
          readiness: () => ({ readable: false, writable: true, hangup: false }),
          close() {
            events.push("closed")
          },
        },
        0n,
        0n,
      )
      supervisor.get(pid)!.image.descriptors.inherit(2, source.get(fd)!)
      source.close(fd)
      if (diagnostic === "controller") {
        const controller = {
          startFailed(error: unknown) {
            events.push("controller-diagnostic")
            output.push(String(error))
          },
        }
        broker.registerController(pid, controller)
      }
      const record = supervisor.get(pid)!
      compiler.open()
      await supervisor.start(pid)
      await until(() => record.result !== null)
      expect(record.result).toMatchObject({
        kind: "start-failed",
        code: 5,
        error: "EIO",
        status: null,
      })
      // The parent consumes START_FAILED; the full diagnostic stays on the host, never on fd 2.
      expect(reports).toEqual([failure])
      if (diagnostic === "controller") expect(output).toEqual([String(failure)])
      else expect(output).toEqual([])
      expect(events).toEqual(
        diagnostic === "controller"
          ? ["report", "controller-diagnostic", "closed"]
          : ["report", "closed"],
      )
    } finally {
      source.dispose()
      await broker.dispose()
    }
  })

test("broker disposal does not await a controller startup diagnostic that never settles", async () => {
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities),
    registry = new ExecutableRegistry()
  const compiler = gatedModule(() => {
    throw new Error("fixture compiler failed")
  })
  registry.register("fixture", { adapter: "fixture", module: compiler.module })
  let active!: () => boolean,
    closed = 0,
    stopped = 0
  const errors: unknown[] = []
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry,
    onError: (error) => errors.push(error),
    filesystem: unusedFilesystem(),
    launch() {
      throw new Error("must not launch failed source")
    },
  })
  try {
    const { supervisor, pid } = await ownerFixtureChild(broker, identities, "fixture")
    supervisor.get(pid)!.image.descriptors.open(
      {
        kind: "terminal",
        read: () => 0,
        write: () => 0,
        readiness: () => ({ readable: false, writable: true, hangup: false }),
        close() {
          closed++
        },
      },
      0n,
      0n,
    )
    broker.registerController(pid, {
      startFailed(_error, current) {
        active = current
        return new Promise<void>(() => {})
      },
      stop() {
        stopped++
      },
    })
    compiler.open()
    await supervisor.start(pid)
    expect(active()).toBe(true)
    await broker.dispose()
    expect(active()).toBe(false)
    expect(closed).toBe(1)
    expect(stopped).toBe(1)
    expect(Array.from(table.values())).toHaveLength(0)
    expect(errors).toMatchObject([
      { message: "fixture compiler failed" },
      { errno: ProcessErrno.CANCELED },
    ])
  } finally {
    await broker.dispose()
  }
})

for (const failure of ["first-import", "error-event", "running-error"] as const)
  test(`generic child ${failure} preserves startup versus execution failure`, async () => {
    const { failFirstWorkerImport } = await import("./first-worker-import.js")
    const workers: FakeWorker[] = [],
      ports: MessagePort[] = []
    class FakeWorker {
      request?: import("../browser/worker.js").RuntimeWorkerRequest
      onmessage: ((event: MessageEvent) => void) | null = null
      onerror: ((event: ErrorEvent) => void) | null = null
      constructor() {
        workers.push(this)
      }
      postMessage(request: import("../browser/worker.js").RuntimeWorkerRequest) {
        this.request = request
        claimBootstrap(request.runtimeProcess)
      }
      terminate() {}
      emit(data: unknown) {
        this.onmessage?.({ data } as MessageEvent)
      }
    }
    const restoreWorker = swapGlobalWorker(FakeWorker)
    const identities = new ProcessIdentityAllocator(),
      table = new ProcessTable(identities),
      registry = new ExecutableRegistry()
    registry.register("fixture", {
      adapter: "fixture",
      module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
    })
    const broker = new BrowserProcessBroker({
      processOwnerWorker: inProcessOwner().source,
      reservations: testReservations(),
      identities,
      table,
      registry,
      filesystem: spawnableFilesystem({
        connect(identity) {
          const pair = connectFilesystemIdentity(identity)
          ports.push(pair.client.port, pair.server.port)
          return pair.client
        },
        revoke() {},
        reap() {},
        async quiesce() {},
      }),
      launch: (context) =>
        broker.launchWorker(context, {
          worker: "http://localhost/worker.js",
          request: { module: context.module, args: [], env: {} },
        }),
    })
    const { root, descriptors, client } = pipeClientFixture(identities)
    try {
      await broker.adoptRuntimeRoot(root, { memory: [] })
      attachOwner(broker, client)
      const pid = await spawnFromRoot(broker, client)
      const supervisor = await broker.ready()
      const worker = workers[0]!
      if (failure === "first-import")
        await failFirstWorkerImport(worker.request!, (data) => worker.emit(data))
      else {
        if (failure === "running-error") {
          // An instantiate message is not the entry boundary; the executing host commits it.
          expect(
            markStarted(workerProcessState(worker.request!.runtimeProcess!).signals.outcome),
          ).toBe(true)
          worker.emit({ type: "phase", name: "instantiate", duration: 0 })
        }
        worker.onerror!({ preventDefault() {}, message: "worker rejected" } as ErrorEvent)
      }
      const result = await supervisor.waitForExit(client.pid, pid)
      expect(result).toEqual(
        failure === "running-error"
          ? { kind: "exited", code: 126, status: 126 }
          : { kind: "start-failed", code: 5, error: "EIO", status: null },
      )
      expect(client.wait(client.pid, pid)).toEqual(result)
    } finally {
      descriptors.dispose()
      try {
        await broker.dispose()
      } finally {
        for (const port of ports) port.close()
        restoreWorker()
      }
    }
  })
const regressionCleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  const errors: unknown[] = []
  while (regressionCleanups.length) {
    try {
      await regressionCleanups.pop()!()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length) throw new AggregateError(errors, "regression cleanup failed")
})
async function bounded<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("accepted-writer regression gate timed out")),
          1000,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

for (const activation of ["lazy", "eager"] as const)
  for (const exitAt of ["before-admission", "before-launch"] as const) {
    test(`accepted inherited writers survive parent exit ${exitAt} with ${activation} root activation`, async () => {
      const identities = new ProcessIdentityAllocator(),
        table = new ProcessTable(identities),
        registry = new ExecutableRegistry()
      const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
      let releaseModule!: () => void, resolvingModule!: () => void
      const moduleGate = new Promise<void>((resolve) => {
        releaseModule = resolve
      })
      const moduleRequested = new Promise<void>((resolve) => {
        resolvingModule = resolve
      })
      registry.register("leader", { adapter: "fixture", module, interruptible: true })
      registry.register("descendant", {
        adapter: "fixture",
        async module() {
          resolvingModule()
          await moduleGate
          return module
        },
        interruptible: true,
      })
      const contexts = new Map<number, import("../proc/types.js").ProcessContext>()
      const diagnostics: unknown[] = [],
        ports: MessagePort[] = []
      const workers = new Map<number, FakeWorker>(),
        requests = new Map<number, import("../browser/worker.js").RuntimeWorkerRequest>()
      const processOwner = inProcessOwner()
      class FakeWorker {
        onmessage: ((event: MessageEvent) => void) | null = null
        onerror: ((event: ErrorEvent) => void) | null = null
        terminations = 0
        postMessage(request: import("../browser/worker.js").RuntimeWorkerRequest) {
          const pid = workerProcessState(request.runtimeProcess!).pid
          workers.set(pid, this)
          requests.set(pid, request)
          claimBootstrap(request.runtimeProcess)
        }
        terminate() {
          this.terminations++
        }
        emit(data: unknown) {
          this.onmessage?.({ data } as MessageEvent)
        }
      }
      const tables: DescriptorTable[] = []
      let reader: PipeEndpoint | undefined,
        cleaned = false
      let restoreWorker = () => {}
      const cleanup = async () => {
        if (cleaned) return
        cleaned = true
        releaseModule()
        // Restore global state before any asynchronous fence, including after a test timeout.
        restoreWorker()
        try {
          for (const descriptors of tables) descriptors.dispose()
          reader?.close()
          if (broker) await bounded(broker.dispose())
        } finally {
          for (const port of ports) port.close()
        }
      }
      regressionCleanups.push(cleanup)
      restoreWorker = swapGlobalWorker(FakeWorker)
      const broker = new BrowserProcessBroker({
        processOwnerWorker: processOwner.source,
        reservations: testReservations(),
        identities,
        table,
        registry,
        filesystem: spawnableFilesystem({
          connect(identity) {
            const { client, server } = connectFilesystemIdentity(identity)
            ports.push(client.port, server.port)
            return client
          },
          revoke: revokeFilesystem,
          reap: revokeFilesystem,
          async quiesce() {},
        }),
        launch(context) {
          contexts.set(context.pid, context)
          return broker!.launchWorker(context, {
            worker: "https://example.test/fixture-worker.js",
            request: {
              module: context.module,
              args: context.request.argv,
              env: context.request.env,
            },
          })
        },
        onError(error) {
          diagnostics.push(error)
        },
      })
      const root = createWorkerProcessTransport({
        pid: identities.pid(),
        job: identities.job(),
        identity: identities.buffer,
      })
      root.data = { filesystem: createFilesystemIdentity() }
      const messages: WorkerProcessMessage[] = []
      const makeClient = (
        transport: typeof root,
        processOwner?: import("../browser/worker.js").RuntimeWorkerRequest["processOwner"],
      ) => {
        const descriptors = new DescriptorTable()
        tables.push(descriptors)
        const host = new WorkerPipeHost({
          transport,
          registry: (
            transport.data as {
              pipeRegistry: ConstructorParameters<typeof WorkerPipeHost>[0]["registry"]
            }
          ).pipeRegistry,
          notice: (handle) =>
            ownerAttachmentPort(processOwner ?? broker.processOwner(transport.pid)).postPipe(
              handle,
            ),
          pipe: { capacity: 8, maxWriters: 8, maxReaders: 8 },
        })
        const client = new WorkerProcessClient({
          transport,
          descriptors,
          codec: host.codec(),
          postMessage(message) {
            messages.push(structuredClone(message))
          },
          ...mainImageOwner(processOwner),
        })
        client.installBindings()
        return { client, descriptors, host }
      }
      const spawn = (executable: string, job: number, parent: number) => ({
        executable,
        argv: [executable],
        env: {},
        cwd: "/",
        job,
        fds: [{ child: 1, parent }],
      })
      try {
        await bounded(broker.adoptRuntimeRoot(root, { memory: [] }))
        if (activation === "eager") await bounded(broker.ready())
        const owner = makeClient(root),
          pair = owner.host.createPipe()
        reader = pair[0]
        const writerFd = owner.descriptors.open(pair[1], 127n, 63n)
        attachOwner(broker, owner.client)
        const parentPid = await bounded(
          spawnFromRoot(broker, owner.client, spawn("leader", -1, writerFd)),
        )
        owner.descriptors.close(writerFd)
        while (messages.length)
          await bounded(broker.runtimeMessage(messages.shift()!, owner.client.pid))
        const supervisor = await bounded(broker.ready())
        // The leader's image reaches the owner on the channel its bootstrap carried.
        const parent = makeClient(
          broker.transportFor(parentPid)!,
          requests.get(parentPid)!.processOwner,
        )
        processOwner.hold()
        const childPid = await bounded(
          publishHostSpawn(parent.client, parentPid, spawn("descendant", parent.client.job, 1)),
        )
        const payload = processOwner.workers.at(-1)!.payloads.get(childPid)!
        const { reservation } = payload.transport.resources[0] as {
          reservation: PipeReservation
        }
        const readerHandle = reader.handle()
        const shared = new SharedPipe(pipeSharedHandle(readerHandle))
        const held = () =>
          shared.holds(reservation.pid, reservation.mode, reservation.slot, reservation.incarnation)
        const control = new Int32Array(readerHandle.buffer, 0, 6),
          generation = controlLoad(control, 5)
        const parentWorker = workers.get(parentPid)!
        if (exitAt === "before-launch") {
          await processOwner.deliver()
          await bounded(moduleRequested)
        }
        // The guest can complete before the page dispatches its already-posted spawn event.
        // Acknowledgement then closes the parent's proxy before queued admission executes.
        parent.descriptors.dispose()
        parent.client.exit({ kind: "exited", code: 0 })
        revokeFilesystem(
          (
            broker.transportFor(parentPid)!.data as {
              filesystem: VfsIdentity
            }
          ).filesystem,
        )
        if (exitAt === "before-admission") {
          const delivered = processOwner.deliver()
          expect(supervisor.get(childPid)).toBeUndefined()
          await delivered
        }
        parentWorker.emit({ type: "exit", code: 0 })
        expect((await bounded(supervisor.waitForExit(owner.client.pid, parentPid))).status).toBe(0)
        expect(parentWorker.terminations).toBe(1)
        expect(reader.tryRead([new Uint8Array(1)])).toBe(-PipeErrno.AGAIN)
        expect(reader.readiness().hangup).toBe(false)
        expect(controlLoad(control, 5)).toBe(generation)
        expect(held()).toBe(true)
        expect(contexts.has(childPid)).toBe(false)
        await bounded(moduleRequested)
        releaseModule()
        await bounded(supervisor.start(childPid))
        expect(contexts.has(childPid)).toBe(true)
        const child = makeClient(broker.transportFor(childPid)!)
        const writer = child.descriptors.get(1)!.resource as PipeEndpoint
        expect(writer.tryWrite([new Uint8Array([68])])).toBe(1)
        const childExited = supervisor.waitForExit(parentPid, childPid)
        child.descriptors.dispose()
        child.client.exit({ kind: "exited", code: 0 })
        workers.get(childPid)!.emit({ type: "exit", code: 0 })
        await bounded(childExited)
        const bytes = new Uint8Array(1)
        expect(reader.tryRead([bytes])).toBe(1)
        expect(bytes[0]).toBe(68)
        expect(reader.tryRead([bytes])).toBe(0)
        expect(held()).toBe(false)
        expect(controlLoad(control, 5)).toBe(generation)
        expect(diagnostics).toEqual([])
      } finally {
        await cleanup()
      }
    })
  }

for (const completion of [
  "exit",
  "error",
  "cleanup-error",
  "worker-error",
  "host-failure",
  "post-failure",
  "constructor-failure",
  "connect-failure",
  "kill",
  "dispose",
] as const) {
  test(`generic child ${completion} waits for adapter quiescence before confirmation and physical termination`, async () => {
    const workers: FakeWorker[] = [],
      channels: MessagePort[] = []
    const events: string[] = []
    const controllerFilesystem = createFilesystemIdentity()
    let releaseControllerFilesystem!: () => void
    const controllerFilesystemFence = new Promise<void>((resolve) => {
      releaseControllerFilesystem = resolve
    })
    let releaseAdapter!: () => void, releaseFilesystem!: () => void
    const adapterFence = new Promise<void>((resolve) => {
      releaseAdapter = resolve
    })
    const filesystemFence = new Promise<void>((resolve) => {
      releaseFilesystem = resolve
    })
    class FakeWorker {
      onmessage: ((event: MessageEvent) => void) | null = null
      onerror: ((event: ErrorEvent) => void) | null = null
      constructor() {
        if (completion === "constructor-failure") throw new Error("worker constructor failed")
        workers.push(this)
      }
      postMessage(request: import("../browser/worker.js").RuntimeWorkerRequest) {
        if (completion === "post-failure") throw new Error("post failed")
        claimBootstrap(request.runtimeProcess)
      }
      terminate() {
        events.push("terminate")
      }
      emit(data: unknown) {
        this.onmessage?.({ data } as MessageEvent)
      }
    }
    const restoreWorker = swapGlobalWorker(FakeWorker)
    const disarm = onAbandonedTest(() => {
      releaseAdapter()
      releaseFilesystem()
      releaseControllerFilesystem()
      for (const port of channels) port.close()
    })
    const { identities, table, registry } = interruptibleFixtureProcesses()
    const broker = new BrowserProcessBroker({
      processOwnerWorker: inProcessOwner().source,
      reservations: testReservations(),
      identities,
      table,
      registry,
      onError() {},
      filesystem: spawnableFilesystem({
        connect(identity) {
          if (completion === "connect-failure") throw new Error("connection failed")
          const { client, server } = connectFilesystemIdentity(identity)
          channels.push(client.port, server.port)
          return client
        },
        revoke() {},
        reap() {
          events.push("reap")
        },
        quiesce: (identity) =>
          identity === controllerFilesystem ? controllerFilesystemFence : filesystemFence,
      }),
      launch(context) {
        broker.registerController(context.pid, {
          filesystem: controllerFilesystem,
          revoke() {
            events.push("revoke")
          },
          quiesce() {
            expect(events).toContain("revoke")
            events.push("quiesce")
            return adapterFence
          },
          retired() {
            events.push("retired")
          },
        })
        return broker.launchWorker(context, {
          worker: "http://localhost/fixture-worker.js",
          cleanup() {
            events.push("cleanup")
          },
          onMessage(message, context) {
            if ((message as { type?: unknown }).type === "phase") return
            context.fail(new TypeError("host dispatch failed"))
          },
          request: { module: context.module, args: context.request.argv, env: context.request.env },
        })
      },
    })
    const { root, messages, descriptors, client } = pipeClientFixture(identities)
    let disposing: Promise<void> | undefined
    try {
      await broker.adoptRuntimeRoot(root, { memory: [] })
      const { pid, supervisor } = await startFixtureChild({ broker, parent: client, messages })
      const transport = broker.transportFor(pid)!
      const record = supervisor.get(pid)!
      function contextFailure() {
        markStarted(record.outcome)
        workers[0]!.emit({ type: "net" })
      }
      if (completion === "host-failure") contextFailure()
      else if (completion === "worker-error")
        workers[0]!.onerror?.({ preventDefault() {}, message: "worker failed" } as ErrorEvent)
      else if (completion === "kill") await broker.kill(pid, 9)
      else if (completion === "dispose") disposing = broker.dispose()
      else if (
        completion !== "post-failure" &&
        completion !== "constructor-failure" &&
        completion !== "connect-failure"
      )
        workers[0]!.emit({ type: completion, code: 7, message: "guest failed", cleanupErrors: [] })
      expect(events).toContain("revoke")
      expect(events).toContain("quiesce")
      if (completion === "host-failure") expect(events).not.toContain("reap")
      releaseFilesystem()
      // Draining just the filesystem (or receiving an exit acknowledgement) does not
      // certify the adapter's critical section. Terminate-first would hang this fence.
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      expect(events).not.toContain("terminate")
      for (const worker of workers) {
        expect(worker.onmessage).not.toBeNull()
        expect(worker.onerror).not.toBeNull()
      }
      expect(record.result).toBeNull()
      expect(controlLoad(workerProcessState(transport).confirmed, 0)).toBe(0)
      releaseAdapter()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      // Controller identity B is independent of transport identity A and adapter quiescence.
      expect(record.result).toBeNull()
      expect(events).not.toContain("terminate")
      expect(events).not.toContain("cleanup")
      releaseControllerFilesystem()
      // A started guest that never reports its exit (host failure) is terminated after the
      // broker's bounded unwind wait (docs/host-abi.md, "Stop polling"); 5 s is a hang cap.
      const cap = performance.now() + 5_000
      do await new Promise<void>((resolve) => setTimeout(resolve, 1))
      while (
        (!events.includes("cleanup") || (completion !== "dispose" && record.result === null)) &&
        performance.now() < cap
      )
      expect(events.filter((event) => event === "terminate")).toHaveLength(
        completion === "constructor-failure" || completion === "connect-failure" ? 0 : 1,
      )
      expect(events.filter((event) => event === "cleanup")).toHaveLength(1)
      for (const worker of workers) {
        expect(worker.onmessage).toBeNull()
        expect(worker.onerror).toBeNull()
      }
      if (completion !== "dispose") {
        expect(record.result).not.toBeNull()
        expect(controlLoad(workerProcessState(transport).confirmed, 0)).toBe(1)
        expect(events).toContain("retired")
        expect(registeredControllers(broker).has(pid)).toBe(false)
      }
    } finally {
      releaseAdapter()
      releaseFilesystem()
      releaseControllerFilesystem()
      try {
        descriptors.dispose()
        await (disposing ?? broker.dispose())
      } finally {
        for (const port of channels) port.close()
        restoreWorker()
        disarm()
      }
    }
  })
}

// The child's retirement takes its failed fence and reports it; suspension, which begins the
// same fence, leaves that report to retirement.
test("disposal observes every fence when a child controller's quiesce throws synchronously, and reports its failure once", async () => {
  const failure = new Error("synchronous adapter fence failure")
  const reported: unknown[] = []
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  const channels: MessagePort[] = []
  class FakeWorker {
    onmessage: ((event: MessageEvent) => void) | null = null
    onerror: ((event: ErrorEvent) => void) | null = null
    postMessage(request: import("../browser/worker.js").RuntimeWorkerRequest) {
      claimBootstrap(request.runtimeProcess)
    }
    terminate() {}
  }
  const restoreWorker = swapGlobalWorker(FakeWorker)
  const disarm = onAbandonedTest(() => {
    for (const port of channels) port.close()
  })
  const { identities, table, registry } = interruptibleFixtureProcesses()
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry,
    onError: (error) => reported.push(error),
    filesystem: spawnableFilesystem({
      connect(identity) {
        const { client, server } = connectFilesystemIdentity(identity)
        channels.push(client.port, server.port)
        return client
      },
      revoke() {},
      reap() {},
      quiesce: async () => {},
    }),
    launch(context) {
      broker.registerController(context.pid, {
        quiesce() {
          throw failure
        },
      })
      return broker.launchWorker(context, {
        worker: "http://localhost/fixture-worker.js",
        cleanup() {},
        onMessage() {},
        request: { module: context.module, args: context.request.argv, env: context.request.env },
      })
    },
  })
  const { root, messages, descriptors, client } = pipeClientFixture(identities)
  try {
    await broker.adoptRuntimeRoot(root, { memory: [] })
    await startFixtureChild({ broker, parent: client, messages })
    descriptors.dispose()
    await expect(bounded(broker.dispose())).rejects.toBe(failure)
    // Unhandled rejections are reported after the microtask queue drains.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(unhandled).toEqual([])
    const failures = reported.flatMap((error) =>
      error instanceof AggregateError ? error.errors : [error],
    )
    expect(failures.filter((error) => error === failure)).toHaveLength(1)
  } finally {
    process.off("unhandledRejection", onUnhandled)
    for (const port of channels) port.close()
    restoreWorker()
    disarm()
  }
})

function fenceBroker(activate?: () => Promise<typeof import("../proc/index.js")>) {
  const identities = new ProcessIdentityAllocator()
  const reported: unknown[] = []
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table: new ProcessTable(identities),
    registry: new ExecutableRegistry(),
    onError: (error) => reported.push(error),
    ...(activate ? { activate } : {}),
    filesystem: unusedFilesystem(),
    launch() {
      throw new Error("unused")
    },
  })
  return { broker, reported }
}

test("suspension reports a failed fence that no retirement takes", async () => {
  const { broker, reported } = fenceBroker()
  const failure = new Error("unsupervised fence failed")
  broker.reserveRoot({}, { quiesce: () => Promise.reject(failure) })
  await expect(bounded(broker.dispose())).rejects.toBe(failure)
  // A late supervisor must not attach this root and retire the failed fence again.
  const supervisor = await broker.ready()
  expect(Array.from(supervisor.table.values())).toHaveLength(0)
  expect(reported).toEqual([failure])
})

test("a late kill cannot delay the report of a suspended root's failure", async () => {
  const proc = await import("../proc/index.js")
  const activation = Promise.withResolvers<typeof proc>()
  const { broker, reported } = fenceBroker(() => activation.promise)
  const fence = Promise.withResolvers<void>()
  const failure = new Error("suspended root fence failed")
  const pid = broker.reserveRoot({}, { quiesce: () => fence.promise })
  const disposed = broker.dispose()
  const killing = broker.kill(pid, 15)
  fence.reject(failure)
  try {
    await expect(bounded(disposed)).rejects.toBe(failure)
    expect(reported).toEqual([failure])
  } finally {
    activation.resolve(proc)
    await killing
  }
  expect(reported).toEqual([failure])
})

test("a supervisor activated after suspension reports the root's failed fence once", async () => {
  const proc = await import("../proc/index.js")
  const activation = Promise.withResolvers<typeof proc>()
  const { broker, reported } = fenceBroker(() => activation.promise)
  const failure = new Error("root fence failed during activation")
  const admission = broker.adoptRoot({ memory: [] }, { quiesce: () => Promise.reject(failure) })
  const disposed = broker.dispose()
  // Observe the same rejected fence while the supervisor still cannot claim it.
  try {
    await expect(bounded(broker.quiesce())).rejects.toBe(failure)
  } finally {
    activation.resolve(proc)
    await Promise.allSettled([admission, disposed])
  }
  await expect(admission).rejects.toThrow(/disposed/)
  await expect(disposed).rejects.toBe(failure)
  expect(reported).toEqual([failure])
})

test("suspension reports the failed root fence when supervisor activation rejects", async () => {
  const activation = Promise.withResolvers<typeof import("../proc/index.js")>()
  const { broker, reported } = fenceBroker(() => activation.promise)
  const failure = new Error("root fence failed")
  const unavailable = new Error("supervisor unavailable")
  const admission = broker.adoptRoot({ memory: [] }, { quiesce: () => Promise.reject(failure) })
  const disposed = broker.dispose()
  activation.reject(unavailable)
  await Promise.allSettled([admission, disposed])
  await expect(admission).rejects.toBe(unavailable)
  await expect(disposed).rejects.toBe(failure)
  expect(reported.filter((error) => error === failure)).toHaveLength(1)
  expect(reported).toContain(unavailable)
})

// Suspension revokes a generic guest's filesystem itself; this guest has no notification bridge.
for (const [ending, started] of [
  ["killed", false],
  ["killed", true],
  ["suspended", false],
] as const)
  test(`a ${ending} guest Worker that ${started ? "reported" : "never reported"} its start ${started ? "keeps the fenced stop order" : "is terminated before its ports' peers are released"}`, async () => {
    const events: string[] = []
    const workers: FakeWorker[] = []
    const channels: MessagePort[] = []
    // Only the guest's connected filesystem identity counts; dispose revokes the root's too.
    const guests = new Set<object>()
    class FakeWorker {
      onmessage: ((event: MessageEvent) => void) | null = null
      onerror: ((event: ErrorEvent) => void) | null = null
      constructor() {
        workers.push(this)
      }
      postMessage(request: import("../browser/worker.js").RuntimeWorkerRequest) {
        if (started) claimBootstrap(request.runtimeProcess)
      }
      terminate() {
        events.push("terminate")
      }
    }
    const restoreWorker = swapGlobalWorker(FakeWorker)
    const { identities, table, registry } = interruptibleFixtureProcesses()
    const broker = new BrowserProcessBroker({
      processOwnerWorker: inProcessOwner().source,
      reservations: testReservations(),
      identities,
      table,
      registry,
      onError() {},
      filesystem: spawnableFilesystem({
        connect(identity) {
          guests.add(identity)
          const { client, server } = connectFilesystemIdentity(identity)
          channels.push(client.port, server.port)
          return client
        },
        revoke(identity) {
          if (guests.has(identity)) events.push("revoke")
        },
        reap(identity) {
          if (guests.has(identity)) events.push("reap")
        },
        async quiesce(identity) {
          if (guests.has(identity)) events.push("quiesce")
        },
      }),
      launch: (context) =>
        broker.launchWorker(context, {
          worker: "http://localhost/fixture-worker.js",
          request: { module: context.module, args: context.request.argv, env: context.request.env },
        }),
    })
    const { root, messages, descriptors, client } = pipeClientFixture(identities)
    try {
      await broker.adoptRuntimeRoot(root, { memory: [] })
      const { pid, supervisor } = await startFixtureChild({ broker, parent: client, messages })
      if (ending === "suspended") await broker.dispose()
      else {
        await broker.kill(pid, 2)
        await supervisor.waitForExit(root.pid, pid)
      }
      const cap = performance.now() + 5_000
      while (!events.includes("terminate") && performance.now() < cap)
        await new Promise<void>((resolve) => setTimeout(resolve, 1))
      const terminated = events.indexOf("terminate")
      const released = events.findIndex((event) => event !== "terminate")
      expect(terminated).toBeGreaterThanOrEqual(0)
      expect(released).toBeGreaterThanOrEqual(0)
      // Started: revoke and the fence come first. Never started: nothing is released before
      // terminate, and its filesystem identity is reaped rather than joined.
      if (started) expect(released).toBeLessThan(terminated)
      else expect(terminated).toBe(0)
      if (!started && ending === "killed") {
        expect(events).toContain("reap")
        expect(events).not.toContain("quiesce")
      }
    } finally {
      try {
        descriptors.dispose()
        await broker.dispose()
      } finally {
        for (const port of channels) port.close()
        restoreWorker()
      }
    }
  })

for (const controllerStop of [false, true])
  test(`an external asynchronous handle keeps cleanup authority until physical settlement (controller stop=${controllerStop})`, async () => {
    const identities = new ProcessIdentityAllocator(),
      table = new ProcessTable(identities),
      registry = new ExecutableRegistry()
    registry.register("external", {
      adapter: "external",
      module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
      interruptible: true,
    })
    const events: string[] = []
    let release!: () => void, context!: import("../proc/types.js").ProcessContext
    const physical = new Promise<void>((resolve) => {
      release = resolve
    })
    const broker = new BrowserProcessBroker({
      processOwnerWorker: inProcessOwner().source,
      reservations: testReservations(),
      identities,
      table,
      registry,
      filesystem: unusedFilesystem(),
      launch(value) {
        context = value
        broker.registerController(value.pid, {
          revoke() {
            events.push("revoke")
          },
          stop: controllerStop
            ? () => {
                events.push("controller stop")
                return physical
              }
            : undefined,
          retired() {
            events.push("retired")
          },
        })
        return {
          terminate() {
            events.push("terminate")
            return physical
          },
        }
      },
    })
    let disposal: Promise<void> | undefined
    try {
      const { supervisor, pid } = await ownerFixtureChild(broker, identities, "external")
      await supervisor.start(pid)
      context.exit(0)
      await until(() => events.includes("terminate"))
      expect(events).not.toContain("retired")
      let disposed = false
      disposal = broker.dispose().then(() => {
        disposed = true
      })
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      expect(events.includes("controller stop")).toBe(controllerStop)
      expect(events).not.toContain("retired")
      expect(disposed).toBe(false)
      release()
      await disposal
      expect(events.filter((event) => event === "retired")).toHaveLength(1)
    } finally {
      release()
      await (disposal ?? broker.dispose())
    }
  })

test("a controller registered before module rejection fences and settles physical cleanup before retirement", async () => {
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities),
    registry = new ExecutableRegistry()
  const rejected = gatedModule(() => {
    throw new Error("module rejected")
  })
  registry.register("rejected", {
    adapter: "external",
    module: rejected.module,
    interruptible: true,
  })
  const events: string[] = []
  let release!: () => void
  const fence = new Promise<void>((resolve) => {
    release = resolve
  })
  let releaseStop!: () => void
  const physical = new Promise<void>((resolve) => {
    releaseStop = resolve
  })
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry,
    onError() {},
    filesystem: unusedFilesystem(),
    launch() {
      throw new Error("must not launch")
    },
  })
  try {
    const { root, supervisor, pid } = await ownerFixtureChild(broker, identities, "rejected")
    broker.registerController(pid, {
      revoke() {
        events.push("revoke")
      },
      quiesce() {
        events.push("fence")
        return fence
      },
      stop() {
        events.push("stop")
        return physical
      },
      retired() {
        events.push("retired")
      },
    })
    rejected.open()
    await supervisor.start(pid)
    expect(events).toEqual(["revoke", "fence"])
    const record = supervisor.get(pid)!
    expect(record.result).toBeNull()
    release()
    await until(() => events.includes("stop"))
    // The outcome is selected, but an admitted child's exit publishes only after its physical stop.
    expect(readOutcome(record.outcome)?.kind).toBe("start-failed")
    expect(record.result).toBeNull()
    expect(supervisor.jobCleanupReady(root, supervisor.jobOf(pid))).toBe(false)
    expect(events).toEqual(["revoke", "fence", "stop"])
    expect(registeredControllers(broker).has(pid)).toBe(true)
    releaseStop()
    expect((await supervisor.waitForExit(root, pid)).kind).toBe("start-failed")
    expect(supervisor.jobCleanupReady(root, supervisor.jobOf(pid))).toBe(true)
    expect(events).toEqual(["revoke", "fence", "stop", "retired"])
    expect(registeredControllers(broker).has(pid)).toBe(false)
    expect((Reflect.get(broker, "fences") as Map<number, unknown>).has(pid)).toBe(false)
  } finally {
    release()
    releaseStop()
    await broker.dispose()
  }
})

test("lazy external roots revoke before fencing without activating a supervisor", async () => {
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities)
  const events: string[] = []
  let release!: () => void,
    activations = 0
  const fence = new Promise<void>((resolve) => {
    release = resolve
  })
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry: new ExecutableRegistry(),
    activate: async () => {
      activations++
      return import("../proc/index.js")
    },
    filesystem: unusedFilesystem(),
    launch() {
      throw new Error("unused")
    },
  })
  let completion: Promise<void> | undefined
  try {
    const pid = broker.reserveRoot(
      {},
      {
        revoke() {
          events.push("revoke")
        },
        quiesce() {
          events.push("fence")
          return fence
        },
        retired() {
          events.push("retired")
        },
      },
    )
    completion = broker.rootExit(pid, 0)
    expect(events).toEqual(["revoke", "fence"])
    expect(activations).toBe(0)
    release()
    await completion
    expect(events).toEqual(["revoke", "fence", "retired"])
  } finally {
    release()
    await completion
    await broker.dispose()
  }
})

test("a pending external launcher retains authority until its late rejection without certifying an unknown native consumer", async () => {
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities),
    registry = new ExecutableRegistry()
  registry.register("pending", {
    adapter: "external",
    module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
    interruptible: true,
  })
  const events: string[] = []
  let rejectLaunch!: (error: unknown) => void,
    entered!: () => void,
    context!: import("../proc/types.js").ProcessContext
  const launching = new Promise<void>((resolve) => {
    entered = resolve
  })
  const pending = new Promise<import("../proc/types.js").ProcessHandle>((_resolve, reject) => {
    rejectLaunch = reject
  })
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry,
    onError() {},
    filesystem: unusedFilesystem(),
    launch(value) {
      context = value
      entered()
      return pending
    },
  })
  let starting: Promise<void> | undefined
  try {
    const { supervisor, pid } = await ownerFixtureChild(broker, identities, "pending")
    broker.registerController(pid, {
      revoke() {
        events.push("revoke")
      },
      stop() {
        events.push("stop")
      },
      retired() {
        events.push("retired")
      },
    })
    starting = supervisor.start(pid)
    await launching
    context.startFailed(new Error("external startup rejected"))
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(events).toEqual(["revoke"])
    rejectLaunch(new Error("launcher finally rejected"))
    await starting
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(events).toEqual(["revoke", "stop", "retired"])
    expect(registeredControllers(broker).has(pid)).toBe(false)
  } finally {
    rejectLaunch(new Error("test cleanup"))
    await starting
    await expect(broker.dispose()).rejects.toBeInstanceOf(AggregateError)
  }
})

for (const settlement of ["resolve", "reject"] as const)
  test(`disposal retains a pending external launcher through late ${settlement} and physical cleanup`, async () => {
    const identities = new ProcessIdentityAllocator(),
      table = new ProcessTable(identities),
      registry = new ExecutableRegistry()
    registry.register("pending", {
      adapter: "external",
      module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
      interruptible: true,
    })
    const events: string[] = []
    let resolveLaunch!: (handle: import("../proc/types.js").ProcessHandle) => void,
      rejectLaunch!: (error: unknown) => void
    let entered!: () => void, releaseStop!: () => void
    const launching = new Promise<void>((resolve) => {
      entered = resolve
    })
    const pending = new Promise<import("../proc/types.js").ProcessHandle>((resolve, reject) => {
      resolveLaunch = resolve
      rejectLaunch = reject
    })
    const physical = new Promise<void>((resolve) => {
      releaseStop = resolve
    })
    const handle = {
      terminate() {
        events.push("terminate")
        return physical
      },
    }
    const broker = new BrowserProcessBroker({
      processOwnerWorker: inProcessOwner().source,
      reservations: testReservations(),
      identities,
      table,
      registry,
      onError() {},
      filesystem: unusedFilesystem(),
      launch() {
        entered()
        return pending
      },
    })
    let starting: Promise<void> | undefined, disposal: Promise<void> | undefined
    try {
      const { supervisor, pid } = await ownerFixtureChild(broker, identities, "pending")
      broker.registerController(pid, {
        revoke() {
          events.push("revoke")
        },
        stop() {
          events.push("stop")
        },
        retired() {
          events.push("retired")
        },
      })
      starting = supervisor.start(pid)
      await launching
      let disposed = false
      disposal = broker.dispose().then(() => {
        disposed = true
      })
      void disposal.catch(() => {})
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      // No controller stop or retirement may consume authority a late launcher still needs.
      expect(events).not.toContain("retired")
      expect(disposed).toBe(false)
      expect(events).toEqual(["revoke"])
      expect(registeredControllers(broker).has(pid)).toBe(true)
      if (settlement === "resolve") resolveLaunch(handle)
      else rejectLaunch(new Error("late launcher rejection"))
      await starting
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      if (settlement === "resolve") {
        expect(events[0]).toBe("revoke")
        expect(events.slice(1).toSorted()).toEqual(["stop", "terminate"])
        expect(disposed).toBe(false)
        expect(registeredControllers(broker).has(pid)).toBe(true)
      }
      releaseStop()
      if (settlement === "reject") await expect(disposal).rejects.toBeInstanceOf(AggregateError)
      else await disposal
      expect(events.at(-1)).toBe("retired")
      expect(events.filter((event) => event === "stop")).toHaveLength(1)
      expect(events.filter((event) => event === "retired")).toHaveLength(1)
      expect(events.filter((event) => event === "terminate")).toHaveLength(
        settlement === "resolve" ? 1 : 0,
      )
      if (settlement === "resolve") expect(registeredControllers(broker).size).toBe(0)
      else expect(registeredControllers(broker).has(pid)).toBe(true)
    } finally {
      resolveLaunch(handle)
      releaseStop()
      await starting
      await (disposal ?? broker.dispose()).catch((error) => {
        if (settlement !== "reject") throw error
      })
    }
  })

for (const exitAt of ["after launch", "during launch", "launch throws"] as const)
  test(`an external child's exit retires its controller only after the physical stop (${exitAt})`, async () => {
    const identities = new ProcessIdentityAllocator(),
      table = new ProcessTable(identities),
      registry = new ExecutableRegistry()
    const external = gatedModule(emptyModule)
    registry.register("external", {
      adapter: "external",
      module: external.module,
      interruptible: true,
    })
    const errors: unknown[] = [],
      events: string[] = []
    let release!: () => void, context!: import("../proc/types.js").ProcessContext
    const physical = new Promise<void>((resolve) => {
      release = resolve
    })
    const broker = new BrowserProcessBroker({
      processOwnerWorker: inProcessOwner().source,
      reservations: testReservations(),
      identities,
      table,
      registry,
      onError(error) {
        errors.push(error)
        events.push("error")
      },
      filesystem: unusedFilesystem(),
      launch(value) {
        context = value
        if (exitAt !== "after launch") value.startFailed(new Error("reentrant startup failure"))
        if (exitAt === "launch throws") throw new Error("launcher threw after selecting failure")
        return {
          terminate() {
            events.push("terminate")
            return physical
          },
        }
      },
    })
    try {
      const { supervisor, pid } = await ownerFixtureChild(broker, identities, "external")
      supervisor.onChildExit((event) => {
        if (event.pid === pid) events.push("exited")
      })
      broker.registerController(pid, {
        stop:
          exitAt === "launch throws"
            ? () => {
                events.push("stop")
                return physical
              }
            : undefined,
        retired() {
          events.push("retired")
        },
      })
      external.open()
      await supervisor.start(pid)
      if (exitAt === "after launch") context.exit(0)
      const physicalStop = exitAt === "launch throws" ? "stop" : "terminate"
      await until(() => events.includes(physicalStop))
      // A failed start first reports the admitted child's diagnostic to the host.
      const reported = exitAt === "after launch" ? [] : ["error"]
      expect(events).toEqual(reported.concat(["exited", physicalStop]))
      expect(errors).toMatchObject(
        exitAt === "after launch" ? [] : [{ message: "reentrant startup failure" }],
      )
      expect(events).not.toContain("retired")
      release()
      const expected = reported.concat(["exited", physicalStop, "retired"])
      if (exitAt === "launch throws") expected.push("error")
      await until(() => events.length === expected.length)
      expect(events).toEqual(expected)
      const late = errors.slice(reported.length)
      if (exitAt === "launch throws")
        expect(late).toMatchObject([{ message: "launcher threw after selecting failure" }])
      else expect(late).toEqual([])
    } finally {
      release()
      if (exitAt === "launch throws")
        await expect(broker.dispose()).rejects.toBeInstanceOf(AggregateError)
      else await broker.dispose()
    }
  })

for (const activation of ["lazy", "eager"] as const)
  for (const signalAt of ["reserved", "admitted"] as const)
    test(`Bun inherited job reservations survive ${activation} activation and ${signalAt} kill/reap`, async () => {
      const { ProcessABI } = await import("../proc/abi")
      const { TestVfs: MemFS } = await import("./vfs-test-fs.js")
      const identities = new ProcessIdentityAllocator(),
        table = new ProcessTable(identities),
        registry = new ExecutableRegistry()
      const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
      registry.register("bun-like", { module, adapter: "fixture", interruptible: true })
      const processOwner = inProcessOwner()
      const broker = new BrowserProcessBroker({
        processOwnerWorker: processOwner.source,
        reservations: testReservations(),
        identities,
        table,
        registry,
        filesystem: unusedFilesystem(),
        launch() {
          return { terminate() {} }
        },
      })
      const root = createWorkerProcessTransport({
        pid: identities.pid(),
        job: identities.job(),
        identity: identities.buffer,
      })
      root.data = { filesystem: createFilesystemIdentity() }
      const messages: WorkerProcessMessage[] = [],
        tables: DescriptorTable[] = []
      const makeClient = (
        transport: typeof root,
        processOwner?: import("../proc/worker-client.js").WorkerProcessOwner,
      ) => {
        const descriptors = new DescriptorTable()
        tables.push(descriptors)
        const host = new WorkerPipeHost({ transport })
        const client = new WorkerProcessClient({
          transport,
          descriptors,
          codec: host.codec(),
          postMessage: (message) => messages.push(message),
          ...mainImageOwner(processOwner),
        })
        const abi = new ProcessABI({
          processIdentity: client.processIdentity,
          memory: new WebAssembly.Memory({ initial: 1 }),
          descriptors,
          fs: new MemFS(),
          pid: client.pid,
          service: client,
          signals: client.signals,
        })
        return { client, abi }
      }
      const request = (job: number) => ({
        executable: "bun-like",
        argv: [],
        env: {},
        cwd: "/",
        job,
        fds: [],
      })
      try {
        await broker.adoptRuntimeRoot(root, { memory: [] })
        if (activation === "eager") await broker.ready()
        const shell = makeClient(root)
        attachOwner(broker, shell.client)
        const bunPid = await spawnFromRoot(broker, shell.client, request(0))
        const owner = processOwner.workers.at(-1)!
        const bunNotice = owner.payloads.get(bunPid)!
        processOwner.hold()
        // Bun's launch started no Worker; its image reaches the owner as a launch would wire it.
        const bunTransport = bunNotice.transport as WorkerProcessTransport
        const bun = makeClient(
            bunTransport,
            guestChannel(
              owner,
              bunTransport,
              { contextKey: bunNotice.contextKey, caller: bunNotice.parentCaller },
              broker,
            ),
          ),
          job = bun.abi.imports.job_of!(0)
        const childPid = await publishHostSpawn(bun.client, bunPid, request(job)),
          childNotice = owner.payloads.get(childPid)!
        const child = makeClient(childNotice.transport as WorkerProcessTransport)
        const admit = async () => {
          await processOwner.deliver()
          // A refused receipt can settle and its row be collected before `admitted` is asked,
          // so join the received set itself.
          await settledReceipts(broker)
        }
        expect(child.abi.imports.job_of!(0)).toBe(job)
        expect(controlLoad(workerProcessState(bunNotice.transport).jobPending, 0)).toBe(2)
        expect(child.client.job).toBe(job)
        expect(table.get(childPid)).toBeUndefined()
        if (signalAt === "admitted") await admit()
        const childExit =
          signalAt === "admitted" ? (await broker.ready()).waitForExit(bunPid, childPid) : undefined
        // Reserved descendants are targeted through the process owner even before the page admits them.
        await shell.client.killJobAsync(job, 9)
        if (signalAt === "reserved")
          expect(readOutcome(child.client.signals.outcome)?.status).toBe(137)
        let reservedChildExit: Promise<unknown> | undefined
        if (signalAt === "reserved") {
          await admit()
          const sup = await broker.ready()
          if (sup.get(childPid)) reservedChildExit = sup.waitForExit(bunPid, childPid)
        }
        while (messages.length) await broker.runtimeMessage(messages.shift()!, shell.client.pid)
        const supervisor = await broker.ready()
        await supervisor.waitForExit(shell.client.pid, bunPid)
        if (reservedChildExit) await reservedChildExit

        if (signalAt === "admitted") {
          expect(await childExit).toMatchObject({ kind: "signaled", code: 9, status: 137 })
          expect(supervisor.get(childPid)).toBeUndefined()
        } else {
          // A child killed while its payload was in flight never runs, and the page confirms
          // its shared reservation after cleanup instead of leaking its pending membership.
          expect(supervisor.get(childPid)).toBeUndefined()
          // Its dead parent's orphan reservation is collected at the safety fence.
          expect(() => workerProcessState(childNotice.transport)).toThrow(
            "process incarnation was collected",
          )
        }
        expect(supervisor.jobOf(bunPid)).toBe(job)
        expect(supervisor.jobEmpty(shell.client.pid, job)).toBe(true)
        expect(controlLoad(workerProcessState(bunNotice.transport).jobPending, 0)).toBe(0)
        expect(shell.abi.imports.wait_job!(job, 1, 64)).toBe(0)
        while (messages.length) await broker.runtimeMessage(messages.shift()!, shell.client.pid)
        expect(table.get(bunPid)).toBeUndefined()
        expect(table.get(childPid)).toBeUndefined()
        expect(table.job(job)).toBeUndefined()
      } finally {
        for (const descriptors of tables) descriptors.dispose()
        await broker.dispose()
      }
    })

test("ignored broker notifications preserve the last actually delivered signal for argument-free defaults", async () => {
  const { setSignalDisposition, takeSignal } = await import("../proc/signals")
  const identities = new ProcessIdentityAllocator(),
    table = new ProcessTable(identities)
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table,
    registry: new ExecutableRegistry(),
    filesystem: unusedFilesystem(),
    launch() {
      throw new Error("unused")
    },
  })
  try {
    const pid = await broker.adoptRoot({ memory: [] }),
      supervisor = await broker.ready(),
      record = supervisor.get(pid)!
    setSignalDisposition(record.signalState, 2, 2)
    await broker.kill(pid, 2)
    expect(takeSignal(record.signalState, record.interrupt)).toBe(2)
    await broker.kill(pid, 17)
    expect(record.signal).toBe(2)
    supervisor.defaultSignal(pid)
    expect(readOutcome(record.outcome)).toMatchObject({ kind: "signaled", code: 2 })
  } finally {
    await broker.dispose()
  }
})

async function admissionFixture(
  options: {
    quiesce?(identity: VfsIdentity): Promise<void>
    activate?: ConstructorParameters<typeof BrowserProcessBroker>[0]["activate"]
    allowDisposalFailure?: boolean
    attach?: () => Promise<void>
  } = {},
) {
  const owned: {
    broker?: BrowserProcessBroker
    descriptors?: DescriptorTable
    reader?: PipeEndpoint
  } = {}
  let cleaned = false
  const cleanup = async () => {
    if (cleaned) return
    cleaned = true
    owned.descriptors?.dispose()
    owned.reader?.close()
    if (owned.broker)
      await bounded(owned.broker.dispose()).catch((error: unknown) => {
        if (!options.allowDisposalFailure) throw error
      })
  }
  regressionCleanups.push(cleanup)
  const identities = new ProcessIdentityAllocator()
  const table = new ProcessTable(identities)
  const registry = new ExecutableRegistry()
  registry.register("admission", {
    adapter: "fixture",
    module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
  })
  const contexts: import("../proc/types.js").ProcessContext[] = []
  const errors: unknown[] = []
  const owner = inProcessOwner()
  const broker = (owned.broker = new BrowserProcessBroker({
    processOwnerWorker: owner.source,
    reservations: testReservations(),
    identities,
    table,
    registry,
    activate: options.activate,
    filesystem: spawnableFilesystem(
      {
        connect() {
          throw new Error("unused")
        },
        revoke: revokeFilesystem,
        reap: revokeFilesystem,
        quiesce: options.quiesce ?? (async () => {}),
      },
      options.attach ? { attach: options.attach } : {},
    ),
    launch(context) {
      contexts.push(context)
      return { terminate() {} }
    },
    onError(error) {
      errors.push(error)
    },
  }))
  const root = createWorkerProcessTransport({
    pid: identities.pid(),
    job: identities.job(),
    identity: identities.buffer,
  })
  root.data = { filesystem: createFilesystemIdentity() }
  await bounded(broker.adoptRuntimeRoot(root, { memory: [] }))
  const messages: WorkerProcessMessage[] = []
  const descriptors = (owned.descriptors = new DescriptorTable())
  const host = new WorkerPipeHost({
    transport: root,
    // The owner retains the child's pipe ends in the root's own registry.
    registry: (
      root.data as { pipeRegistry: ConstructorParameters<typeof WorkerPipeHost>[0]["registry"] }
    ).pipeRegistry,
    notice: (handle) => ownerAttachmentPort(broker.processOwner(root.pid)).postPipe(handle),
  })
  const codec = host.codec()
  const client = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport: root,
    descriptors,
    codec,
    postMessage: (message) => messages.push(structuredClone(message)),
    processOwner: broker.processOwner(root.pid),
  })
  const pair = host.createPipe()
  const reader = (owned.reader = pair[0])
  const shared = new SharedPipe(pipeSharedHandle(pair[1].handle()))
  const writerFd = descriptors.open(pair[1], 127n, 63n)
  // The owner commits the child; its launch payload waits between the owner and the page.
  owner.hold()
  const pid = await bounded(
    publishHostSpawn(client, client.pid, {
      executable: "admission",
      argv: [],
      env: {},
      cwd: "/",
      job: -1,
      fds: [{ child: 1, parent: writerFd }],
    }),
  )
  descriptors.close(writerFd)
  const payload = owner.workers.at(-1)!.payloads.get(pid)!
  const { reservation } = payload.transport.resources[0] as { reservation: PipeReservation }
  // 1 once the child's reserved writer, bound or not, no longer holds its ring.
  const released = () =>
    shared.holds(reservation.pid, reservation.mode, reservation.slot, reservation.incarnation)
      ? 0
      : 1
  const state = workerProcessState(payload.transport)
  const group = findDirectoryJob(payload.transport.directory, state.job)!
  return {
    broker,
    root,
    pid,
    client,
    payload,
    reader,
    released,
    state,
    group,
    contexts,
    errors,
    cleanup,
    table,
    codec,
    host,
    owner,
    /** Hand the held payloads to the page and wait until every receipt settled. */
    async deliver() {
      await owner.deliver()
      await settledReceipts(broker)
    },
  }
}

/** The page's descriptor codec fails while it admits the fixture's own child. */
function failAdmissionCodec(fixture: Awaited<ReturnType<typeof admissionFixture>>) {
  const descriptors: DescriptorTransport = Reflect.get(fixture.broker, "descriptors")
  const original = descriptors.forProcess.bind(descriptors)
  const codec = spyOn(descriptors, "forProcess").mockImplementation((transport) => {
    if (transport.pid === fixture.pid) throw new Error("codec factory failed")
    return original(transport)
  })
  regressionCleanups.push(async () => {
    codec.mockRestore()
  })
}

function admissionObservation(fixture: Awaited<ReturnType<typeof admissionFixture>>) {
  return {
    confirmed: controlLoad(fixture.state.confirmed, 0),
    pending: controlLoad(fixture.group.pending),
    closed: fixture.released(),
    readiness: fixture.reader.readiness(),
    outcome: readOutcome(fixture.state.signals.outcome),
    launches: fixture.contexts.length,
  }
}

test("codec construction failure releases the accepted writer and confirms its failed child", async () => {
  const fixture = await admissionFixture()
  failAdmissionCodec(fixture)
  await bounded(fixture.deliver())
  const observed = admissionObservation(fixture)
  expect(observed).toMatchObject({ confirmed: 1, pending: 0, closed: 1, launches: 0 })
  expect(observed.outcome?.kind).toBe("start-failed")
  expect(observed.readiness.hangup).toBe(true)
  expect(fixture.reader.tryRead([new Uint8Array(1)])).toBe(0)
  expect(fixture.errors).toContainEqual(
    expect.objectContaining({ message: "codec factory failed" }),
  )
})

test("codec construction failure waits for a valid identity's actual filesystem fence", async () => {
  let release = () => {},
    entered = () => {}
  const fence = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  regressionCleanups.push(async () => {
    release()
  })
  const fixture = await admissionFixture({
    quiesce: () => {
      entered()
      return fence
    },
  })
  failAdmissionCodec(fixture)
  const delivered = fixture.deliver()
  await bounded(started)
  expect(admissionObservation(fixture)).toMatchObject({
    confirmed: 0,
    pending: 1,
    closed: 1,
    launches: 0,
  })
  release()
  await bounded(delivered)
  expect(admissionObservation(fixture)).toMatchObject({
    confirmed: 1,
    pending: 0,
    closed: 1,
    launches: 0,
  })
})

test("codec construction rejection stays unconfirmed when a valid identity's fence rejects", async () => {
  const failure = new Error("actual filesystem fence rejected")
  const fixture = await admissionFixture({
    quiesce: async () => {
      throw failure
    },
    allowDisposalFailure: true,
  })
  failAdmissionCodec(fixture)
  await bounded(fixture.deliver())
  await expect(bounded(fixture.broker.dispose())).rejects.toBe(failure)
  expect(admissionObservation(fixture)).toMatchObject({
    confirmed: 0,
    pending: 1,
    closed: 1,
    launches: 0,
  })
})

test("disposal drains a receipt in progress without launching", async () => {
  const attached = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  regressionCleanups.push(async () => attached.resolve())
  const fixture = await admissionFixture({
    attach: () => {
      entered.resolve()
      return attached.promise
    },
  })
  void fixture.owner.deliver()
  await bounded(entered.promise)
  const disposal = fixture.broker.dispose()
  attached.resolve()
  await bounded(disposal)
  expect(fixture.released()).toBe(1)
  expect(controlLoad(fixture.group.pending)).toBe(0)
  expect(fixture.contexts).toHaveLength(0)
  expect(Array.from(fixture.table.values())).toHaveLength(0)
})

test("disposal waits for a refused receipt's filesystem quiescence", async () => {
  let release = () => {},
    entered = () => {}
  const fence = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const fixture = await admissionFixture({
    quiesce: () => {
      entered()
      return fence
    },
  })
  regressionCleanups.push(async () => {
    release()
  })
  failAdmissionCodec(fixture)
  const delivered = fixture.deliver()
  let disposed = false
  await bounded(started)
  const disposal = fixture.broker.dispose().then(() => {
    disposed = true
  })
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  expect(fixture.released()).toBe(1)
  expect(controlLoad(fixture.group.pending)).toBe(1)
  expect(disposed).toBe(false)
  expect(fixture.contexts).toHaveLength(0)
  release()
  await bounded(disposal)
  await bounded(delivered)
  expect(controlLoad(fixture.group.pending)).toBe(0)
  expect(fixture.released()).toBe(1)
})

test("a refused receipt waits for an acquired controller and its separate filesystem fence", async () => {
  let releaseAdapter = () => {},
    releaseFilesystem = () => {},
    releasePayload = () => {}
  const adapter = new Promise<void>((resolve) => {
    releaseAdapter = resolve
  })
  const filesystem = new Promise<void>((resolve) => {
    releaseFilesystem = resolve
  })
  const payload = new Promise<void>((resolve) => {
    releasePayload = resolve
  })
  regressionCleanups.push(async () => {
    releaseAdapter()
    releaseFilesystem()
    releasePayload()
  })
  const separateIdentity = createFilesystemIdentity()
  const fixture = await admissionFixture({
    quiesce: (identity) => (identity === separateIdentity ? filesystem : payload),
  })
  let entered = 0
  fixture.broker.registerController(fixture.pid, {
    filesystem: separateIdentity,
    quiesce() {
      entered++
      return adapter
    },
  })
  failAdmissionCodec(fixture)
  const delivered = fixture.deliver()
  await until(() => entered === 1)
  const observed = {
    entered,
    revoked: Atomics.load(new Int32Array(separateIdentity.revocations.at(-1)!), 0),
    ...admissionObservation(fixture),
  }
  expect(observed).toMatchObject({
    entered: 1,
    revoked: 1,
    confirmed: 0,
    pending: 1,
    closed: 1,
    launches: 0,
  })
  releaseAdapter()
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  expect(admissionObservation(fixture)).toMatchObject({ confirmed: 0, pending: 1 })
  releaseFilesystem()
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  expect(admissionObservation(fixture)).toMatchObject({ confirmed: 0, pending: 1 })
  releasePayload()
  await bounded(delivered)
  await bounded(fixture.broker.quiesce())
  expect(admissionObservation(fixture)).toMatchObject({ confirmed: 1, pending: 0 })
})

for (const fence of ["adapter", "filesystem"] as const)
  test(`a refused receipt fails closed when acquired ${fence} quiescence rejects`, async () => {
    const failure = new Error(`acquired ${fence} fence failed`)
    const separateIdentity = createFilesystemIdentity()
    const fixture = await admissionFixture({
      quiesce: async (identity) => {
        if (fence === "filesystem" && identity === separateIdentity) throw failure
      },
      allowDisposalFailure: true,
    })
    fixture.broker.registerController(fixture.pid, {
      filesystem: separateIdentity,
      async quiesce() {
        if (fence === "adapter") throw failure
      },
    })
    failAdmissionCodec(fixture)
    await bounded(fixture.deliver())
    await expect(bounded(fixture.broker.dispose())).rejects.toBe(failure)
    expect(admissionObservation(fixture)).toMatchObject({
      confirmed: 0,
      pending: 1,
      closed: 1,
      launches: 0,
    })
    expect(Atomics.load(new Int32Array(separateIdentity.revocations.at(-1)!), 0)).toBe(1)
  })

test("a controller registered before page receipt owns its refused child", async () => {
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  regressionCleanups.push(async () => {
    release()
  })
  let entered = 0
  const fixture = await admissionFixture()
  fixture.broker.registerController(fixture.pid, {
    quiesce() {
      entered++
      return held
    },
  })
  failAdmissionCodec(fixture)
  const delivered = fixture.deliver()
  await until(() => entered === 1)
  expect(admissionObservation(fixture)).toMatchObject({ confirmed: 0, pending: 1, closed: 1 })
  release()
  await bounded(delivered)
  await bounded(fixture.broker.quiesce())
  expect(admissionObservation(fixture)).toMatchObject({ confirmed: 1, pending: 0 })
})

async function until(condition: () => boolean) {
  const deadline = performance.now() + 10_000
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("condition did not settle")
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

test("consumer roots construct single-use workers without idle residency", async () => {
  const created: { url: string; stopped: number }[] = []
  const restoreWorker = swapGlobalWorker(
    class {
      onmessage = null
      onerror = null
      readonly entry: { url: string; stopped: number }
      constructor(url: string) {
        this.entry = { url, stopped: 0 }
        created.push(this.entry)
      }
      terminate() {
        this.entry.stopped++
      }
    },
  )
  try {
    const identities = new ProcessIdentityAllocator()
    const broker = new BrowserProcessBroker({
      processOwnerWorker: inProcessOwner().source,
      reservations: testReservations(),
      identities,
      table: new ProcessTable(identities),
      registry: new ExecutableRegistry(),
      filesystem: unusedFilesystem(),
      launch() {
        throw new Error("unused")
      },
    })
    const first = broker.takeWorker("root.js") as unknown as { entry: (typeof created)[number] }
    expect(created).toHaveLength(1)
    await Bun.sleep(10)
    expect(created.map((entry) => entry.url)).toEqual(["root.js"])
    const second = broker.takeWorker("root.js") as unknown as { entry: (typeof created)[number] }
    expect(second.entry).toBe(created[1]!)
    expect(second.entry).not.toBe(first.entry)
    await broker.dispose()
    expect(created.map((entry) => entry.stopped)).toEqual([0, 0])
    await Bun.sleep(10)
    expect(created).toHaveLength(2)
    expect(() => broker.takeWorker("root.js")).toThrow(/disposed/)
  } finally {
    restoreWorker()
  }
})

for (const threaded of [false, true]) {
  test(`graphics grant releases exactly once before child ownership, threaded=${threaded}`, async () => {
    const { declareThreadModule } = await import("../memory/declarations.js")
    const { pages } = await import("../memory/reservations.js")
    const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
    if (threaded)
      declareThreadModule(module, {
        initialPages: pages(2),
        actualMaximumPages: pages(512),
        sourceMaximumPages: pages(512),
      })
    const channel = new MessageChannel()
    let releases = 0
    const graphics = {
      connection: {
        port: channel.port1,
        gpu: true,
        revocation: new SharedArrayBuffer(64),
        surfaces: [],
        commandBytes: 4096,
        completionBytes: 4096,
      },
      dispose() {
        releases++
      },
      retired: async () => {},
    }
    const identities = new ProcessIdentityAllocator(),
      registry = new ExecutableRegistry()
    registry.register("fixture", { adapter: "fixture", module, interruptible: true })
    const broker = new BrowserProcessBroker({
      processOwnerWorker: inProcessOwner().source,
      reservations: testReservations(),
      identities,
      table: new ProcessTable(identities),
      registry,
      filesystem: unusedFilesystem(),
      onError() {},
      launch: (context) =>
        broker.launchWorker(context, {
          worker: "unused",
          graphics,
          request: { module: context.module, args: [], env: {} },
        }),
    })
    try {
      const { supervisor, pid, reap } = await ownerFixtureChild(broker, identities, "fixture")
      await supervisor.start(pid)
      expect((await reap()).kind).toBe("start-failed")
      expect(releases).toBe(1)
      await until(() => broker.workerMemory().length === 0)
    } finally {
      await broker.dispose()
      channel.port1.close()
      channel.port2.close()
    }
    expect(releases).toBe(1)
  })
}

for (const bounded of [false, true])
  for (const late of [false, true])
    test(`graphics child receipt sink survives its actual handler teardown (${bounded}, ${late})`, async () => {
      const { SharedMemoryLedger, declareSharedMemoryPlatform } =
        await import("../memory/reservations.js")
      const { defaultSharedMemoryPlatform } = await import("../memory/platform.js")
      const { createSharedControlAllocator } = await import("../memory/control.js")
      const platform = bounded
        ? declareSharedMemoryPlatform({
            kind: "bounded",
            budgetBytes: bytes(512 * 1024 ** 2),
            counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
          })
        : defaultSharedMemoryPlatform
      let collect!: (id: number) => void
      const registrations: { target: object; id: number }[] = []
      const ledger = new SharedMemoryLedger(platform, undefined, (receive) => {
        collect = receive
        return {
          register(target, id) {
            registrations.push({ target, id })
          },
        }
      })
      const reservations = ledger.openRuntime(platform)
      const workers: ReceiptWorker[] = [],
        ports: MessagePort[] = []
      class ReceiptWorker extends EventTarget {
        request?: import("../browser/worker.js").RuntimeWorkerRequest
        onmessage: ((event: MessageEvent) => void) | null = null
        onerror: ((event: ErrorEvent) => void) | null = null
        private readonly closeListeners = new Set<(event: Event) => void>()
        constructor() {
          super()
          workers.push(this)
        }
        override addEventListener(
          type: string,
          listener: EventListenerOrEventListenerObject | null,
          options?: boolean | AddEventListenerOptions,
        ) {
          if (type === "close" && typeof listener === "function")
            this.closeListeners.add(listener as (event: Event) => void)
          super.addEventListener(type, listener, options)
        }
        override removeEventListener(
          type: string,
          listener: EventListenerOrEventListenerObject | null,
          options?: boolean | EventListenerOptions,
        ) {
          if (type === "close" && typeof listener === "function")
            this.closeListeners.delete(listener as (event: Event) => void)
          super.removeEventListener(type, listener, options)
        }
        postMessage(request: import("../browser/worker.js").RuntimeWorkerRequest) {
          this.request = request
          claimBootstrap(request.runtimeProcess)
        }
        terminate() {
          for (const listener of Array.from(this.closeListeners))
            listener({ isTrusted: true } as Event)
        }
        emit(data: unknown) {
          const event = new MessageEvent("message", { data })
          this.dispatchEvent(event)
          this.onmessage?.(event)
        }
      }
      const identities = new ProcessIdentityAllocator(),
        registry = new ExecutableRegistry()
      const moduleBytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
      const module = new WebAssembly.Module(moduleBytes)
      const { declareModuleMemory } = await import("../memory/declarations.js")
      declareModuleMemory(module, moduleBytes)
      registry.register("fixture", { adapter: "fixture", module })
      const channel = new MessageChannel()
      ports.push(channel.port1, channel.port2)
      const graphics = {
        connection: {
          port: channel.port1,
          gpu: true,
          revocation: new SharedArrayBuffer(64),
          surfaces: [],
          commandBytes: 64,
          completionBytes: 64,
        },
        dispose() {},
        async retired() {},
      }
      const broker = new BrowserProcessBroker({
        processOwnerWorker: inProcessOwner().source,
        reservations,
        identities,
        table: new ProcessTable(identities),
        registry,
        filesystem: spawnableFilesystem({
          connect(identity) {
            const pair = connectFilesystemIdentity(identity)
            ports.push(pair.client.port, pair.server.port)
            return pair.client
          },
          revoke() {},
          reap() {},
          async quiesce() {},
        }),
        launch: (context) =>
          broker.launchWorker(context, {
            worker: "http://localhost/receipt.js",
            graphics,
            request: { module: context.module, args: [], env: {} },
          }),
      })
      const { root, messages, descriptors, client } = pipeClientFixture(identities)
      let restoreWorker = () => {}
      try {
        restoreWorker = swapGlobalWorker(ReceiptWorker)
        await broker.adoptRuntimeRoot(root, { memory: [] })
        const { pid, supervisor } = await startFixtureChild({ broker, parent: client, messages })
        const worker = workers[0]!,
          request = worker.request!
        let receiptA!: SharedArrayBuffer
        const allocate = createSharedControlAllocator(request.controlGrant!, (backing) => {
          receiptA = structuredClone(backing)
        })
        const openB = structuredClone(allocate(64))
        if (!late) worker.emit({ type: "shared-control-allocation", buffer: receiptA })
        markStarted(workerProcessState(request.runtimeProcess!).signals.outcome)
        worker.emit({ type: "exit", code: 0 })
        await supervisor.waitForExit(client.pid, pid)
        broker.rootStopped(client.pid)
        await broker.dispose()
        expect(worker.onmessage).toBeNull()
        expect(broker.workerMemory()).toEqual([])
        broker.rootStopped(client.pid)
        reservations.dispose()
        const successor = ledger.openRuntime(platform)
        if (late) worker.emit({ type: "shared-control-allocation", buffer: receiptA })
        const registration = registrations.find((entry) => entry.target === receiptA)
        if (registration) collect(registration.id)
        expect(successor.snapshot().debtBytes).toBe(64)
        expect(openB.byteLength).toBe(64)
        successor.dispose()
      } finally {
        restoreWorker()
        descriptors.dispose()
        await broker.dispose()
        for (const port of ports) port.close()
      }
    })

for (const mode of [
  "throw",
  "reject",
  "throw-with-auxiliary-controller",
  "host-throw-with-bypassed-controller",
  "host-reject-with-bypassed-controller",
  "owned-start-failure",
  "owned-body-failure",
] as const) {
  test(`external launch failure needs an owned native return, not just a selected result: ${mode}`, async () => {
    const identities = new ProcessIdentityAllocator()
    const registry = new ExecutableRegistry()
    const host = mode.startsWith("host-")
    const admission = gatedModule(emptyModule)
    registry.register("fixture", {
      adapter: "external",
      module: admission.module,
      execution: host
        ? {
            kind: "host",
            launch() {
              throw new Error("fixture uses the broker launch hook")
            },
          }
        : undefined,
    })
    const failure = new Error("Intentional adapter rejection")
    const reports: unknown[] = [],
      output: string[] = [],
      source = new DescriptorTable()
    let stops = 0
    let auxiliaryStops = 0
    let controllerLaunches = 0
    let consumerLive = false
    const broker = new BrowserProcessBroker({
      processOwnerWorker: inProcessOwner().source,
      reservations: testReservations(),
      identities,
      table: new ProcessTable(identities),
      registry,
      filesystem: unusedFilesystem(),
      onError: (error) => reports.push(error),
      launch(context) {
        consumerLive = true
        if (
          mode === "throw" ||
          mode === "throw-with-auxiliary-controller" ||
          mode === "host-throw-with-bypassed-controller"
        )
          throw failure
        if (mode === "reject" || mode === "host-reject-with-bypassed-controller")
          return Promise.reject(failure)
        const body =
          mode === "owned-body-failure"
            ? Promise.reject(failure).catch((error: unknown) => context.startFailed(error))
            : Promise.resolve()
        if (mode === "owned-start-failure") context.startFailed(failure)
        return {
          async terminate() {
            await body
            stops++
            consumerLive = false
          },
        }
      },
    })
    const stderr = source.open(
      {
        kind: "terminal",
        read: () => 0,
        write() {
          throw new Error("startup diagnostics must not use blocking writes")
        },
        tryWrite(chunks) {
          for (const chunk of chunks) output.push(new TextDecoder().decode(chunk))
          return chunks.reduce((sum, chunk) => sum + chunk.length, 0)
        },
        readiness: () => ({ readable: false, writable: true, hangup: false }),
        close() {},
      },
      0n,
      0n,
    )
    try {
      const { root, supervisor, pid } = await ownerFixtureChild(broker, identities, "fixture")
      const stopAuxiliary = () => {
        auxiliaryStops++
      }
      if (mode === "throw-with-auxiliary-controller")
        broker.registerController(pid, { stop: stopAuxiliary })
      if (host)
        broker.registerController(pid, {
          launch() {
            controllerLaunches++
            throw new Error("classified registration must bypass controller launch")
          },
          stop: stopAuxiliary,
        })
      supervisor.get(pid)!.image.descriptors.inherit(2, source.get(stderr)!)
      source.close(stderr)
      const { captureProcessObserver } = await import("../proc/observation.ts")
      const observation = supervisor.get(pid)!.observation
      if (observation.kind === "directory-preset") throw new Error("unexpected preset observation")
      const observer = captureProcessObserver(observation)
      admission.open()
      await supervisor.start(pid)
      expect((await supervisor.waitForExit(root, pid)).kind).toBe("start-failed")
      // The parent consumes START_FAILED; the full diagnostic stays on the host, never on fd 2.
      expect(output).toEqual([])
      expect(reports).toContain(failure)
      if (mode === "owned-start-failure" || mode === "owned-body-failure") {
        await broker.dispose()
        expect(observer.read()).toEqual({ kind: "terminated" })
        expect(stops).toBe(1)
        expect(consumerLive).toBe(false)
      } else {
        const error: unknown = await broker.dispose().catch((error: unknown) => error)
        expect(error).toBeInstanceOf(AggregateError)
        if (!(error instanceof AggregateError)) throw new Error("missing disposal failure")
        expect(error.errors).toHaveLength(1)
        expect(error.errors[0]).toBe(failure)
        expect(observer.read().kind).toBe("selected")
        expect(stops).toBe(0)
        expect(consumerLive).toBe(true)
        expect(reports).toContain(failure)
      }
      expect(output).toEqual([])
      expect(auxiliaryStops).toBe(host || mode === "throw-with-auxiliary-controller" ? 1 : 0)
      expect(controllerLaunches).toBe(0)
    } finally {
      source.dispose()
      await broker.dispose().catch(() => {})
      consumerLive = false
    }
  }, 30_000)
}

for (const cleanup of [
  "fulfilled",
  "adapter-rejected",
  "filesystem-rejected",
  "stop-rejected",
] as const)
  test(`controller-owned failed launch retains its independent cleanup fences: ${cleanup}`, async () => {
    const identities = new ProcessIdentityAllocator(),
      registry = new ExecutableRegistry(),
      filesystem = createFilesystemIdentity()
    const admission = gatedModule(emptyModule)
    registry.register("fixture", { adapter: "external", module: admission.module })
    const failure = new Error("original setup failure after acquisition"),
      cleanupFailure = new Error("distinct cleanup failure"),
      adapterFence = Promise.withResolvers<void>(),
      filesystemFence = Promise.withResolvers<void>(),
      nativeStop = Promise.withResolvers<void>(),
      fencing = Promise.withResolvers<void>(),
      stopping = Promise.withResolvers<void>(),
      events: string[] = []
    let consumerLive = false
    const broker = new BrowserProcessBroker({
      processOwnerWorker: inProcessOwner().source,
      reservations: testReservations(),
      identities,
      table: new ProcessTable(identities),
      registry,
      filesystem: spawnableFilesystem({
        ...unusedFilesystem(),
        quiesce(identity) {
          return identity === filesystem ? filesystemFence.promise : Promise.resolve()
        },
      }),
      onError() {},
      launch() {
        throw new Error("the registered controller owns this launch")
      },
    })
    const controller: ProcessController = {
      filesystem,
      launch() {
        consumerLive = true
        throw failure
      },
      revoke: () => events.push("revoke"),
      quiesce() {
        fencing.resolve()
        return adapterFence.promise
      },
      stop() {
        events.push("stop")
        stopping.resolve()
        return nativeStop.promise.then(() => {
          consumerLive = false
        })
      },
      retired: () => events.push("retired"),
    }
    let disposal: Promise<void> | undefined
    try {
      const { supervisor, pid } = await ownerFixtureChild(broker, identities, "fixture")
      broker.registerController(pid, controller)
      const { captureProcessObserver } = await import("../proc/observation.ts")
      const observation = supervisor.get(pid)!.observation
      if (observation.kind === "directory-preset") throw new Error("unexpected preset observation")
      const observer = captureProcessObserver(observation)
      admission.open()
      await supervisor.start(pid)
      await fencing.promise
      expect(observer.read()).toMatchObject({ kind: "selected", result: { kind: "start-failed" } })
      expect(consumerLive).toBe(true)
      expect(events).toEqual(["revoke"])
      disposal = broker.dispose()
      void disposal.catch(() => {})
      if (cleanup === "adapter-rejected") adapterFence.reject(cleanupFailure)
      else adapterFence.resolve()
      expect(events).toEqual(["revoke"])
      if (cleanup === "filesystem-rejected") filesystemFence.reject(cleanupFailure)
      else filesystemFence.resolve()
      if (cleanup === "adapter-rejected" || cleanup === "filesystem-rejected") {
        await expect(disposal).rejects.toBe(cleanupFailure)
        expect(events).toEqual(["revoke"])
        expect(consumerLive).toBe(true)
        expect(observer.read().kind).toBe("selected")
        return
      }
      await stopping.promise
      expect(events).toEqual(["revoke", "stop"])
      expect(consumerLive).toBe(true)
      expect(observer.read().kind).toBe("selected")
      if (cleanup === "stop-rejected") nativeStop.reject(cleanupFailure)
      else nativeStop.resolve()
      if (cleanup === "stop-rejected") {
        await expect(disposal).rejects.toMatchObject({
          errors: expect.arrayContaining([cleanupFailure]),
        })
        expect(consumerLive).toBe(true)
        expect(observer.read().kind).toBe("selected")
        expect(events).toEqual(["revoke", "stop"])
        return
      }
      await disposal
      expect(observer.read()).toEqual({ kind: "terminated" })
      expect(consumerLive).toBe(false)
      expect(events).toEqual(["revoke", "stop", "retired"])
    } finally {
      adapterFence.resolve()
      filesystemFence.resolve()
      nativeStop.resolve()
      await (disposal ?? broker.dispose()).catch(() => {})
      consumerLive = false
    }
  }, 30_000)

function brokerRootDirectories(broker: BrowserProcessBroker): RootDirectories {
  return Reflect.get(broker, "rootDirectories")
}

function expectRootOwnersEmpty(broker: BrowserProcessBroker): void {
  expect(brokerRootDirectories(broker).snapshot()).toEqual({
    reserved: 0,
    transports: 0,
    registries: 0,
  })
  const outputs: TerminalOutputs = Reflect.get(broker, "terminalOutputs")
  expect(outputs.rootCount).toBe(0)
  expect(registeredControllers(broker).size).toBe(0)
  expect((Reflect.get(broker, "fences") as Map<unknown, unknown>).size).toBe(0)
}

/** Adapter controllers registered without a worker image, by pid. */
function registeredControllers(broker: BrowserProcessBroker): Map<number, unknown> {
  return Reflect.get(Reflect.get(broker, "controllers"), "registered") as Map<number, unknown>
}

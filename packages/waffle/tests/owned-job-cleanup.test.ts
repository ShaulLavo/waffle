import { testReservations } from "./fixtures/shared-memory-platform.js"
import { afterEach, expect, spyOn, test } from "bun:test"
import { Worker } from "node:worker_threads"
import { DescriptorTable, OpenDescription } from "../core/descriptors.js"
import { TestVfs, connectTestVfsPair, createTestVfsIdentity } from "./vfs-test-fs.js"
import { ProcessABI, ProcessSignalExit } from "../proc/abi.js"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import { ProcessTable } from "../proc/table.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessSupervisor, type SupervisorOptions } from "../proc/supervisor.js"
import {
  controlCas,
  controlLoad,
  packedControl,
  TaggedCells,
  type CellValidity,
} from "../proc/control.js"
import {
  SIGNAL_PENDING,
  requestSignal,
  setSignalDisposition,
  SignalClaim,
} from "../proc/signals.js"
import { OutcomeCell, claimOutcome, readOutcome } from "../proc/outcome.js"
import {
  checkedJobLifetime,
  ProcessErrno,
  ProcessError,
  Signal,
  type JobLifetime,
  type ProcessExit,
  type ProcessHandle,
  type SpawnRequest,
} from "../proc/types.js"
import { WorkerProcessBroker } from "../proc/worker-broker.js"
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
  type WorkerDescriptorCodec,
} from "../proc/worker-client.js"
import {
  collectDirectoryJob,
  confirmDirectoryProcess,
  findDirectoryJob,
  directoryGroups,
  directoryJobs,
  helpDirectoryJobs,
  reserveDirectoryProcess,
} from "../proc/directory.js"
import {
  revokeVfsIdentity,
  waitForVfsQuiescence,
  createProcessVfsIdentity,
  reapVfsIdentity,
} from "../vfs/runtime-bridge.js"
import { FilesystemSection } from "../core/filesystem-section.js"
import { filesystemFileFixture } from "./fixtures/filesystem-file.js"
import {
  createFilesystemDescriptorCodec,
  isFilesystemKernelFdToken,
} from "../proc/filesystem-codec.js"
import { createOwnerHarness, type OwnerHarnessOptions } from "./owner-harness.js"
import { inProcessOwner, spawnFromRoot, spawnableFilesystem } from "./owner-page-helpers.js"
import type { ProcessController } from "../browser/process-broker/contracts.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"
import { ownedSupervisor, threadedOwnedSupervisor } from "./support/owned-supervisor.ts"
import { claimBootstrap } from "../core/control/bootstrap-claim.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { mainImageOwner } from "./fixtures/image-owner.js"
import type { RuntimeWorkerRequest } from "../browser/worker.js"

useGlobalWorkerRestore(afterEach)
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})
function testFilesystem() {
  const fs = new TestVfs()
  cleanups.push(() => fs.close())
  return fs
}
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
/** Outcomes, not durations: the cap only turns a hang into a failure. */
async function until(check: () => boolean): Promise<void> {
  const deadline = performance.now() + 10_000
  while (!check()) {
    if (performance.now() > deadline) throw new Error("condition did not settle")
    await turn()
  }
}
const unusedCodec: WorkerDescriptorCodec = {
  export(): never {
    throw new Error("unused export")
  },
  import(): never {
    throw new Error("unused import")
  },
  discard() {},
}
/** A page runtime root adopted by `broker`, whose children spawn through the process owner. */
async function brokerRoot(
  broker: BrowserProcessBroker,
  identities: ProcessIdentityAllocator,
  controller: ProcessController = {},
) {
  const transport = createWorkerProcessTransport({
    pid: identities.pid(),
    job: identities.job(),
    identity: identities.buffer,
  })
  transport.data = { filesystem: createTestVfsIdentity() }
  await broker.adoptRuntimeRoot(transport, { memory: [], ...controller })
  const client = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport,
    descriptors: new DescriptorTable(),
    codec: unusedCodec,
    postMessage: () => {},
    processOwner: broker.processOwner(transport.pid),
  })
  return {
    pid: transport.pid,
    spawn: (request: SpawnRequest) => spawnFromRoot(broker, client, request),
  }
}
/**
 * A browser broker that launches every image as the page does, in a Worker (here a fake that
 * records its bootstrap). `stop(pid)` adds an embedder's own teardown to that image's handle, so
 * global shutdown joins it as an adapter handle; a launched image spawns through its own owner
 * channel with `client(pid)`.
 */
function workerLaunchBroker(
  registry: ExecutableRegistry,
  options: {
    readonly onError?: (error: unknown) => void
    readonly stop?: (pid: number) => void | Promise<void>
  } = {},
) {
  const identities = new ProcessIdentityAllocator()
  const requests = new Map<number, RuntimeWorkerRequest>()
  const ports: MessagePort[] = []
  class FakeWorker {
    onmessage: ((event: MessageEvent) => void) | null = null
    onerror: ((event: ErrorEvent) => void) | null = null
    postMessage(request: RuntimeWorkerRequest) {
      requests.set(workerProcessState(request.runtimeProcess!).pid, request)
      claimBootstrap(request.runtimeProcess)
    }
    terminate() {}
  }
  cleanups.push(swapGlobalWorker(FakeWorker))
  const extend = (pid: number, handle: ProcessHandle): ProcessHandle => {
    const stop = options.stop
    if (!stop) return handle
    return {
      ...handle,
      terminate: () => Promise.all([handle.terminate(), stop(pid)]).then(() => {}),
    }
  }
  const broker: BrowserProcessBroker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations: testReservations(),
    identities,
    table: new ProcessTable(identities),
    registry,
    onError: options.onError,
    filesystem: spawnableFilesystem({
      connect(identity) {
        const { client, server } = connectTestVfsPair(identity)
        ports.push(client.port, server.port)
        return client
      },
      revoke: revokeVfsIdentity,
      reap: revokeVfsIdentity,
      async quiesce() {},
    }),
    async launch(context) {
      const handle = await broker.launchWorker(context, {
        worker: "https://example.test/fixture-worker.js",
        request: { module: context.module, args: context.request.argv, env: context.request.env },
      })
      return extend(context.pid, handle)
    },
  })
  cleanups.push(() => {
    for (const port of ports) port.close()
  })
  /** The launched image `pid`'s own client, on the owner channel its bootstrap carried. */
  async function client(pid: number) {
    await until(() => requests.has(pid))
    return new WorkerProcessClient({
      transport: broker.transportFor(pid)!,
      descriptors: new DescriptorTable(),
      codec: unusedCodec,
      postMessage: () => {},
      ...mainImageOwner(requests.get(pid)!.processOwner),
    })
  }
  return { broker, identities, client }
}
/** The reason `spawned` was refused, or undefined if it succeeded; handled at once. */
const refusal = (spawned: Promise<number>): Promise<unknown> =>
  spawned.then(
    () => undefined,
    (reason: unknown) => reason,
  )
const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
const spec = (owned = false, job = 0): SpawnRequest => ({
  executable: "fixture",
  argv: [],
  env: {},
  cwd: "/",
  job,
  fds: [],
  ...(owned ? { jobLifetime: "caller-fatal" } : {}),
})
/** A supervisor whose children the process owner admits, under one directory root. */
function fixture(options: Partial<Omit<SupervisorOptions, "table">> = {}) {
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module, adapter: "fixture" })
  const owned = ownedSupervisor({
    registry,
    launch: () => ({ terminate() {} }),
    ...options,
  })
  cleanups.push(() => owned.dispose())
  return owned
}
test("fatal caller closes only explicitly owned independent jobs and nested owned descendants", async () => {
  const { supervisor: s, root, spawn, transport } = fixture()
  const owner = await spawn(spec())
  const child = await spawn(spec(true), owner)
  const job = s.jobOf(child)
  const grandchild = await spawn(spec(false, job), child)
  const nested = await spawn(spec(true), child)
  const detached = await spawn(spec(), owner)
  const background = await spawn(spec(false, -1), owner)
  const sibling = await spawn(spec())
  // The owner's caller-fatal jobs close before its revocation hooks run: when they run, each owned
  // descendant's shared outcome is already claimed, and a spawn from it is refused.
  const outcomesAtRevocation: (ProcessExit | null)[] = []
  const lateSpawns: Promise<unknown>[] = []
  s.registerRevocation(owner, () => {
    for (const pid of [nested, grandchild])
      outcomesAtRevocation.push(readOutcome(workerProcessState(transport(pid)).signals.outcome))
    lateSpawns.push(refusal(spawn(spec(), nested)), refusal(spawn(spec(), grandchild)))
  })
  s.kill(owner, 9)
  await s.waitForExit(root, owner)
  expect(outcomesAtRevocation).toMatchObject([
    { kind: "signaled", code: Signal.SIGKILL },
    { kind: "signaled", code: Signal.SIGKILL },
  ])
  expect(lateSpawns.length).toBe(2)
  for (const late of lateSpawns) {
    const error = await late
    expect(error).toBeInstanceOf(ProcessError)
    expect((error as ProcessError).errno).toBe(ProcessErrno.SRCH)
  }
  expect(s.get(child)).toBeUndefined()
  expect(s.get(grandchild)).toBeUndefined()
  expect(s.get(nested)).toBeUndefined()
  expect(s.job(job)).toBeUndefined()
  for (const pid of [detached, background, sibling])
    expect(readOutcome(s.get(pid)!.outcome)).toBeNull()
})
test("owner completion waits for sparse inherited FD release, filesystem fence and asynchronous physical stop", async () => {
  const fence = Promise.withResolvers<void>()
  const stop = Promise.withResolvers<void>()
  let child = 0,
    stopped = false,
    released = false
  const {
    supervisor: s,
    root,
    spawn,
  } = fixture({
    quiesce: (pid) => (pid === child ? fence.promise : undefined),
    launch: () => ({
      terminate() {
        stopped = true
        return stop.promise
      },
    }),
  })
  cleanups.push(() => {
    fence.resolve()
    stop.resolve()
  })
  const owner = await spawn(spec())
  const descriptors = s.get(owner)!.image.descriptors
  const fd = descriptors.open({ kind: "directory", handle: 1 }, 0n, 0n, () => {
    released = true
  })
  child = await spawn(spec(true), owner)
  // Admission installs inherited bindings in the child's page-side table; install this one the
  // same way, at a sparse descriptor number.
  const inherited = descriptors.get(fd)!
  s.get(child)!.image.descriptors.addAt(1000000, inherited.description, inherited)
  await s.start(child)
  s.kill(owner, 9)
  expect(s.get(owner)?.result).toBeNull()
  expect(s.get(owner)?.image.descriptors.get(fd)).toBeUndefined()
  await turn()
  expect(released).toBe(true)
  expect(stopped).toBe(false)
  fence.resolve()
  await turn()
  expect(stopped).toBe(true)
  expect(s.get(owner)?.result).toBeNull()
  stop.resolve()
  await s.waitForExit(root, owner)
  expect(s.get(child)).toBeUndefined()
})
test("physical stop failure stays unconfirmed instead of releasing owner cleanup", async () => {
  const errors: unknown[] = []
  const failure = new Error("stop failed")
  const { supervisor: s, spawn } = fixture({
    launch: () => ({
      terminate() {
        return Promise.reject(failure)
      },
    }),
    onError: (error) => errors.push(error),
  })
  const owner = await spawn(spec())
  const child = await spawn(spec(true), owner)
  await s.start(child)
  s.kill(owner, 9)
  await turn()
  expect(s.get(owner)?.result).toBeNull()
  expect(errors).toContain(failure)
  expect(s.job(s.jobOf(child))).toBeDefined()
})
test("lifetime validation preserves omission and rejects unknown or positive-join selections", () => {
  expect(checkedJobLifetime(0, undefined)).toBe("independent")
  expect(checkedJobLifetime(-1, "caller-fatal")).toBe("caller-fatal")
  for (const value of [true, null, "unknown"]) expect(() => checkedJobLifetime(0, value)).toThrow()
  expect(() => checkedJobLifetime(5, "independent")).toThrow()
  expect(() => checkedJobLifetime(5, "caller-fatal")).toThrow()
})
test("CLEANUP wait preserves pending handled signals and validates output before collecting", async () => {
  const { supervisor: s, root, spawn } = fixture()
  const pid = await spawn(spec(true))
  s.exit(pid, 23)
  await turn()
  const signals = s.get(root)!
  const memory = new WebAssembly.Memory({ initial: 1 })
  const wake = new Int32Array(new SharedArrayBuffer(4))
  const abi = new ProcessABI({
    processIdentity: s.get(root)!.processIdentity,
    memory,
    fs: testFilesystem(),
    descriptors: signals.image.descriptors,
    service: s,
    pid: root,
    signals,
    wake,
  })
  expect(abi.imports.signal!(15, 2)).toBe(0)
  requestSignal(signals, 15)
  const job = s.jobOf(pid)
  expect(abi.imports.wait_job!(job, 2, 65532)).toBe(-21)
  expect(s.job(job)).toBeDefined()
  expect(abi.imports.wait_job!(job, 2, 64)).toBe(0)
  expect(new DataView(memory.buffer).getInt32(68, true)).toBe(23)
  expect(controlLoad(signals.signalState, 15) & SIGNAL_PENDING).toBe(SIGNAL_PENDING)
  expect(abi.imports.interrupted!()).toBe(15)
  expect(abi.imports.wait_job!(s.jobOf(root), 2, 64)).toBe(-28)
})

function sharedFixture(
  options: Partial<SupervisorOptions> = {},
  suppliedCodec?: WorkerDescriptorCodec,
  harness: Partial<OwnerHarnessOptions> = {},
) {
  const transport = createWorkerProcessTransport({ capacity: 16 })
  const rootState = workerProcessState(transport)
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module, adapter: "fixture" })
  const s = new ProcessSupervisor({ registry, launch: () => ({ terminate() {} }), ...options })
  s.createRoot({
    pid: rootState.pid,
    job: rootState.job,
    observation: transport,
    ...rootState.signals,
  })
  const messages: WorkerProcessMessage[] = []
  const codec = suppliedCodec ?? {
    export(): never {
      throw new Error("unexpected descriptor export")
    },
    import(): never {
      throw new Error("unexpected descriptor import")
    },
    discard() {},
  }
  const broker = new WorkerProcessBroker({ supervisor: async () => s, codec })
  broker.adoptRoot(transport)
  const owner = createOwnerHarness({ broker, root: transport, ...harness })
  cleanups.push(() => {
    owner.dispose()
    broker.dispose()
    s.dispose()
  })
  const client = (value: WorkerProcessTransport) => {
    const descriptors = new DescriptorTable()
    cleanups.push(() => descriptors.dispose())
    return new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport: value,
      descriptors,
      codec,
      postMessage: (m) => messages.push(structuredClone(m)),
      processOwner: owner.channel(value),
    })
  }
  let admitted = 0
  /** Wait for the next committed spawn, in commit order, to be admitted and started. */
  async function admit() {
    const pid = Array.from(owner.payloads.keys())[admitted++]
    if (pid === undefined) throw new Error("expected spawn")
    await owner.admitted(pid)
    await s.start(pid)
    return owner.transport(pid)
  }
  return { s, transport, broker, owner, client, root: client(transport), messages, admit }
}
async function sharedRetirementFixture() {
  const fence = Promise.withResolvers<void>()
  const physical = Promise.withResolvers<void>()
  let child = 0
  const f = sharedFixture({
    quiesce: (pid) => (pid === child ? fence.promise : undefined),
    launch: () => ({ terminate: () => physical.promise }),
  })
  cleanups.push(() => {
    fence.resolve()
    physical.resolve()
  })
  child = await publishHostSpawn(f.root, f.root.pid, spec(true))
  const transport = await f.admit()
  return { f, fence, physical, job: workerProcessState(transport).job }
}
test("shared fatal owner closes queued owned child and grandchild without blocking admission", async () => {
  const f = sharedFixture()
  const ownerPid = await publishHostSpawn(f.root, f.root.pid, spec())
  const owner = f.client(await f.admit())
  // Both launch payloads stay in flight until the owner has died.
  f.owner.hold()
  const childPid = await publishHostSpawn(owner, ownerPid, spec(true))
  const child = f.client(f.owner.transport(childPid))
  const grandchild = await publishHostSpawn(child, childPid, spec(false, child.job))
  f.root.kill(ownerPid, 9)
  const signal = f.messages.shift()!
  await f.broker.handle(signal, f.root.pid)
  expect(f.s.get(ownerPid)?.result).toBeNull()
  f.owner.deliver()
  await f.owner.admitted(childPid)
  await f.owner.admitted(grandchild)
  const result = await f.s.waitForExit(f.root.pid, ownerPid)
  expect(result).toMatchObject({ kind: "signaled", code: 9 })
  expect(f.s.get(childPid)).toBeUndefined()
  expect(f.s.get(grandchild)).toBeUndefined()
  expect(findDirectoryJob(f.transport.directory, child.job)).toBeUndefined()
})
test("shared owned closure retires active nested jobs while independent jobs survive", async () => {
  const stopped: number[] = []
  const f = sharedFixture({
    launch: (context) => ({
      terminate() {
        stopped.push(context.pid)
      },
    }),
  })
  const ownerPid = await publishHostSpawn(f.root, f.root.pid, spec())
  const owner = f.client(await f.admit())
  const childPid = await publishHostSpawn(owner, ownerPid, spec(true))
  const child = f.client(await f.admit())
  const grandchild = await publishHostSpawn(child, childPid, spec(false, child.job))
  await f.admit()
  const nested = await publishHostSpawn(child, childPid, spec(true))
  await f.admit()
  const detached = await publishHostSpawn(owner, ownerPid, spec())
  await f.admit()
  const background = await publishHostSpawn(owner, ownerPid, spec(false, -1))
  await f.admit()
  f.root.kill(ownerPid, 9)
  await f.broker.handle(f.messages.shift()!, f.root.pid)
  await f.s.waitForExit(f.root.pid, ownerPid)
  for (const pid of [childPid, grandchild, nested]) {
    expect(stopped).toContain(pid)
    expect(f.s.get(pid)).toBeUndefined()
  }
  for (const pid of [detached, background]) {
    expect(f.s.get(pid)?.state).toBe("running")
    expect(stopped).not.toContain(pid)
  }
})
test("owner fatal selection during export rolls back the unpublished owned reservation", async () => {
  let discarded = 0
  const codec: WorkerDescriptorCodec = {
    export() {
      f.root.kill(f.root.pid, 9)
      return {}
    },
    import: () => new OpenDescription({ kind: "directory", handle: 1 }),
    discard() {
      discarded++
    },
  }
  const f = sharedFixture({}, codec)
  const fd = f.root.options.descriptors.open({ kind: "directory", handle: 1 }, 0n, 0n)
  await expect(
    publishHostSpawn(f.root, f.root.pid, { ...spec(true), fds: [{ parent: fd, child: 17 }] }),
  ).rejects.toThrow()
  // The request describes descriptors without references, so there is nothing to discard,
  // and the owner refuses an exiting source before it reserves anything.
  expect(discarded).toBe(0)
  expect(f.owner.payloads.size).toBe(0)
  await f.broker.handle(f.messages.shift()!, f.root.pid)
  await f.s.waitForExit(0, f.root.pid)
  expect(Array.from(directoryGroups(f.transport.directory), (group) => group.id)).toEqual([
    f.root.job,
  ])
})
test("reentrant export cannot rewrite the captured job selector or lifetime", async () => {
  const request = spec(true)
  const codec: WorkerDescriptorCodec = {
    export() {
      request.job = -1
      request.jobLifetime = "independent"
      return {}
    },
    import: () => new OpenDescription({ kind: "directory", handle: 1 }),
    discard() {},
  }
  const f = sharedFixture({}, codec)
  const fd = f.root.options.descriptors.open({ kind: "directory", handle: 1 }, 0n, 0n)
  request.fds = [{ parent: fd, child: 17 }]
  const pid = await publishHostSpawn(f.root, f.root.pid, request)
  const notice = f.owner.payloads.get(pid)!
  expect(notice.request.job).toBe(0)
  expect(notice.request.jobLifetime).toBe("caller-fatal")
  await f.admit()
  expect(f.s.job(f.s.jobOf(pid))).toMatchObject({
    ownerPid: f.root.pid,
    foreground: true,
    jobLifetime: "caller-fatal",
  })
})
test("guest JSON cannot supply another process as lifetime owner", async () => {
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module, adapter: "fixture" })
  // The guest's blocking spawn waits on an owner thread, as in a Worker.
  const f = await threadedOwnedSupervisor({ registry, launch: () => ({ terminate() {} }) })
  cleanups.push(() => f.dispose())
  const s = f.supervisor,
    other = s.createRoot()
  const memory = new WebAssembly.Memory({ initial: 1 })
  const bytes = new TextEncoder().encode(
    JSON.stringify({ ...spec(true), ownerPid: other, parentPid: other }),
  )
  new Uint8Array(memory.buffer).set(bytes)
  const abi = new ProcessABI({
    processIdentity: f.client.processIdentity,
    memory,
    descriptors: f.descriptors,
    fs: testFilesystem(),
    service: f.client,
    wake: f.client.wake,
    pid: f.root,
    signals: f.client.signals,
  })
  const pid = abi.imports.spawn!(0, bytes.length)
  expect(pid).toBeGreaterThan(0)
  await f.owner.admitted(pid)
  expect(s.job(s.jobOf(pid))?.ownerPid).toBe(f.root)
})
test("late acquired handles keep physical retirement pending after ordinary process collection", async () => {
  const handle = Promise.withResolvers<{ terminate(): Promise<void> }>()
  const stop = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const {
    supervisor: s,
    root,
    spawn,
  } = fixture({
    launch() {
      entered.resolve()
      return handle.promise
    },
  })
  cleanups.push(() => {
    handle.resolve({ terminate: () => stop.promise })
    stop.resolve()
  })
  const pid = await spawn(spec(true))
  const starting = s.start(pid)
  await entered.promise
  const job = s.jobOf(pid)
  s.kill(pid, 9)
  await s.waitForExit(root, pid)
  s.reap(root, pid)
  expect(s.jobCleanupReady(root, job)).toBe(false)
  handle.resolve({ terminate: () => stop.promise })
  await starting
  expect(s.jobCleanupReady(root, job)).toBe(false)
  stop.resolve()
  await turn()
  expect(s.jobCleanupReady(root, job)).toBe(true)
  expect(s.waitJob(root, job)).toMatchObject({ kind: "signaled", code: 9 })
})
test("CLEANUP waits on a notification despite handled TERM, but fatal outcome unwinds", async () => {
  const { supervisor: s, root, spawn } = fixture()
  const signals = s.get(root)!
  const pid = await spawn(spec(true))
  const memory = new WebAssembly.Memory({ initial: 1 })
  const wake = new Int32Array(new SharedArrayBuffer(4))
  let waits = 0
  const abi = new ProcessABI({
    processIdentity: s.get(root)!.processIdentity,
    memory,
    fs: testFilesystem(),
    descriptors: signals.image.descriptors,
    service: s,
    pid: root,
    signals,
    wake,
    wait(ms) {
      expect(ms).toBe(Infinity)
      waits++
      s.kill(root, 9)
    },
  })
  abi.imports.signal!(15, 2)
  requestSignal(signals, 15)
  expect(() => abi.imports.wait_job!(s.jobOf(pid), 2, 64)).toThrow(ProcessSignalExit)
  expect(waits).toBe(1)
  expect(controlLoad(signals.signalState, 15) & SIGNAL_PENDING).toBe(SIGNAL_PENDING)
})
test("CLEANUP rejects unsupported notification routes, foreign jobs and repeated collection", async () => {
  const { supervisor: s, root, spawn } = fixture()
  const pid = await spawn(spec())
  const job = s.jobOf(pid)
  s.exit(pid, 0)
  await turn()
  const memory = new WebAssembly.Memory({ initial: 1 })
  const signals = s.get(root)!
  const options = {
    processIdentity: signals.processIdentity,
    memory,
    fs: testFilesystem(),
    descriptors: signals.image.descriptors,
    service: s,
    pid: root,
    signals,
  }
  expect(new ProcessABI(options).imports.wait_job!(job, 2, 0)).toBe(-58)
  const wake = new Int32Array(new SharedArrayBuffer(4))
  const other = s.createRoot()
  const stranger = new ProcessABI({
    ...options,
    processIdentity: s.get(other)!.processIdentity,
    pid: other,
    signals: s.get(other)!,
    wake,
  })
  expect(stranger.imports.wait_job!(job, 2, 0)).toBe(-63)
  const abi = new ProcessABI({ ...options, wake })
  expect(abi.imports.wait_job!(9999, 2, 0)).toBe(-71)
  expect(abi.imports.wait_job!(job, 2, 0)).toBe(0)
  expect(abi.imports.wait_job!(job, 2, 0)).toBe(-12)
})
test("external roots cannot promise physical retirement or enter caller-fatal jobs", async () => {
  const { supervisor: s, root, spawn } = fixture()
  const child = await spawn(spec(true))
  expect(() => s.createRoot({ job: s.jobOf(child) })).toThrow(/external roots/)
  const independent = await spawn(spec())
  const job = s.jobOf(independent)
  const external = s.createRoot({ job })
  s.exit(independent, 0)
  s.exit(external, 0)
  await turn()
  expect(() => s.jobCleanupReady(root, job)).toThrow(/external root/)
  expect(s.waitJob(root, job)).toMatchObject({ kind: "exited", code: 0 })
})
// The shared broker publishes a job's retirement status from ProcessError.errno, so the first
// failed stop must keep errno 29 even when an external root joins the job after it.
test("a failed stop keeps its errno and cause ahead of a later external root", async () => {
  const failure = new Error("worker refused termination")
  const {
    supervisor: s,
    root,
    spawn,
  } = fixture({
    launch: () => ({
      terminate() {
        throw failure
      },
    }),
    onError: () => {},
  })
  const child = await spawn(spec())
  const job = s.jobOf(child)
  await s.start(child)
  const external = s.createRoot({ job })
  s.exit(child, 0)
  s.exit(external, 0)
  await turn()
  await turn()
  let thrown: unknown
  try {
    s.jobCleanupReady(root, job)
  } catch (error) {
    thrown = error
  }
  expect(thrown).toMatchObject({ errno: 29, message: "process physical retirement failed" })
  expect((thrown as Error).cause).toBe(failure)
})
test("CLEANUP reacquires growing guest memory before consuming the job", async () => {
  const { supervisor: s, root, spawn } = fixture()
  const pid = await spawn(spec())
  const job = s.jobOf(pid)
  s.exit(pid, 23)
  await turn()
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 2 })
  let views = 0
  const abi = new ProcessABI({
    processIdentity: s.get(root)!.processIdentity,
    memory: () => {
      if (++views === 2) memory.grow(1)
      return memory
    },
    fs: testFilesystem(),
    descriptors: s.get(root)!.image.descriptors,
    service: s,
    pid: root,
    signals: s.get(root)!,
    wake: new Int32Array(new SharedArrayBuffer(4)),
  })
  expect(abi.imports.wait_job!(job, 2, 64)).toBe(0)
  expect(memory.buffer.byteLength).toBe(131072)
  expect(new DataView(memory.buffer).getInt32(68, true)).toBe(23)
})
test("shared CLEANUP reports physical-retirement error without collecting the job", async () => {
  const failure = new Error("physical stop refused")
  const f = sharedFixture({
    launch: () => ({ terminate: () => Promise.reject(failure) }),
    onError() {},
  })
  const pid = await publishHostSpawn(f.root, f.root.pid, spec())
  const transport = await f.admit()
  const job = workerProcessState(transport).job
  f.root.kill(pid, 9)
  await f.broker.handle(f.messages.shift()!, f.root.pid)
  await turn()
  const abi = new ProcessABI({
    processIdentity: f.root.processIdentity,
    memory: new WebAssembly.Memory({ initial: 1 }),
    fs: testFilesystem(),
    descriptors: f.root.options.descriptors,
    service: f.root,
    pid: f.root.pid,
    signals: f.root.signals,
    wake: f.root.wake,
  })
  expect(abi.imports.wait_job!(job, 2, 0)).toBe(-29)
  expect(findDirectoryJob(f.transport.directory, job)).toBeDefined()
  expect(f.root.jobEmpty(f.root.pid, job)).toBe(true)
})
test("a failed filesystem fence reports an error but never confirms or physically stops the child", async () => {
  const failure = new Error("fence refused")
  const errors: unknown[] = []
  let child = 0,
    stopped = false
  const {
    supervisor: s,
    root,
    spawn,
  } = fixture({
    quiesce: (pid) => (pid === child ? Promise.reject(failure) : undefined),
    launch: () => ({
      terminate() {
        stopped = true
      },
    }),
    onError: (error) => errors.push(error),
  })
  child = await spawn(spec(true))
  const job = s.jobOf(child)
  await s.start(child)
  s.exit(child, 0)
  await turn()
  const abi = new ProcessABI({
    processIdentity: s.get(root)!.processIdentity,
    memory: new WebAssembly.Memory({ initial: 1 }),
    fs: testFilesystem(),
    descriptors: s.get(root)!.image.descriptors,
    service: s,
    pid: root,
    signals: s.get(root)!,
    wake: new Int32Array(new SharedArrayBuffer(4)),
  })
  expect(abi.imports.wait_job!(job, 2, 0)).toBe(-29)
  expect(abi.imports.wait_job!(job, 1, 0)).toBe(-6)
  expect(s.get(child)?.result).toBeNull()
  expect(stopped).toBe(false)
  expect(errors).toContain(failure)
})
test("a real filesystem section fences owner cleanup before physical retirement", async () => {
  const identity = createTestVfsIdentity()
  const section = new FilesystemSection(identity)
  let child = 0,
    stopped = false
  const {
    supervisor: s,
    root,
    spawn,
  } = fixture({
    quiesce: (pid) => (pid === child ? waitForVfsQuiescence(identity) : undefined),
    launch: () => ({
      terminate() {
        expect(Atomics.load(new Int32Array(identity.sections), 0)).toBe(0)
        stopped = true
      },
    }),
  })
  const owner = await spawn(spec())
  child = await spawn(spec(true), owner)
  await s.start(child)
  section.enter()
  cleanups.push(() => {
    section.exit()
  })
  s.registerRevocation(child, () => revokeVfsIdentity(identity))
  s.kill(owner, 9)
  expect(stopped).toBe(false)
  expect(s.get(owner)?.result).toBeNull()
  section.exit()
  cleanups.pop()
  await s.waitForExit(root, owner)
  expect(stopped).toBe(true)
})

function cleanupWorker(f: ReturnType<typeof sharedFixture>, job: number) {
  const ready = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<{
    kind: string
    signal?: number
    result?: number
    pending?: number
    first?: number
    second?: number
    outcome?: number[]
  }>()
  const notices: Promise<void>[] = []
  const worker = new Worker(new URL("./fixtures/owned-job-wait-worker.ts", import.meta.url), {
    workerData: { transport: f.transport, job },
  })
  cleanups.push(async () => {
    await worker.terminate()
  })
  void finished.promise.catch(() => {})
  worker.on("error", (error) => {
    ready.reject(error)
    finished.reject(error)
  })
  worker.on("message", (message: WorkerProcessMessage | { kind: string }) => {
    if ("type" in message) {
      notices.push(f.broker.handle(message, f.root.pid))
      return
    }
    if (message.kind === "waiting") ready.resolve()
    else finished.resolve(message)
  })
  return { ready: ready.promise, finished: finished.promise, notices }
}
test("shared owned cleanup stops a child holding a real inherited file only after its section fence", async () => {
  const filesystemCleanups: (() => void | Promise<void>)[] = []
  cleanups.push(async () => {
    while (filesystemCleanups.length) await filesystemCleanups.pop()!()
  })
  const fs = await filesystemFileFixture(filesystemCleanups)
  const identity = createProcessVfsIdentity(fs.client.connection)
  cleanups.push(() => {
    revokeVfsIdentity(identity)
    reapVfsIdentity(identity)
  })
  const exporter = createFilesystemDescriptorCodec(fs.client)
  const importer = createFilesystemDescriptorCodec(identity)
  const codec: WorkerDescriptorCodec = {
    export: exporter.export,
    import: importer.import,
    discard: exporter.discard,
  }
  // The owner's SPAWN_FDS: each clone gets a fresh number in the child's kernel table.
  const cloned: number[][] = []
  const kernel = {
    async spawnFds(_parent: number, _child: number, fds: readonly number[]) {
      cloned.push(fds.slice())
      return fds.map((fd) => fd + 100)
    },
    async exitProcess() {},
  }
  const section = new FilesystemSection(identity)
  let child = 0,
    stopped = false
  const f = sharedFixture(
    {
      quiesce: (pid) => (pid === child ? waitForVfsQuiescence(identity) : undefined),
      launch(context) {
        context.registerRevocation(() => revokeVfsIdentity(identity))
        return {
          terminate() {
            expect(Atomics.load(new Int32Array(identity.sections), 0)).toBe(0)
            stopped = true
          },
        }
      },
    },
    codec,
    { kernel },
  )
  const fd = f.root.options.descriptors.open(
    { kind: "file", handle: fs.handle, append: false },
    127n,
    0n,
    () => fs.client.release(fs.handle),
  )
  child = await publishHostSpawn(f.root, f.root.pid, {
    ...spec(true),
    fds: [{ parent: fd, child: 1000000 }],
  })
  const token = f.owner.transport(child).resources[0]
  if (!isFilesystemKernelFdToken(token)) throw new Error("expected a kernel fd description")
  // The child holds the owner's clone, not the parent's fd.
  expect(cloned).toEqual([[token.kernelFd - 100]])
  f.root.options.descriptors.close(fd)
  await f.admit()
  expect(f.s.get(child)?.image.descriptors.get(1000000)?.resource.kind).toBe("file")
  section.enter()
  cleanups.push(() => section.exit())
  f.root.kill(f.root.pid, 9)
  await f.broker.handle(f.messages.shift()!, f.root.pid)
  expect(f.s.get(f.root.pid)?.result).toBeNull()
  expect(stopped).toBe(false)
  section.exit()
  cleanups.pop()
  await f.s.waitForExit(0, f.root.pid)
  expect(stopped).toBe(true)
  expect(await fs.page.readFile("/file")).toEqual(new TextEncoder().encode("abcdef"))
})
test("global shutdown retains shared owned dependencies until fences and physical stops settle", async () => {
  const { f, fence, physical, job } = await sharedRetirementFixture()
  const done = f.s.waitForExit(0, f.root.pid)
  f.broker.dispose()
  f.s.dispose()
  expect(f.s.get(f.root.pid)?.result).toBeNull()
  fence.resolve()
  await turn()
  expect(f.s.get(f.root.pid)?.result).toBeNull()
  physical.resolve()
  expect(await done).toMatchObject({ kind: "signaled", code: 9 })
  await turn()
  expect(findDirectoryJob(f.transport.directory, job)).toBeUndefined()
  expect(Array.from(f.s.table.values())).toEqual([])
})
test("browser global shutdown joins failed-launch controller stops and parent handles without a cleanup cycle", async () => {
  const registry = new ExecutableRegistry()
  registry.register("owner", { module, adapter: "fixture" })
  // The page starts the child as it admits it; the rejection waits for its controller.
  const registered = Promise.withResolvers<void>()
  registry.register("reject", {
    adapter: "fixture",
    module: () =>
      registered.promise.then(() => {
        throw new Error("module rejected")
      }),
  })
  const fence = Promise.withResolvers<void>()
  const childStop = Promise.withResolvers<void>()
  const ownerStop = Promise.withResolvers<void>()
  let parentStopping = false,
    childStopping = false,
    owner = 0
  const reports: unknown[] = []
  const { broker, identities, client } = workerLaunchBroker(registry, {
    onError: (error) => reports.push(error),
    stop(pid) {
      if (pid !== owner) return
      parentStopping = true
      return ownerStop.promise
    },
  })
  cleanups.push(async () => {
    fence.resolve()
    childStop.resolve()
    ownerStop.resolve()
    await broker.dispose()
  })
  const root = await brokerRoot(broker, identities)
  const s = await broker.ready()
  // A launched parent: its adapter handle is the parent handle global shutdown joins.
  owner = await root.spawn({ ...spec(), executable: "owner" })
  const parent = await client(owner)
  const child = await publishHostSpawn(parent, owner, { ...spec(true), executable: "reject" })
  await broker.admitted(child)
  broker.registerController(child, {
    quiesce: () => fence.promise,
    stop() {
      childStopping = true
      return childStop.promise
    },
  })
  registered.resolve()
  await s.start(child)
  const done = s.waitForExit(root.pid, owner)
  let disposed = false
  const disposal = broker.dispose().then(() => {
    disposed = true
  })
  expect(parentStopping).toBe(false)
  fence.resolve()
  await until(() => parentStopping)
  expect(childStopping).toBe(true)
  expect(s.get(owner)?.result).toBeNull()
  childStop.resolve()
  await turn()
  expect(disposed).toBe(false)
  ownerStop.resolve()
  await disposal
  expect(await done).toMatchObject({ kind: "signaled", code: 9 })
  expect(reports).toMatchObject([{ message: "module rejected" }])
})
for (const fatal of [false, true])
  test(`actual blocked worker CLEANUP is notified by retirement and preserves fatal/handled signals (fatal=${fatal})`, async () => {
    const { f, fence, physical, job } = await sharedRetirementFixture()
    await f.root.killJobAsync(job, 9)
    f.broker.pump()
    setSignalDisposition(f.root.signals.signalState, 15, 2, f.root.signals.interrupt)
    requestSignal(f.root.signals, 15)
    const worker = cleanupWorker(f, job)
    await worker.ready
    requestSignal(f.root.signals, 15)
    if (fatal) {
      f.root.kill(f.root.pid, 9)
      await f.broker.handle(f.messages.shift()!, f.root.pid)
      expect(await worker.finished).toMatchObject({ kind: "fatal", signal: 9 })
      expect(f.s.get(f.root.pid)?.result).toBeNull()
    }
    fence.resolve()
    await turn()
    if (!fatal) expect(f.root.jobCleanupReady(f.root.pid, job)).toBe(false)
    physical.resolve()
    if (fatal) await f.s.waitForExit(0, f.root.pid)
    else
      expect(await worker.finished).toMatchObject({
        kind: "complete",
        result: 0,
        pending: SIGNAL_PENDING,
        first: 15,
        second: 0,
        outcome: [1, 9],
      })
    await Promise.all(worker.notices)
    expect(f.s.job(job)).toBeUndefined()
  })

function adoptedShellRoot(fatal: boolean) {
  const identities = new ProcessIdentityAllocator()
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module, adapter: "fixture" })
  const stopped: string[] = []
  const children = new Map<number, Worker>()
  const broker = new BrowserProcessBroker({
    reservations: testReservations(),
    identities,
    table: new ProcessTable(identities),
    registry,
    onError() {},
    filesystem: spawnableFilesystem({
      connect(): never {
        throw new Error("unused")
      },
      revoke() {},
      reap() {},
      async quiesce() {},
    }),
    launch(context) {
      const child = new Worker("Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);", {
        eval: true,
      })
      children.set(context.pid, child)
      return {
        async terminate() {
          await child.terminate()
          stopped.push(`child ${context.pid}`)
        },
      }
    },
  })
  const transport = createWorkerProcessTransport({
    pid: identities.pid(),
    job: identities.job(),
    identity: identities.buffer,
  })
  transport.data = { filesystem: createTestVfsIdentity() }
  const rootPid = workerProcessState(transport).pid
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const events: { kind: string; [key: string]: unknown }[] = []
  let arrived: (() => void) | undefined
  const notices: Promise<void>[] = []
  let worker: Worker | undefined
  /** Run the root's guest Worker; it needs the adopted root's process-owner channel. */
  function start() {
    const processOwner = broker.processOwner(rootPid)
    worker = new Worker(new URL("./fixtures/owned-job-root-worker.ts", import.meta.url), {
      workerData: { transport, processOwner, gate, fatal },
      transferList: [
        processOwner.attachments as never,
        ...(processOwner.kick ? [processOwner.kick as never] : []),
      ],
    })
    worker.on("message", (message: WorkerProcessMessage | { kind: string }) => {
      if ("type" in message) notices.push(broker.runtimeMessage(message, rootPid))
      else events.push(message)
      arrived?.()
    })
    worker.on("error", (error) => events.push({ kind: "error", error }))
  }
  cleanups.push(async () => {
    Atomics.store(gate, 0, 1)
    Atomics.notify(gate, 0)
    await worker?.terminate()
    for (const child of children.values()) await child.terminate()
    await broker.dispose()
  })
  async function next(kind: string) {
    for (;;) {
      const index = events.findIndex((event) => event.kind === kind || event.kind === "error")
      if (index >= 0) return events.splice(index, 1)[0]!
      await new Promise<void>((resolve) => (arrived = resolve))
    }
  }
  return { broker, transport, rootPid, gate, stopped, next, notices, start }
}
for (const fatal of [false, true])
  test(`adopted shell root keeps handled TERM through owned-job CLEANUP and real worker retirement (fatal=${fatal})`, async () => {
    const shell = adoptedShellRoot(fatal)
    await shell.broker.adoptRuntimeRoot(shell.transport, { memory: [], stop() {} })
    shell.start()
    const spawned = (await shell.next("spawned")) as {
      kind: string
      owned: number
      job: number
      detached: number
    }
    await Promise.all([
      shell.broker.admitted(spawned.owned),
      shell.broker.admitted(spawned.detached),
    ])
    const s = await shell.broker.ready()
    await Promise.all([s.start(spawned.owned), s.start(spawned.detached)])
    expect(s.job(spawned.job)?.jobLifetime).toBe("caller-fatal")
    await shell.broker.kill(shell.rootPid, 15)
    Atomics.store(shell.gate, 0, 1)
    Atomics.notify(shell.gate, 0)
    await shell.next("waiting")
    await shell.broker.kill(shell.rootPid, 15)
    if (fatal) {
      await shell.broker.kill(shell.rootPid, 9)
      expect(await shell.next("fatal")).toMatchObject({ signal: 9 })
      await s.waitForExit(0, shell.rootPid)
      expect(shell.stopped).toEqual([`child ${spawned.owned}`])
    } else {
      expect(await shell.next("complete")).toMatchObject({
        result: 0,
        pending: SIGNAL_PENDING,
        first: 15,
        second: 0,
        outcome: [1, 9],
      })
      expect(shell.stopped).toEqual([`child ${spawned.owned}`])
    }
    await Promise.all(shell.notices)
    expect(s.job(spawned.job)).toBeUndefined()
    expect(findDirectoryJob(shell.transport.directory, spawned.job)).toBeUndefined()
    expect(s.get(spawned.detached)?.result).toBeNull()
  })
test("a legacy job reap keeps the late child handle in its fatal owner's cleanup barrier", async () => {
  const handle = Promise.withResolvers<{ terminate(): void }>()
  const entered = Promise.withResolvers<void>()
  let terminated = false
  const {
    supervisor: s,
    root,
    spawn,
  } = fixture({
    launch() {
      entered.resolve()
      return handle.promise
    },
  })
  cleanups.push(() => handle.resolve({ terminate() {} }))
  const owner = await spawn(spec())
  const child = await spawn(spec(true), owner)
  const job = s.jobOf(child)
  const starting = s.start(child)
  await entered.promise
  s.kill(child, 9)
  await s.waitForExit(owner, child)
  expect(s.waitJob(owner, job)).toMatchObject({ kind: "signaled", code: 9 })
  s.kill(owner, 9)
  await turn()
  expect(s.get(owner)?.result).toBeNull()
  handle.resolve({
    terminate() {
      terminated = true
    },
  })
  expect(await s.waitForExit(root, owner)).toMatchObject({ kind: "signaled", code: 9 })
  expect(terminated).toBe(true)
  await starting
})
test("a shared legacy job collection keeps the late child handle in its fatal owner's barrier", async () => {
  const handle = Promise.withResolvers<{ terminate(): void }>()
  const entered = Promise.withResolvers<void>()
  let terminated = false
  const f = sharedFixture({
    launch() {
      entered.resolve()
      return handle.promise
    },
  })
  cleanups.push(() => handle.resolve({ terminate() {} }))
  const child = await publishHostSpawn(f.root, f.root.pid, spec(true))
  await f.owner.admitted(child)
  const job = workerProcessState(f.owner.transport(child)).job
  const starting = f.s.start(child)
  await entered.promise
  f.root.kill(child, 9)
  await f.broker.handle(f.messages.shift()!, f.root.pid)
  await f.s.waitForExit(f.root.pid, child)
  expect(f.root.waitJob(f.root.pid, job)).toMatchObject({ kind: "signaled", code: 9 })
  while (f.messages.length) await f.broker.handle(f.messages.shift()!, f.root.pid)
  expect(f.s.job(job)).toBeUndefined()
  f.root.kill(f.root.pid, 9)
  await f.broker.handle(f.messages.shift()!, f.root.pid)
  await turn()
  expect(f.s.get(f.root.pid)?.result).toBeNull()
  handle.resolve({
    terminate() {
      terminated = true
    },
  })
  expect(await f.s.waitForExit(0, f.root.pid)).toMatchObject({ kind: "signaled", code: 9 })
  expect(terminated).toBe(true)
  await starting
})

/** complete: the other worker's wait claims and frees the job at once. claimed: it has
 * published its consuming claim (pending -1) but frees the header only on a later turn. */
type Collection = "complete" | "claimed"
function claimDirectoryJob(directory: SharedArrayBuffer, pending: BigInt64Array, job: number) {
  const empty = packedControl(job, 0)
  if (Atomics.compareExchange(pending, 0, empty, packedControl(job, -1)) !== empty)
    throw new Error("test claim lost its job")
  setTimeout(() => helpDirectoryJobs(directory), 0)
}
/** Another worker's consuming wait can land between any two host reads of a job header.
 * This collects the job just before the host's k-th checked read of that header, counting
 * only reads made once the job is collectable. */
function collectBeforeHeaderCheck(
  directory: SharedArrayBuffer,
  job: number,
  k: number,
  collection: Collection,
) {
  const header = findDirectoryJob(directory, job)!
  const { byteOffset } = header.outcome.validity
  const pending = new BigInt64Array(directory, byteOffset + 4 * 8, 1)
  const injection = { seen: 0, collected: false, restore() {} }
  let busy = false
  const before = (validity: CellValidity | undefined) => {
    if (busy || injection.collected || validity?.buffer !== directory) return
    if (validity.byteOffset !== byteOffset || validity.id !== job) return
    if (Atomics.load(pending, 0) !== packedControl(job, 0)) return
    if (++injection.seen !== k) return
    busy = true
    try {
      if (collection === "complete") collectDirectoryJob(directory, header.slot, job)
      else claimDirectoryJob(directory, pending, job)
      injection.collected = true
    } finally {
      busy = false
    }
  }
  const taggedValid = TaggedCells.prototype.valid
  const outcomeValid = OutcomeCell.prototype.valid
  const tagged = spyOn(TaggedCells.prototype, "valid").mockImplementation(function (
    this: TaggedCells,
  ) {
    before(this.validity)
    return taggedValid.call(this)
  })
  const outcome = spyOn(OutcomeCell.prototype, "valid").mockImplementation(function (
    this: OutcomeCell,
  ) {
    before(this.validity)
    return outcomeValid.call(this)
  })
  injection.restore = () => {
    tagged.mockRestore()
    outcome.mockRestore()
  }
  cleanups.push(() => injection.restore())
  return injection
}
/** Generous hang cap only: a failed closure would otherwise leave the owner unretired. */
function hangCap<T>(work: Promise<T>, errors: readonly unknown[] = []): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const cap = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const reported = errors.map((error) => (error as Error).stack ?? String(error))
      reject(new Error(["owned closure hung; reported:"].concat(reported).join("\n")))
    }, 2_000)
  })
  return Promise.race([work, cap]).finally(() => clearTimeout(timer))
}
/** running: the owned child is alive when its owner dies. exited: the job is already empty,
 * so it is collectable while the owner's exit lists its owned jobs. queued: the child's
 * spawn notice reaches the host only after the owner died. */
type OwnedChildState = "running" | "exited" | "queued"
async function closeOwnedJobWithCollection(
  k: number,
  state: OwnedChildState,
  collection: Collection,
) {
  const errors: unknown[] = []
  const f = sharedFixture({ onError: (error) => errors.push(error) })
  const ownerPid = await publishHostSpawn(f.root, f.root.pid, spec())
  const owner = f.client(await f.admit())
  if (state === "queued") f.owner.hold()
  const childPid = await publishHostSpawn(owner, ownerPid, spec(true))
  const notice = f.owner.payloads.get(childPid)!
  const job = workerProcessState(notice.transport).job
  if (state !== "queued") {
    await f.owner.admitted(childPid)
    await f.s.start(childPid)
  }
  if (state === "exited") {
    f.client(notice.transport as WorkerProcessTransport).exit({ kind: "exited", code: 0 })
    while (f.messages.length) await f.broker.handle(f.messages.shift()!)
    await hangCap(f.s.waitForExit(ownerPid, childPid), errors)
  }
  const injection = collectBeforeHeaderCheck(f.transport.directory, job, k, collection)
  f.root.kill(ownerPid, 9)
  await f.broker.handle(f.messages.shift()!, f.root.pid)
  if (state === "queued") {
    f.owner.deliver()
    await f.owner.admitted(childPid)
  }
  const result = await hangCap(f.s.waitForExit(f.root.pid, ownerPid), errors).finally(() =>
    injection.restore(),
  )
  return { f, errors, result, injection, ownerPid, childPid, job }
}
const closureCases = (["running", "exited", "queued"] as const).flatMap((state) =>
  (["complete", "claimed"] as const).map((collection) => [state, collection] as const),
)
test.each(closureCases)(
  "owned closure retires cleanly when another worker collects its job at any header read (child %s, %s collection)",
  async (state, collection) => {
    const dry = await closeOwnedJobWithCollection(Infinity, state, collection)
    expect(dry.errors).toEqual([])
    expect(dry.injection.seen).toBeGreaterThan(0)
    for (let k = 1; k <= dry.injection.seen; k++) await expectCleanClosure(k, state, collection)
  },
  30_000,
)
async function expectCleanClosure(k: number, state: OwnedChildState, collection: Collection) {
  const run = await closeOwnedJobWithCollection(k, state, collection)
  expect({ k, collected: run.injection.collected, errors: run.errors }).toEqual({
    k,
    collected: true,
    errors: [],
  })
  expect(run.result).toMatchObject({ kind: "signaled", code: 9 })
  expect(run.f.s.get(run.ownerPid)?.retirement?.kind).not.toBe("failed")
  expect(run.f.s.get(run.childPid)).toBeUndefined()
  expect(findDirectoryJob(run.f.transport.directory, run.job)).toBeUndefined()
  run.f.broker.pump()
  expect(run.f.s.job(run.job)).toBeUndefined()
}
test("a failed owned closure does not block a later cleanup of the same job", async () => {
  const failure = new Error("injected closure failure")
  const reported = Promise.withResolvers<void>()
  const f = sharedFixture({
    onError: (error) => {
      if (error === failure) reported.resolve()
    },
  })
  const ownerPid = await publishHostSpawn(f.root, f.root.pid, spec())
  const owner = f.client(await f.admit())
  await publishHostSpawn(owner, ownerPid, spec(true))
  const child = f.client(await f.admit())
  const subscribe = spyOn(f.s, "onJobRetirement").mockImplementationOnce(() => {
    throw failure
  })
  cleanups.push(() => subscribe.mockRestore())
  f.root.kill(ownerPid, 9)
  await f.broker.handle(f.messages.shift()!, f.root.pid)
  // The first cleanup's caller still sees its real failure: the owner's fence reports it.
  await hangCap(reported.promise)
  expect(findDirectoryJob(f.transport.directory, child.job)).toBeDefined()
  const retry = f.broker["closeOwnedJobs"](ownerPid)
  expect(retry).toBeDefined()
  await hangCap(retry!)
  expect(findDirectoryJob(f.transport.directory, child.job)).toBeUndefined()
}, 30_000)

/** A page broker whose supervisor is active, pumping rows reserved directly in its root. */
async function pumpFixture() {
  const f = sharedFixture()
  await f.broker["ready"]()
  return { f, ids: new ProcessIdentityAllocator(f.transport.identity) }
}
/** A new job owned by `owner`, led by one member that `owner` spawned. */
function directoryOwnedJob(
  owner: WorkerProcessTransport,
  ids: ProcessIdentityAllocator,
  jobLifetime: JobLifetime = "caller-fatal",
) {
  const job = ids.job()
  const pid = ids.pid()
  const member = {
    ...owner,
    ...reserveDirectoryProcess(owner, pid, owner.pid, job, owner.pid, undefined, true, jobLifetime),
  }
  const group = findDirectoryJob(owner.directory, job)!
  return { member, job, slot: group.slot, lifetime: group.lifetime }
}
const memberOutcome = (member: WorkerProcessTransport) =>
  readOutcome(workerProcessState(member).signals.outcome)
function confirmMemberExit(member: WorkerProcessTransport): void {
  claimOutcome(workerProcessState(member).signals.outcome, { kind: "exited", code: 0 })
  confirmDirectoryProcess(member)
}
test("a page pump signals a closing job outside the group of the child whose exit woke it", async () => {
  const { f, ids } = await pumpFixture()
  const owner = directoryOwnedJob(f.transport, ids, "independent").member
  const closing = directoryOwnedJob(owner, ids)
  const exiting = directoryOwnedJob(f.transport, ids, "independent").member
  // Another worker's sweep closed the job when its owner died, then paused before signalling.
  claimOutcome(workerProcessState(owner).signals.outcome, { kind: "signaled", code: 9 })
  expect(controlCas(closing.lifetime, 0, 1, 3)).toBe(1)
  // An unrelated child in its own group exits, and that wake drives the pump.
  confirmMemberExit(exiting)
  expect(memberOutcome(closing.member)).toBeNull()
  f.broker.pump()
  expect(memberOutcome(closing.member)).toMatchObject({ kind: "signaled", code: 9 })
})
test("a page pump closes a caller-fatal chain whose inner job is swept before its outer job", async () => {
  const { f, ids } = await pumpFixture()
  const filler = directoryOwnedJob(f.transport, ids, "independent")
  const owner = directoryOwnedJob(f.transport, ids, "independent").member
  const outer = directoryOwnedJob(owner, ids)
  // Free the filler's job slot, so the inner job created last takes the earlier slot. One
  // pass then meets the inner job while its owner still runs; only a repeat can close it.
  confirmMemberExit(filler.member)
  collectDirectoryJob(f.transport.directory, filler.slot, filler.job)
  const inner = directoryOwnedJob(outer.member, ids)
  expect(inner.slot).toBeLessThan(outer.slot)
  claimOutcome(workerProcessState(owner).signals.outcome, { kind: "signaled", code: 9 })
  f.broker.pump()
  expect([controlLoad(outer.lifetime), controlLoad(inner.lifetime)]).toEqual([3, 3])
  for (const member of [outer.member, inner.member])
    expect(memberOutcome(member)).toMatchObject({ kind: "signaled", code: 9 })
})
test("a page pump finishes a sealed job whose consuming claimant never returned", async () => {
  const { f, ids } = await pumpFixture()
  const sealed = directoryOwnedJob(f.transport, ids, "independent")
  confirmMemberExit(sealed.member)
  // Another worker's wait published its consuming claim, then stopped before freeing the header.
  const pending = findDirectoryJob(f.transport.directory, sealed.job)!.pending
  const word = new BigInt64Array(f.transport.directory, pending.byteOffset, 1)
  const empty = packedControl(sealed.job, 0)
  expect(Atomics.compareExchange(word, 0, empty, packedControl(sealed.job, -1))).toBe(empty)
  expect(directoryJobs(f.transport.directory)).toContain(sealed.slot)
  f.broker.pump()
  expect(directoryJobs(f.transport.directory)).not.toContain(sealed.slot)
})
test("a page pump mirrors a shared ordinary disarm into the host job record", async () => {
  const f = sharedFixture()
  const ownerPid = await publishHostSpawn(f.root, f.root.pid, spec())
  const ownerTransport = await f.admit()
  const owner = f.client(ownerTransport)
  await publishHostSpawn(owner, ownerPid, spec(true))
  const child = await f.admit()
  const job = workerProcessState(child).job
  expect(f.s.job(job)?.lifetimeState).toBe("attached")
  // The owner's ordinary exit is published in the shared row; its exit notice is not routed.
  claimOutcome(workerProcessState(ownerTransport).signals.outcome, { kind: "exited", code: 0 })
  f.broker.pump()
  expect(controlLoad(findDirectoryJob(f.transport.directory, job)!.lifetime)).toBe(2)
  expect(f.s.job(job)?.lifetimeState).toBe("disarmed")
  expect(readOutcome(workerProcessState(child).signals.outcome)).toBeNull()
})
test("the default browser broker console report lists a failed physical stop cause and redacts URL secrets", async () => {
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module, adapter: "fixture" })
  const stopError = new Error(
    "worker refused stop at https://agent:hunter2@stop.example/v1?token=s1#f1",
  )
  let child = 0
  const { broker, identities, client } = workerLaunchBroker(registry, {
    stop: (pid) => (pid === child ? Promise.reject(stopError) : undefined),
  })
  const spy = spyOn(console, "error").mockImplementation(() => {})
  const reported = (text: string) =>
    spy.mock.calls.find(
      (args) => args.length === 1 && typeof args[0] === "string" && args[0].includes(text),
    )?.[0] as string | undefined
  const redacted =
    "Error: worker refused stop at https://[redacted]@stop.example/v1?[redacted]#[redacted]"
  try {
    const root = await brokerRoot(broker, identities)
    const s = await broker.ready()
    const owner = await root.spawn(spec())
    child = await publishHostSpawn(await client(owner), owner, spec(true))
    await broker.admitted(child)
    // Killing the parent closes its caller-fatal job; the child's refused stop fails the job's
    // physical retirement, which the default report shows with its redacted cause.
    s.kill(owner, 9)
    await until(() => reported("process physical retirement failed") !== undefined)
    expect(reported("process physical retirement failed")).toContain(`caused by ${redacted}`)
    expect(
      await broker.dispose().then(
        () => undefined,
        (error: unknown) => error,
      ),
    ).toBeInstanceOf(AggregateError)
    await until(() => reported("Process broker cleanup failed") !== undefined)
    expect(reported("Process broker cleanup failed")).toContain(`  - ${redacted}`)
    const serializedCalls = spy.mock.calls.map((args) => args.map(String).join(" "))
    expect(serializedCalls.length).toBeGreaterThan(0)
    for (const line of serializedCalls) {
      for (const secret of ["agent", "hunter2", "token=s1", "#f1"])
        expect(line).not.toContain(secret)
    }
  } finally {
    await broker.dispose().catch(() => {})
    await turn()
    spy.mockRestore()
  }
})

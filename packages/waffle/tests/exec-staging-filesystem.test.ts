import { OwnerRequestLane } from "../proc/owner/lane.js"
import { encodeOwnerThreadSpawn } from "../proc/owner/thread-codec.js"
import { claimBootstrap, enterClaimedReleases } from "../core/control/bootstrap-claim.js"
import { SlotKind } from "../core/slot-kind.js"
import { readArbiter, ArbiterState } from "../proc/directory/arbiter.js"
import { controlLoad } from "../proc/control.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { GuestClose } from "./fixtures/guest-close.js"
import { FD_FLAG_CLOEXEC } from "../vfs/fcntl-fd-flags.js"
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { collectGarbage } from "./collect-garbage.ts"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import type { BrowserProcessBrokerOptions } from "../browser/process-broker/contracts.js"
import { SharedFilesystem } from "../browser/shared-fs.js"
import type { RuntimeWorkerRequest } from "../browser/worker.js"
import { DescriptorTable } from "../core/descriptors.js"
import {
  declareModuleMemory,
  declareThreadModule,
  inspectThreadSource,
} from "../memory/declarations.js"
import { guestModule } from "./threads-guest-module.js"
import {
  SharedMemoryLedger,
  bytes,
  declareSharedMemoryPlatform,
  type RuntimeReservations,
} from "../memory/reservations.js"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../core/control/park-lane.js"
import { runCommand } from "../proc/command-runner.js"
import { commandExecTransfer, commandTransferBytes } from "../proc/command-transfer.js"
import type { HostCommand } from "../proc/command.js"
import { EXEC_COMPLETION_BYTES, readExecCompletion } from "../proc/exec.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessTable } from "../proc/table.js"
import { selectOutcome } from "../proc/outcome.js"
import {
  ProcessErrno,
  ProcessError,
  type ExecRequest,
  type ProcessContext,
  type SpawnRequest,
} from "../proc/types.js"
import {
  WorkerProcessClient,
  ownerAttachmentPort,
  createWorkerProcessTransport,
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client.js"
import { PipePublicationRegistry } from "../proc/pipes.js"
import { WorkerPipeHost, type WorkerPipeBroker } from "../proc/worker-pipes.js"
import { encodeBytePath } from "../vfs/bytes.js"
import type { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { CanonicalOfd } from "../vfs/kernel/ofd.js"
import type { FsContextTable } from "../vfs/kernel/process-table.js"
import { VfsGuestClient } from "../vfs/transport/guest-client.js"
import type { VfsKernelDispatcher } from "../vfs/transport/kernel-dispatcher.js"
import type { LaneSupervisor } from "../vfs/transport/supervisor.js"
import { ROOT_CALLER } from "../vfs/types.js"
import {
  VFS_CELL_BYTES,
  VFS_LANE_BYTES,
  VFS_SLOT_TABLE_BYTES,
  type VfsIdentity,
} from "../vfs/runtime-bridge.js"
import type { KernelWorkerRequest } from "../vfs/worker/protocol.js"
import type { SpawnHost } from "../vfs/worker/spawn-host.js"
import { hookKernelRequests, kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { testReservations } from "./fixtures/shared-memory-platform.js"
import {
  attachOwner,
  commandSpawn,
  onlyAdoptedRootLane,
  ownerWorker,
} from "./owner-page-helpers.js"
import {
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "./helpers/test-worker.js"
import { countThenReactions } from "./fixtures/promise-reactions.js"
import { requestedImage } from "../vfs/kernel/image-record.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"

useGlobalWorkerRestore(afterEach)

// Above collectGarbage's 10 s hang cap, so it, not Bun's 5 s default, decides a failure.
setDefaultTimeout(30_000)

// One memory page with a declared maximum, so a bounded ledger can admit the image.
const moduleBytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 4, 1, 1, 1, 1])
const module = new WebAssembly.Module(moduleBytes)
declareModuleMemory(module, moduleBytes)
const encoder = new TextEncoder()
const ALL_RIGHTS = (1n << 29n) - 1n
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + 10_000
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`hang cap: ${label}`)
    await Bun.sleep(1)
  }
}

/**
 * The page process broker over a real `SharedFilesystem` and kernel worker host in this realm.
 * Guest images are fake Workers; the test drives each image's process client itself.
 */
async function fixture(
  run: HostCommand = async () => 0,
  reservations: RuntimeReservations = testReservations(),
  scope: "runtime" | "command" = "runtime",
  embedderKernel = false,
) {
  const workers: FakeWorker[] = []
  const owners: Worker[] = []
  class FakeWorker extends GuestClose {
    onmessage: ((event: MessageEvent) => void) | null = null
    onerror: ((event: ErrorEvent) => void) | null = null
    request!: RuntimeWorkerRequest
    terminated = false
    constructor() {
      super()
      workers.push(this)
    }
    postMessage(value: RuntimeWorkerRequest) {
      this.request = value
    }
    /** A terminated image is unreachable from the page, as a real Worker's would be. */
    terminate() {
      this.terminated = true
      const index = workers.indexOf(this)
      if (index >= 0) workers.splice(index, 1)
      if (!this.withholdClose) this.deliverClose()
    }
    emit(data: unknown) {
      this.onmessage?.({ data } as MessageEvent)
    }
  }
  const restoreWorker = swapGlobalWorker(FakeWorker)
  cleanup.push(() => {
    restoreWorker()
  })
  const Kernel = kernelWorkerClass()
  const fake = new Kernel()
  const fs = new SharedFilesystem(
    { storage: "memory", worker: () => fake as unknown as Worker },
    undefined,
    reservations,
    embedderKernel,
  )
  await fs.ready()
  const identities = new ProcessIdentityAllocator()
  const table = new ProcessTable(identities)
  const registry = new ExecutableRegistry()
  // A command root admits guest programs only through their own launch; it still takes a Worker.
  // `next` is the same guest under another name, so an exec into it changes what /proc shows.
  for (const name of ["source", "next"]) {
    registry.register(name, {
      adapter: "fixture",
      module,
      interruptible: true,
      execution: { kind: "guest", preview1: true, launch: (context) => launchImage(context) },
    })
  }
  registry.register("cmd", { command: { load: async () => run } })
  const diagnostics: unknown[] = []
  const broker: BrowserProcessBroker = new BrowserProcessBroker({
    identities,
    table,
    registry,
    reservations,
    onError: (error) => diagnostics.push(error),
    processOwnerWorker: () => {
      const owner = ownerWorker(realGlobalWorker)()
      owners.push(owner)
      return owner
    },
    filesystem: {
      serveKernelEndpoints: () => Promise.resolve(),
      connect: (identity, park) => fs.connect(identity, park),
      connectSibling: (identity, park, creator) => fs.connectSibling(identity, park, creator),
      revokeLane: (identity) => fs.revokeLane(identity),
      retirePredecessor: (identity, successor) => fs.retirePredecessor(identity, successor),
      detachLane: (sibling) => fs.detachLane(sibling),
      revoke: (identity) => fs.revoke(identity),
      reap: (identity) => fs.reap(identity),
      quiesce: (identity) => fs.quiesce(identity),
      releaseLanes: (identity, unmapped) => fs.releaseLanes(identity, unmapped),
      reserveSuccessor: (...args) => fs.reserveSuccessor(...args),
      initProcessCwd: (identity, cwd) => fs.initProcessCwd(identity, cwd),
      setProcessDirectory: (rootPid, directory) => fs.setProcessDirectory(rootPid, directory),
      publishImage: (identity, argv, exePath) => fs.publishImage(identity, argv, exePath),
      attachSpawned: (template, child, park) => fs.attachSpawned(template, child, park),
      exitSpawned: (context) => fs.exitSpawned(context),
      exposeProcess: (context) => fs.exposeProcess(context),
      openSpawnLane: (stopped) => fs.openSpawnLane(stopped),
      fenceSpawnLane: (laneId) => fs.fenceSpawnLane(laneId),
      releaseSpawnLane: (laneId) => fs.releaseSpawnLane(laneId),
    },
    launch: (context) => launchImage(context),
    launchCommand: (context, capabilities) => runCommand(context, capabilities),
  })
  function launchImage(context: ProcessContext) {
    return broker.launchWorker(context, {
      worker: "http://localhost/exec-staging-fixture.ts",
      request: { module: context.module, args: context.request.argv, env: context.request.env },
    })
  }
  cleanup.push(async () => {
    try {
      await broker.dispose().catch(() => {})
      await fs.dispose()
    } finally {
      for (const owner of owners) owner.terminate()
    }
  })
  const plain = createWorkerProcessTransport({ identity: identities.buffer, capacity: 64 })
  // A command root owns a transfer buffer its scoped execs hand off and confirm through.
  const root =
    scope === "command"
      ? { ...plain, commandTransfer: new SharedArrayBuffer(commandTransferBytes(plain.directory)) }
      : plain
  const notices: WorkerProcessMessage[] = []
  const pipeRegistry = new PipePublicationRegistry({
    wake: workerProcessState(root).wake,
    allocate: (initial, maximum) =>
      reservations.buffer("pipe-registry", {
        kind: "growable-buffer",
        initial,
        maximum: bytes(maximum),
      }),
  })
  pipeRegistry.registerProcess(root.pid)
  // A runtime root's guest posts pipe notices on its image's attachment port; a command
  // root's pipes attach on the page, as `commandPipeHost` does.
  const pipes = new WorkerPipeHost({
    transport: root,
    registry: pipeRegistry,
    notice: (handle) => {
      if (scope !== "command")
        return ownerAttachmentPort(broker.processOwner(root.pid)).postPipe(handle)
      ;(Reflect.get(broker, "pipes") as WorkerPipeBroker).attach(handle, root.pid)
    },
  })
  root.data = { filesystem: fs.createIdentity(), pipeRegistry: pipes.registry.handle() }
  const parent = new WorkerProcessClient({
    transport: root,
    descriptors: new DescriptorTable(),
    codec: pipes.codec(),
    postMessage: (message) => notices.push(message),
    registerRevocation: () => () => {},
  })
  async function flush(sender: number) {
    for (const message of notices.splice(0)) await broker.runtimeMessage(message, sender)
  }
  if (scope === "command") await broker.ready()
  if (scope === "command")
    await broker.adoptCommandRoot(
      root,
      {
        memory: [],
        filesystem: (root.data as { filesystem: VfsIdentity }).filesystem,
        stop: () => {},
      },
      "guest",
    )
  else await broker.adoptRuntimeRoot(root, { memory: [] })
  if (scope !== "command") attachOwner(broker, parent)
  /** A command root spawns through the page's host-image path; a runtime root's guest client spawns itself. */
  const spawnFromRoot = (spec: SpawnRequest) =>
    scope === "command"
      ? commandSpawn(broker, root, parent, spec)
      : publishHostSpawn(parent, root.pid, spec)
  const supervisor = await broker.ready()
  const kernel = fake.kernel
  const hooks = hookKernelRequests(kernel)
  const processTable = Reflect.get(kernel, "processTable") as FsContextTable
  const engine = Reflect.get(kernel, "engine") as VfsEngine
  /** Guest lanes the kernel holds; the process owner's authority lane lives as long as the runtime. */
  const guestLanes = (lanes: Map<number, unknown>) => {
    const owner = Reflect.get(fs, "authorityLanes") as Map<number, unknown>
    return Array.from(lanes.keys()).filter((laneId) => !owner.has(laneId)).length
  }
  const lanes = () =>
    guestLanes(
      Reflect.get(Reflect.get(kernel, "supervisor") as LaneSupervisor, "lanes") as Map<
        number,
        unknown
      >,
    )
  /** Guest lanes the kernel dispatcher still holds an attachment record for. */
  const dispatcherLanes = () =>
    guestLanes(
      Reflect.get(Reflect.get(kernel, "dispatcher") as VfsKernelDispatcher, "attached") as Map<
        number,
        unknown
      >,
    )

  /**
   * Spawn and start one guest source image; returns its process client. Its parent reaps it once
   * it stopped and `reaping` settled.
   */
  async function source(reaping?: Promise<void>, executable = "source") {
    const pid = await spawnFromRoot({
      executable,
      argv: [executable],
      env: {},
      cwd: "/",
      job: -1,
      fds: [],
    })
    await flush(root.pid)
    await broker.admitted(pid)
    await supervisor.start(pid)
    supervisor.started(pid)
    const worker = workers.find((candidate) => candidate.request.runtimeProcess?.pid === pid)!
    const transport = worker.request.runtimeProcess as WorkerProcessTransport
    const identity = (transport.data as { filesystem: VfsIdentity }).filesystem
    await fs.drain()
    const exit = supervisor.waitForExit(root.pid, pid).then(async (result) => {
      // The page stops the image before its parent reaps it.
      await until(() => !workers.includes(worker), "image stop")
      await reaping
      parent.wait(root.pid, pid)
      await flush(root.pid)
      return result
    })
    // A test that ends with the source still running leaves this to teardown; awaiters still see it.
    exit.catch(() => {})
    /** What a real guest posts once a SIGKILL has unwound it. */
    const unwound = () => worker.emit({ type: "exit", code: 137, signal: 9, sleep: "atomics" })
    return { pid, worker, transport, identity, exit, unwound }
  }

  /** The guest image's own exec: kept kernel fds travel as descriptions, never as tokens. */
  function exec(
    image: Awaited<ReturnType<typeof source>>,
    descriptors: DescriptorTable,
    request: ExecRequest,
    resourceName = "file",
  ) {
    const codec: WorkerDescriptorCodec = {
      export(descriptor) {
        const resource = descriptor.resource
        if (resource.kind !== "file") throw new TypeError("fixture keeps files only")
        // As the guest codec does: describe the kernel fd and carry its status flags.
        const fdflags = resource.fdflags ?? (resource.append ? 1 : 0)
        return { kind: "filesystem", resource: resourceName, kernelFd: resource.handle, fdflags }
      },
      import() {
        throw new TypeError("guest imports nothing here")
      },
      discard() {},
    }
    const client = new WorkerProcessClient({
      transport: image.transport,
      descriptors,
      codec,
      postMessage: (message) => notices.push(message),
      registerRevocation: () => () => {},
      prepareExec: () => ({ data: {} }),
    })
    const completion = client.exec(image.pid, request)
    const message = notices.shift()
    if (message?.operation !== "exec") throw new Error("missing exec notice")
    const record = supervisor.table.require(image.pid)
    const prior = record.image
    image.worker.emit(message)
    const admitted = until(
      () =>
        readExecCompletion(completion) !== null ||
        record.replacement !== undefined ||
        record.image !== prior ||
        record.revoked,
      "exec admission",
    )
    return { completion, admitted, message }
  }

  /** Open `path` in the source's kernel table, as the guest's own open would. */
  async function openKernelFile(pid: number, path: string, mode: "append" | "read" = "append") {
    const flags =
      mode === "append"
        ? ({ access: "write", create: true, append: true, mode: 0o644 } as const)
        : ({ access: "read" } as const)
    const file = await engine.openPath(encodeBytePath(path), flags, ROOT_CALLER)
    const ofd = new CanonicalOfd({ kind: "vfs", file }, { label: path })
    return processTable.requireProcess(pid).fds.install(ofd)
  }

  const spawns = Reflect.get(kernel, "spawns") as SpawnHost
  return {
    /** Clones and exits the kernel served, by transport: the page's port or an authority lane. */
    spawnCalls: () => ({ ...spawns.calls }),
    hooks,
    fs,
    fake,
    kernel,
    processTable,
    supervisor,
    broker,
    registry,
    launchImage,
    root,
    workers,
    diagnostics,
    lanes,
    dispatcherLanes,
    reservations,
    source,
    exec,
    openKernelFile,
    readFile: (path: string) => fs.readText(path),
    /** Lanes the page facade still reaches, attached or staged. */
    pageLanes: () =>
      (Reflect.get(fs, "lanes") as Map<number, unknown>).size +
      (Reflect.get(fs, "stagedPorts") as Map<number, unknown>).size,
    spareLanes: () => Reflect.get(fs, "spareLanes") as readonly SharedArrayBuffer[],
    alive: (pid: number) => processTable.getProcess(pid) !== undefined,
  }
}

function request(executable: string, fds: ExecRequest["fds"] = []): ExecRequest {
  return { executable, argv: [executable], env: {}, cwd: "/", fds }
}

type Fixture = Awaited<ReturnType<typeof fixture>>
type Outcome = "attach-refused" | "killed-in-reserve" | "retired"

/**
 * One exec of a fresh source that keeps a file, into `cmd`, ending in `outcome`. Returns the
 * successor's attach request after the source exited, its parent waited and the filesystem drained.
 */
async function execOnce(f: Fixture, outcome: Outcome, exposed = false) {
  const spare = f.spareLanes()[0]
  const image = await f.source()
  if (spare) expect(image.identity.sab).toBe(spare)
  // As the process service's `transportFor` does for a transport it hands out.
  if (exposed) f.fs.exposeProcess(image.identity.contextKey)
  const fd = await f.openKernelFile(image.identity.contextKey, "/kept")
  const descriptors = new DescriptorTable()
  descriptors.openAt(5, { kind: "file", handle: fd, append: true }, ALL_RIGHTS, 0n)
  let successor: Extract<KernelWorkerRequest, { type: "attachSpawnedLane" }> | undefined
  f.hooks.onRequest = (req) => {
    if (req.type === "attachSpawnedLane") successor = req
    // A kill during reservation still joins attach and rollback.
    if (req.type === "reserveExec" && outcome === "killed-in-reserve")
      f.supervisor.kill(image.pid, 9)
  }
  const claim = f.processTable.claimSpawned
  if (outcome === "attach-refused")
    f.processTable.claimSpawned = () => {
      throw new VfsErrnoError(Errno.ESRCH, "attach refused for the test")
    }
  try {
    const kept = request("cmd", [{ parent: 5, child: 1 }])
    const { completion, admitted } = f.exec(image, descriptors, kept)
    await admitted
    if (outcome === "attach-refused") expect(readExecCompletion(completion)!.result).toBeLessThan(0)
    else expect(readExecCompletion(completion)).toBeNull()
  } finally {
    f.processTable.claimSpawned = claim
    f.hooks.onRequest = undefined
  }
  if (outcome === "attach-refused") f.supervisor.kill(image.pid, 9)
  if (outcome !== "retired") image.unwound()
  await image.exit
  descriptors.dispose()
  await f.fs.drain()
  expect(f.alive(image.identity.contextKey)).toBe(false)
  if (!successor) throw new Error("exec did not attach a successor lane")
  return successor
}

async function expectExecReleased(f: Fixture, outcome: Outcome): Promise<void> {
  const successor = await execOnce(f, outcome)
  expect(f.alive(successor.context)).toBe(false)
  expect(f.pageLanes()).toBe(0)
  expect(f.lanes()).toBe(0)
  expect(f.dispatcherLanes()).toBe(0)
  expect(f.diagnostics).toEqual([])
  // Finalization receipts can lag behind teardown. Check the facade's live pool directly.
  const spares = f.spareLanes()
  expect(spares).toHaveLength(outcome === "retired" ? 0 : 1)
  if (outcome === "retired") return
  expect(spares[0]).toBe(successor.sab)
  expect(f.reservations.ownsBuffer("filesystem-root", successor.sab)).toBe(true)
}

for (const outcome of ["attach-refused", "killed-in-reserve", "retired"] as const)
  test(`the successor's lane and record are released when its exec is ${outcome}`, async () => {
    await expectExecReleased(await fixture(), outcome)
  })

test("repeated execs retire every successor and reuse rolled-back lanes", async () => {
  const f = await fixture()
  const cycles = ["attach-refused", "killed-in-reserve", "retired"] as const
  for (let round = 0; round < 8; round++)
    for (const outcome of cycles) await expectExecReleased(f, outcome)
})

test("exec reserves its successor over the page host port", async () => {
  const f = await fixture()
  const before = f.spawnCalls()
  expect(f.alive((await execOnce(f, "retired")).context)).toBe(false)
  const after = f.spawnCalls()
  expect(after.port).toBeGreaterThan(before.port)
  expect(after.lane).toBe(before.lane)
})

test("an exec stages its successor's record with the program the exec asked for", async () => {
  const f = await fixture()
  const image = await f.source()
  const fd = await f.openKernelFile(image.identity.contextKey, "/kept")
  const descriptors = new DescriptorTable()
  descriptors.openAt(5, { kind: "file", handle: fd, append: true }, ALL_RIGHTS, 0n)
  const staged: unknown[] = []
  f.hooks.onRequest = (req) => {
    if (req.type === "reserveExec") staged.push(req.image)
  }
  try {
    const kept = { ...request("cmd", [{ parent: 5, child: 1 }]), argv: ["cmd", "--long"] }
    const { completion, admitted } = f.exec(image, descriptors, kept)
    await admitted
    await until(() => image.worker.terminated, "predecessor stop")
    expect(readExecCompletion(completion)).toBeNull()
    expect(staged).toEqual([requestedImage("cmd", ["cmd", "--long"])])
  } finally {
    f.hooks.onRequest = undefined
  }
  await image.exit
  descriptors.dispose()
  await f.fs.drain()
})

test("an exec successor's launch publishes its resolved image on the successor's record", async () => {
  const f = await fixture()
  const image = await f.source()
  const published: { context: number; argv: readonly string[] }[] = []
  f.hooks.onRequest = (req) => {
    if (req.type === "publishImage") published.push({ context: req.context, argv: req.argv })
  }
  try {
    const argv = ["source", "--after-exec"]
    const { completion, admitted } = f.exec(image, new DescriptorTable(), {
      ...request("source"),
      argv,
    })
    await admitted
    await until(() => image.worker.terminated, "predecessor stop")
    expect(readExecCompletion(completion)).toBeNull()
    await until(() => published.length > 0, "successor image publish")
    const successor = published[0]!.context
    expect(successor).not.toBe(image.identity.contextKey)
    expect(published).toEqual([{ context: successor, argv }])
    await f.fs.drain()
    const record = f.processTable.requireProcess(successor).image!
    expect(new TextDecoder().decode(record.cmdline)).toBe("source\0--after-exec\0")
  } finally {
    f.hooks.onRequest = undefined
  }
})

test("after an exec, /proc shows the successor once the predecessor's context is gone", async () => {
  const f = await fixture()
  const image = await f.source()
  const argv = ["next", "--after-exec"]
  const { completion, admitted } = f.exec(image, new DescriptorTable(), {
    ...request("next"),
    argv,
  })
  await admitted
  await until(() => image.worker.terminated, "predecessor stop")
  expect(readExecCompletion(completion)).toBeNull()
  // The predecessor's filesystem context exits once its successor runs; the row must name the
  // successor's, or /proc would keep the predecessor's name with no argv or descriptors.
  await until(() => !f.alive(image.identity.contextKey), "predecessor context exit")
  await f.fs.drain()
  expect(await f.readFile(`/proc/${image.pid}/cmdline`)).toBe("next\0--after-exec\0")
  expect(await f.readFile(`/proc/${image.pid}/status`)).toStartWith("Name:\tnext\n")
})

/** A bounded ledger whose finalization callbacks never run, as ECMAScript allows. */
function withheldFinalization(budgetMiB = 256) {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budgetMiB * 1024 ** 2),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  return new SharedMemoryLedger(platform, undefined, () => ({ register() {} })).openRuntime(
    platform,
  )
}

/** `pid`'s admitted transport as the broker itself sees it, without handing it out. */
function admitted(f: Fixture, pid: number): WorkerProcessTransport | undefined {
  return (
    Reflect.get(f.broker, "transport") as { get(pid: number): WorkerProcessTransport | undefined }
  ).get(pid)
}

/** Every launched image's stop and the owner Worker's drop have both settled. */
async function ownerLanesReturned(f: Fixture): Promise<void> {
  await until(() => onlyAdoptedRootLane(f.broker, f.root.pid), "launched owner lanes returned")
}

/** The kernel's release of a lane settles in its own turn: wait for the budget to come back. */
async function budgetReturns(reservations: RuntimeReservations, baseline: number): Promise<void> {
  await until(
    () => reservations.snapshot().availableBytes === baseline,
    "the budget back at its baseline",
  )
}

/** Charged lanes on the ledger, attached or not. */
function chargedLanes(reservations: RuntimeReservations): number {
  return reservations.snapshot().holders.filter((holder) => holder.label === "filesystem-root")
    .length
}

test("spawn and exit cycles return every lane at physical stop, with finalization withheld", async () => {
  const reservations = withheldFinalization()
  const f = await fixture(async () => 0, reservations)
  // The filesystem's own root and the fixture's runtime root keep theirs for the runtime's life.
  const roots = chargedLanes(reservations)
  const baseline = reservations.snapshot().availableBytes!
  for (let cycle = 0; cycle < 8; cycle++) {
    const image = await f.source()
    f.supervisor.kill(image.pid, 9)
    image.unwound()
    await image.exit
    await f.fs.drain()
    expect(f.alive(image.identity.contextKey)).toBe(false)
    await ownerLanesReturned(f)
    // Every byte the cycle charged, lanes, owner lane and grant alike, came back.
    await budgetReturns(reservations, baseline)
  }
  expect(chargedLanes(reservations)).toBe(roots)
  expect(f.diagnostics).toEqual([])
})

test("a lane posted to a kernel served through the worker option stays the runtime's own", async () => {
  const reservations = withheldFinalization()
  const f = await fixture(async () => 0, reservations)
  const baseline = reservations.snapshot().availableBytes!
  let posted = 0
  f.hooks.onRequest = (req) => {
    if (req.type === "attachSpawnedLane") posted++
  }
  const image = await f.source()
  expect(posted).toBe(1)
  f.supervisor.kill(image.pid, 9)
  image.unwound()
  await image.exit
  await f.fs.drain()
  await ownerLanesReturned(f)
  // Only the runtime's own `workers.fs` makes the kernel the embedder's: this lane returns.
  await budgetReturns(reservations, baseline)
})

// An embedder's kernel Worker keeps the lanes it is posted; one never posted stays the runtime's.
for (const refusal of ["clone", "attach"] as const)
  test(`with an embedder kernel, execs whose ${refusal} is refused keep only the lanes they posted`, async () => {
    const reservations = withheldFinalization()
    const f = await fixture(async () => 0, reservations, "runtime", true)
    const image = await f.source()
    const fd = await f.openKernelFile(image.identity.contextKey, "/kept")
    const descriptors = new DescriptorTable()
    // A clone of a description the kernel does not hold is refused before any lane is attached.
    const handle = refusal === "clone" ? fd + 1000 : fd
    descriptors.openAt(5, { kind: "file", handle, append: true }, ALL_RIGHTS, 0n)
    let posted = 0
    f.hooks.onRequest = (req) => {
      if (req.type === "attachSpawnedLane") posted++
    }
    const claim = f.processTable.claimSpawned
    if (refusal === "attach")
      f.processTable.claimSpawned = () => {
        throw new VfsErrnoError(Errno.ESRCH, "attach refused for the test")
      }
    const before = chargedLanes(reservations)
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const { completion, admitted } = f.exec(
          image,
          descriptors,
          request("cmd", [{ parent: 5, child: 1 }]),
        )
        await admitted
        await until(() => readExecCompletion(completion) !== null, "exec completion")
        expect(readExecCompletion(completion)!.result).not.toBe(0)
        await f.fs.drain()
      }
    } finally {
      f.processTable.claimSpawned = claim
      f.hooks.onRequest = undefined
    }
    // Refused clones post nothing: their rollbacks share one spare. Refused attaches were posted.
    expect(posted).toBe(refusal === "clone" ? 0 : 3)
    expect(f.spareLanes()).toHaveLength(refusal === "clone" ? 1 : 0)
    expect(chargedLanes(reservations) - before).toBe(refusal === "clone" ? 1 : 3)
    f.supervisor.kill(image.pid, 9)
    image.unwound()
    await image.exit
    descriptors.dispose()
  })

// A post the host refuses, here because disposal began while the reservation was in flight, never
// reaches the embedder's Worker: that lane stays the runtime's own.
test("with an embedder kernel, a successor whose post disposal refused is never exposed", async () => {
  const reservations = withheldFinalization()
  const f = await fixture(async () => 0, reservations, "runtime", true)
  const image = await f.source()
  const fd = await f.openKernelFile(image.identity.contextKey, "/kept")
  const exposed: SharedArrayBuffer[] = []
  const expose = reservations.expose.bind(reservations)
  reservations.expose = (buffer) => {
    exposed.push(buffer)
    expose(buffer)
  }
  const requests: string[] = []
  f.hooks.onRequest = (req) => {
    requests.push(req.type)
  }
  try {
    const staging = f.fs.reserveSuccessor(image.identity, { fds: [fd] })
    const disposing = f.fs.dispose()
    await expect(staging).rejects.toThrow("VFS Kernel Worker is disposed")
    await disposing
  } finally {
    f.hooks.onRequest = undefined
  }
  expect(requests).toContain("reserveExec")
  expect(requests).not.toContain("attachSpawnedLane")
  expect(exposed).toHaveLength(0)
  const charges = Reflect.get(f.fs, "charges") as object
  expect(Reflect.get(charges, "postedContexts")).toEqual(new Set())
  reservations.dispose()
  // Only the fixture's own root and the source's posted lane stay charged after the ledger ends.
  expect(chargedLanes(reservations)).toBe(2)
})

for (const outcome of ["attach-refused", "killed-in-reserve", "retired"] as const)
  test(`exec cycles that end ${outcome} never ratchet the budget, with finalization withheld`, async () => {
    const reservations = withheldFinalization()
    const f = await fixture(async () => 0, reservations)
    const roots = chargedLanes(reservations)
    // A rolled-back successor's lane and slot table stay as one spare, reused by every later rollback.
    const spare = outcome === "retired" ? 0 : VFS_LANE_BYTES + VFS_SLOT_TABLE_BYTES
    const baseline = reservations.snapshot().availableBytes! - spare
    for (let cycle = 0; cycle < 6; cycle++) {
      expect(f.alive((await execOnce(f, outcome)).context)).toBe(false)
      await ownerLanesReturned(f)
      await budgetReturns(reservations, baseline)
    }
    expect(chargedLanes(reservations)).toBe(roots + (spare ? 1 : 0))
  })

test("a rolled-back successor's lane is capacity an immediate retry uses at the budget limit", async () => {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(256 * 1024 ** 2),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const f = await fixture(async () => 0, reservations)
  const image = await f.source()
  const fd = await f.openKernelFile(image.identity.contextKey, "/kept")
  const descriptors = new DescriptorTable()
  descriptors.openAt(5, { kind: "file", handle: fd, append: true }, ALL_RIGHTS, 0n)
  // Exactly one more successor lane + slot table + its two cells + park lane fits the budget.
  const available = reservations.snapshot().availableBytes!
  const successorBytes =
    VFS_LANE_BYTES + VFS_SLOT_TABLE_BYTES + 2 * VFS_CELL_BYTES + PARK_LANE_BYTES
  const filler = reservations.buffer("control", {
    kind: "fixed-buffer",
    length: bytes(available - successorBytes),
  })
  async function attempt() {
    const { completion, admitted } = f.exec(
      image,
      descriptors,
      request("cmd", [{ parent: 5, child: 1 }]),
    )
    await admitted
    await until(
      () => image.worker.terminated || readExecCompletion(completion) !== null,
      "exec disposition",
    )
    return readExecCompletion(completion)?.result
  }
  const claim = f.processTable.claimSpawned
  f.processTable.claimSpawned = () => {
    throw new VfsErrnoError(Errno.ESRCH, "attach refused for the test")
  }
  const refused = await attempt()
  f.processTable.claimSpawned = claim
  expect(refused).toBe(-ProcessErrno.SRCH)
  // No collection runs in between: the retry takes the rolled-back lane, not new budget.
  expect(await attempt()).toBeUndefined()
  await image.exit
  descriptors.dispose()
  await f.fs.drain()
  expect(f.lanes()).toBe(0)
  expect(f.dispatcherLanes()).toBe(0)
  expect(f.diagnostics).toEqual([])
  expect(filler.byteLength).toBe(available - successorBytes)
})

/** A fresh source keeping `/kept` at fd 5, as `execOnce` sets it up. */
async function keptSource(f: Fixture) {
  const image = await f.source()
  const fd = await f.openKernelFile(image.identity.contextKey, "/kept")
  const descriptors = new DescriptorTable()
  descriptors.openAt(5, { kind: "file", handle: fd, append: true }, ALL_RIGHTS, 0n)
  return { image, descriptors }
}

test("a failed exec reports its result only after the successor's kernel exit settles", async () => {
  const f = await fixture()
  const { image, descriptors } = await keptSource(f)
  const held = Promise.withResolvers<void>()
  cleanup.push(() => held.resolve())
  let successor = 0
  let exitHeld = false
  f.hooks.onRequest = (req) => {
    if (req.type === "reserveExec") successor = req.childContext
    if (req.type !== "exitProcess" || req.context !== successor) return
    exitHeld = true
    return held.promise
  }
  // Staging succeeds; the executable lookup fails after it.
  const { completion, admitted } = f.exec(
    image,
    descriptors,
    request("missing", [{ parent: 5, child: 1 }]),
  )
  await admitted
  await until(() => exitHeld, "successor exit")
  // A later page request is answered while the exec result still waits for the exit.
  await f.readFile("/kept")
  expect(readExecCompletion(completion)).toBeNull()
  held.resolve()
  await until(() => readExecCompletion(completion) !== null, "exec completion")
  expect(readExecCompletion(completion)!.result).toBeLessThan(0)
  expect(f.alive(successor)).toBe(false)
  f.hooks.onRequest = undefined
  f.supervisor.kill(image.pid, 9)
  image.unwound()
  await image.exit
  descriptors.dispose()
  await f.fs.drain()
  expect(f.lanes()).toBe(0)
  expect(f.dispatcherLanes()).toBe(0)
  expect(f.pageLanes()).toBe(0)
  expect(f.diagnostics).toEqual([])
})

for (const scope of ["runtime", "command"] as const)
  test(`a refused staging whose rollback exit fails reaches the ${scope} cleanup report`, async () => {
    const f = await fixture(async () => 0, testReservations(), scope)
    const { image, descriptors } = await keptSource(f)
    const successor = await failedRollback(f, image, descriptors)
    if (scope === "command") {
      // A command's failed transfer cleanup is held by its scope for the command's own join.
      await until(() => failedCleanup(f) !== undefined, "command cleanup failure")
      expect(String((failedCleanup(f) as Error).cause)).toContain("injected exit failure")
    } else {
      await until(() => f.diagnostics.length > 0, "cleanup failure report")
      expect(String(f.diagnostics)).toContain("injected exit failure")
    }
    // The page dropped what it could; the kernel record it could not exit is still there.
    expect(f.alive(successor)).toBe(true)
    f.supervisor.kill(image.pid, 9)
    image.unwound()
    // A runtime source exits; a command scope keeps the failed cleanup as its debt.
    if (scope === "runtime") await image.exit
    descriptors.dispose()
  })

function failedCleanup(f: Fixture): unknown {
  try {
    f.broker.checkCommandCleanup(f.root, true)
    return undefined
  } catch (error) {
    return error
  }
}

const refusals = [
  { errno: Errno.ENOMEM, wasi: 48, step: "attach" },
  { errno: Errno.EBADF, wasi: 8, step: "descriptor" },
  { errno: Errno.EMFILE, wasi: 33, step: "limit" },
] as const
for (const refusal of refusals)
  test(`a kernel ${refusal.step} refusal reaches the exec caller as its own errno`, async () => {
    const f = await fixture()
    const { image, descriptors } = await keptSource(f)
    const refuse = () => {
      throw new VfsErrnoError(refusal.errno, `${refusal.step} refused for the test`)
    }
    const table = f.processTable
    const restore = { claim: table.claimSpawned, spawn: table.reserveExec }
    if (refusal.step === "attach") table.claimSpawned = refuse
    else table.reserveExec = refuse
    const { completion, admitted } = f.exec(
      image,
      descriptors,
      request("cmd", [{ parent: 5, child: 1 }]),
    )
    await admitted
    await until(() => readExecCompletion(completion) !== null, "exec completion")
    table.claimSpawned = restore.claim
    table.reserveExec = restore.spawn
    expect(readExecCompletion(completion)!.result).toBe(-refusal.wasi)
    f.supervisor.kill(image.pid, 9)
    image.unwound()
    await image.exit
    descriptors.dispose()
    await f.fs.drain()
    expect(f.lanes()).toBe(0)
    expect(f.dispatcherLanes()).toBe(0)
    expect(f.diagnostics).toEqual([])
  })

test("an exec description naming an unknown resource is refused before any clone", async () => {
  const f = await fixture()
  const { image, descriptors } = await keptSource(f)
  const staged: KernelWorkerRequest["type"][] = []
  f.hooks.onRequest = (req) => {
    if (req.type === "reserveExec" || req.type === "attachSpawnedLane") staged.push(req.type)
  }
  const kept = request("cmd", [{ parent: 5, child: 1 }])
  const malformed = f.exec(image, descriptors, kept, "socket")
  await malformed.admitted
  await until(() => readExecCompletion(malformed.completion) !== null, "exec completion")
  expect(readExecCompletion(malformed.completion)!.result).toBe(-ProcessErrno.INVAL)
  expect(staged).toEqual([])
  // The source image is untouched and can still exec.
  const valid = f.exec(image, descriptors, kept)
  await valid.admitted
  await until(() => image.worker.terminated, "predecessor stop")
  expect(readExecCompletion(valid.completion)).toBeNull()
  expect(staged).toEqual(["reserveExec", "attachSpawnedLane"])
  f.hooks.onRequest = undefined
  await image.exit
  descriptors.dispose()
  await f.fs.drain()
  expect(f.lanes()).toBe(0)
  expect(f.dispatcherLanes()).toBe(0)
  expect(f.diagnostics).toEqual([])
})

/** Counts what a host-command successor's stdio must never need: second lanes. */
function stdioWatch(f: Fixture) {
  const attaches: KernelWorkerRequest["type"][] = []
  let successor = 0
  let detaches = 0
  f.hooks.onRequest = (req) => {
    if (req.type === "reserveExec") successor = req.childContext
    if (req.type === "detachLane") detaches++
    if (req.type === "attachLane" || req.type === "attachSpawnedLane") attaches.push(req.type)
  }
  return { attaches, successor: () => successor, detaches: () => detaches }
}

test("a host-command successor appends to an inherited file through its own lane and fds", async () => {
  const f = await fixture(async (command) => {
    await command.stdout.write(encoder.encode("one\n"))
    // fd 2 aliases fd 1's description: same file, same append offset.
    await command.stderr.write(encoder.encode("two\n"))
    return 0
  })
  await f.fs.writeFile("/out", "zero\n")
  const image = await f.source()
  const fd = await f.openKernelFile(image.identity.contextKey, "/out")
  const descriptors = new DescriptorTable()
  descriptors.openAt(5, { kind: "file", handle: fd, append: true }, ALL_RIGHTS, 0n)
  const watch = stdioWatch(f)
  const kept = request("cmd", [
    { parent: 5, child: 1 },
    { parent: 5, child: 2 },
  ])
  const { completion, admitted } = f.exec(image, descriptors, kept)
  await admitted
  await until(() => image.worker.terminated, "predecessor stop")
  expect(readExecCompletion(completion)).toBeNull()
  expect(await image.exit).toMatchObject({ kind: "exited", code: 0 })
  descriptors.dispose()
  await f.fs.drain()
  expect(await f.readFile("/out")).toBe("zero\none\ntwo\n")
  // The successor's one lane was attached at staging; its command connected to that lane.
  expect(watch.attaches).toEqual(["attachSpawnedLane"])
  expect(f.alive(watch.successor())).toBe(false)
  expect(f.lanes()).toBe(0)
  expect(f.dispatcherLanes()).toBe(0)
  expect(f.pageLanes()).toBe(0)
  expect(f.diagnostics).toEqual([])
})

test("stopping a host-command successor during a pending stdin read releases its record after the read", async () => {
  const reading = Promise.withResolvers<void>()
  const f = await fixture(async (command) => {
    await command.stdout.write(encoder.encode("one\n"))
    reading.resolve()
    await command.stdin.read()
    return 0
  })
  await f.fs.writeFile("/in", "input")
  await f.fs.writeFile("/out", "zero\n")
  const image = await f.source()
  const input = await f.openKernelFile(image.identity.contextKey, "/in", "read")
  const output = await f.openKernelFile(image.identity.contextKey, "/out")
  const descriptors = new DescriptorTable()
  descriptors.openAt(5, { kind: "file", handle: input, append: false }, ALL_RIGHTS, 0n)
  descriptors.openAt(6, { kind: "file", handle: output, append: true }, ALL_RIGHTS, 0n)
  const watch = stdioWatch(f)
  // The real read lands in the kernel; its completion on the page is held.
  const held = Promise.withResolvers<void>()
  cleanup.push(() => held.resolve())
  const entered = Promise.withResolvers<void>()
  const readv = VfsGuestClient.prototype.readv
  const spy = spyOn(VfsGuestClient.prototype, "readv").mockImplementation(async function (
    this: VfsGuestClient,
    ...args: Parameters<VfsGuestClient["readv"]>
  ) {
    const count = await readv.apply(this, args)
    entered.resolve()
    await held.promise
    return count
  })
  cleanup.push(() => spy.mockRestore())
  const kept = request("cmd", [
    { parent: 5, child: 0 },
    { parent: 6, child: 1 },
  ])
  const { completion, admitted } = f.exec(image, descriptors, kept)
  await admitted
  await until(() => image.worker.terminated, "predecessor stop")
  expect(readExecCompletion(completion)).toBeNull()
  await reading.promise
  await entered.promise
  f.supervisor.kill(image.pid, 9)
  // Revocation detaches the lane at once; a later page request is answered after it.
  await until(() => watch.detaches() > 0, "successor lane detach")
  await f.readFile("/in")
  // The record and both fds still wait for the read.
  expect(f.alive(watch.successor())).toBe(true)
  expect(f.processTable.requireProcess(watch.successor()).fds.listEntries()).toHaveLength(2)
  held.resolve()
  await image.exit
  descriptors.dispose()
  await f.fs.drain()
  expect(f.alive(watch.successor())).toBe(false)
  expect(f.lanes()).toBe(0)
  expect(f.dispatcherLanes()).toBe(0)
  expect(f.pageLanes()).toBe(0)
  expect(await f.readFile("/out")).toBe("zero\none\n")
  expect(watch.attaches).toEqual(["attachSpawnedLane"])
  expect(f.diagnostics).toEqual([])
})

test("a source killed while its successor's attach is held finishes retiring only after rollback", async () => {
  const f = await fixture()
  const { image, descriptors } = await keptSource(f)
  const job = f.supervisor.table.require(image.pid).job
  const held = Promise.withResolvers<void>()
  cleanup.push(() => held.resolve())
  const attaching = Promise.withResolvers<void>()
  let successor = 0
  f.hooks.onRequest = (req) => {
    if (req.type === "reserveExec") successor = req.childContext
    if (req.type !== "attachSpawnedLane") return
    attaching.resolve()
    return held.promise
  }
  const { completion, admitted } = f.exec(
    image,
    descriptors,
    request("cmd", [{ parent: 5, child: 1 }]),
  )
  // The exec message settles only with the exec, so the held attach is the barrier.
  await attaching.promise
  f.supervisor.kill(image.pid, 9)
  image.unwound()
  // The physical stop still runs: the source's Worker terminates during the held attach.
  await until(() => !f.workers.includes(image.worker), "source worker stop")
  expect(f.supervisor.jobRetired(job)).toBe(false)
  const pending = f.processTable.requireProcess(successor)
  expect(pending.staged).toBe(true)
  expect(pending.fds.listEntries()).toHaveLength(0)
  held.resolve()
  await admitted
  await until(() => f.supervisor.jobRetired(job), "source retirement")
  expect(f.alive(successor)).toBe(false)
  expect(readExecCompletion(completion)).toBeNull()
  f.hooks.onRequest = undefined
  await image.exit
  descriptors.dispose()
  await f.fs.drain()
  expect(f.lanes()).toBe(0)
  expect(f.dispatcherLanes()).toBe(0)
  expect(f.pageLanes()).toBe(0)
})

/** Observe the first pooled spare lane in its own frame so the caller never holds the buffer. */
function weakSpare(f: Fixture): WeakRef<SharedArrayBuffer> {
  return new WeakRef(f.spareLanes()[0]!)
}

test("disposal empties the spare lanes, and a rollback that settles later does not refill them", async () => {
  const f = await fixture()
  const { image, descriptors } = await keptSource(f)
  const claim = f.processTable.claimSpawned
  f.processTable.claimSpawned = () => {
    throw new VfsErrnoError(Errno.ESRCH, "attach refused for the test")
  }
  const refused = f.exec(image, descriptors, request("cmd", [{ parent: 5, child: 1 }]))
  await refused.admitted
  await until(() => readExecCompletion(refused.completion) !== null, "exec completion")
  expect(f.spareLanes()).toHaveLength(1)
  const spare = weakSpare(f)
  // A second refusal reuses that spare; its rollback exit is held until disposal has begun.
  const held = Promise.withResolvers<void>()
  cleanup.push(() => held.resolve())
  let successor = 0
  let exitHeld = false
  f.hooks.onRequest = (req) => {
    if (req.type === "reserveExec") successor = req.childContext
    if (req.type !== "exitProcess" || req.context !== successor) return
    exitHeld = true
    return held.promise
  }
  const late = f.exec(image, descriptors, request("cmd", [{ parent: 5, child: 1 }]))
  await until(() => exitHeld, "held rollback exit")
  expect(f.spareLanes()).toHaveLength(0)
  f.processTable.claimSpawned = claim
  const disposed = f.fs.dispose()
  held.resolve()
  await late.admitted
  await disposed
  expect(f.spareLanes()).toHaveLength(0)
  expect(f.pageLanes()).toBe(0)
  f.hooks.onRequest = undefined
  f.supervisor.kill(image.pid, 9)
  image.unwound()
  await image.exit
  descriptors.dispose()
  expect(await collectGarbage(() => spare.deref() === undefined)).toBe(true)
  // The facade is still reachable; the spare's buffer is not.
  expect(f.fs).toBeDefined()
  expect(spare.deref()).toBeUndefined()
})

test("disposal releases an idle spare lane", async () => {
  const f = await fixture()
  const { image, descriptors } = await keptSource(f)
  const claim = f.processTable.claimSpawned
  f.processTable.claimSpawned = () => {
    throw new VfsErrnoError(Errno.ESRCH, "attach refused for the test")
  }
  const refused = f.exec(image, descriptors, request("cmd", [{ parent: 5, child: 1 }]))
  await refused.admitted
  f.processTable.claimSpawned = claim
  expect(f.spareLanes()).toHaveLength(1)
  const spare = weakSpare(f)
  await f.fs.dispose()
  expect(f.spareLanes()).toHaveLength(0)
  expect(f.pageLanes()).toBe(0)
  f.supervisor.kill(image.pid, 9)
  image.unwound()
  await image.exit
  descriptors.dispose()
  expect(await collectGarbage(() => spare.deref() === undefined)).toBe(true)
  // The facade is still reachable; the idle spare's buffer is not.
  expect(f.fs).toBeDefined()
  expect(spare.deref()).toBeUndefined()
})

/**
 * Two exec requests from one source image: the first is held in executable resolution, after
 * its staging, when the second arrives. A second attach that does arrive is held too. The
 * second is a fresh exec from the image, or a replay of the first's notice with its own
 * completion, as a stale guest could post it while the first's command handoff is pending.
 */
async function overlappingExecs(f: Fixture, second: "exec" | "replay" = "exec") {
  const { image, descriptors } = await keptSource(f)
  const resolving = Promise.withResolvers<void>()
  const resolved = Promise.withResolvers<void>()
  cleanup.push(() => resolved.resolve())
  const resolve = f.registry.resolve.bind(f.registry)
  f.registry.resolve = async (...args) => {
    f.registry.resolve = resolve
    resolving.resolve()
    await resolved.promise
    return resolve(...args)
  }
  const successors: number[] = []
  f.hooks.onRequest = (req) => {
    if (req.type === "reserveExec") successors.push(req.childContext)
  }
  const kept = request("cmd", [{ parent: 5, child: 1 }])
  const first = f.exec(image, descriptors, kept)
  await resolving.promise
  const held = Promise.withResolvers<void>()
  cleanup.push(() => held.resolve())
  let attachHeld = false
  f.hooks.onRequest = (req) => {
    if (req.type === "reserveExec") successors.push(req.childContext)
    if (req.type !== "attachSpawnedLane") return
    attachHeld = true
    return held.promise
  }
  const next =
    second === "exec" ? f.exec(image, descriptors, kept) : replay(image.worker, first.message)
  const settled = () => readExecCompletion(next.completion) !== null || attachHeld
  await until(settled, "second exec admission")
  return { image, descriptors, first, second: next, successors, resolved, held }
}

function replay(
  worker: { emit(data: unknown): void },
  message: Extract<WorkerProcessMessage, { operation: "exec" }>,
) {
  // A separately delivered copy: its own transport object and completion, the same cells.
  const completion = new SharedArrayBuffer(EXEC_COMPLETION_BYTES)
  const copy = { ...message, transport: { ...message.transport, resources: [] }, completion }
  worker.emit(copy)
  return {
    completion,
    admitted: until(() => readExecCompletion(completion) !== null, "replay refusal"),
  }
}

test("a second exec from an image whose first exec is resolving is refused before staging", async () => {
  // Generation 2 runs until the second request has settled.
  const running = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  cleanup.push(() => finish.resolve())
  const f = await fixture(async () => {
    running.resolve()
    await finish.promise
    return 0
  })
  const run = await overlappingExecs(f)
  try {
    // The first exec commits, and its successor image is installed and running.
    run.resolved.resolve()
    await until(() => run.image.worker.terminated, "predecessor stop")
    expect(readExecCompletion(run.first.completion)).toBeNull()
    await running.promise
    run.held.resolve()
    await until(() => readExecCompletion(run.second.completion) !== null, "second completion")
    // The old image's second request stays refused and staged nothing.
    expect(readExecCompletion(run.second.completion)!.result).toBe(-ProcessErrno.NOTSUP)
    expect(run.successors).toHaveLength(1)
  } finally {
    // An early failure must not leave generation 2 or a held request blocking teardown.
    f.hooks.onRequest = undefined
    run.held.resolve()
    finish.resolve()
  }
  await run.second.admitted
  await run.image.exit
  run.descriptors.dispose()
  await f.fs.drain()
  expect(f.alive(run.successors[0]!)).toBe(false)
  expect(f.lanes()).toBe(0)
  expect(f.dispatcherLanes()).toBe(0)
  expect(f.pageLanes()).toBe(0)
  expect(f.diagnostics).toEqual([])
})

test("a source killed while its first exec resolves retires after every staged hold is released", async () => {
  const f = await fixture()
  const run = await overlappingExecs(f)
  const job = f.supervisor.table.require(run.image.pid).job
  f.supervisor.kill(run.image.pid, 9)
  run.image.unwound()
  run.resolved.resolve()
  await until(() => f.supervisor.jobRetired(job), "source retirement")
  // No staged successor outlives the source's retirement.
  for (const pid of run.successors) expect(f.alive(pid)).toBe(false)
  run.held.resolve()
  await run.first.admitted
  await run.second.admitted
  expect(readExecCompletion(run.first.completion)).toBeNull()
  expect(readExecCompletion(run.second.completion)!.result).toBe(-ProcessErrno.NOTSUP)
  f.hooks.onRequest = undefined
  await run.image.exit
  run.descriptors.dispose()
  await f.fs.drain()
  expect(f.lanes()).toBe(0)
  expect(f.dispatcherLanes()).toBe(0)
  expect(f.pageLanes()).toBe(0)
})

test("a refused replay of a command exec leaves its handoff, so quiescence waits for rollback", async () => {
  const f = await fixture(async () => 0, testReservations(), "command")
  const run = await overlappingExecs(f, "replay")
  expect(readExecCompletion(run.second.completion)!.result).toBe(-ProcessErrno.NOTSUP)
  expect(run.successors).toHaveLength(1)
  const successor = run.successors[0]!
  let quiescent = false
  cleanup.push(
    f.supervisor.onProcessQuiescent((event) => {
      if (event.pid === run.image.pid) quiescent = true
    }),
  )
  const exit = Promise.withResolvers<void>()
  cleanup.push(() => exit.resolve())
  let exitHeld = false
  f.hooks.onRequest = (req) => {
    if (req.type !== "exitProcess" || req.context !== successor) return
    exitHeld = true
    return exit.promise
  }
  f.supervisor.kill(run.image.pid, 9)
  run.image.unwound()
  await until(() => exitHeld, "held successor exit")
  // A later page request is answered while quiescence still waits for the rollback.
  await f.readFile("/kept")
  expect(quiescent).toBe(false)
  expect(f.alive(successor)).toBe(true)
  exit.resolve()
  await until(() => quiescent, "source quiescence")
  expect(f.alive(successor)).toBe(false)
  run.resolved.resolve()
  f.hooks.onRequest = undefined
  await run.first.admitted
  expect(readExecCompletion(run.first.completion)).toBeNull()
  run.descriptors.dispose()
})

test("a failed staging rollback after the source is killed fails the source's retirement", async () => {
  const f = await fixture()
  const { image, descriptors } = await keptSource(f)
  const job = f.supervisor.table.require(image.pid).job
  const attach = Promise.withResolvers<void>()
  cleanup.push(() => attach.resolve())
  const attaching = Promise.withResolvers<void>()
  let successor = 0
  f.hooks.onRequest = (req) => {
    if (req.type === "reserveExec") successor = req.childContext
    if (req.type !== "attachSpawnedLane") return
    attaching.resolve()
    return attach.promise
  }
  // The kernel answers the successor's exit with a failure and stays live.
  const exit = f.processTable.exitProcess
  f.processTable.exitProcess = (pid) =>
    pid === successor
      ? Promise.reject(new Error("injected exit failure"))
      : exit.call(f.processTable, pid)
  cleanup.push(() => {
    f.processTable.exitProcess = exit
  })
  const { completion, admitted } = f.exec(
    image,
    descriptors,
    request("cmd", [{ parent: 5, child: 1 }]),
  )
  await attaching.promise
  f.supervisor.kill(image.pid, 9)
  image.unwound()
  await until(() => !f.workers.includes(image.worker), "source worker stop")
  attach.resolve()
  await admitted.catch(() => {})
  const retirement = () => {
    try {
      return f.supervisor.jobRetired(job) ? "complete" : undefined
    } catch (error) {
      return error
    }
  }
  await until(() => retirement() !== undefined, "source retirement")
  // The successor's kernel record outlived the failed rollback: retirement reports the failure.
  expect(retirement()).toMatchObject({ errno: 29 })
  expect(f.alive(successor)).toBe(true)
  expect(String(f.diagnostics)).toContain("injected exit failure")
  expect(readExecCompletion(completion)).toBeNull()
  f.processTable.exitProcess = exit
  f.hooks.onRequest = undefined
  // The source still exits and its parent reaps it; only the retirement carries the failure.
  expect(await image.exit).toMatchObject({ kind: "signaled", code: 9 })
  descriptors.dispose()
})

/** The source's job retirement: complete, its failure, or undefined while pending. */
function retirementOf(f: Fixture, job: number): unknown {
  try {
    return f.supervisor.jobRetired(job) ? "complete" : undefined
  } catch (error) {
    return error
  }
}

/** A refused staging whose successor exit fails, so its rollback leaves the record alive. */
async function failedRollback(
  f: Fixture,
  image: Awaited<ReturnType<typeof keptSource>>["image"],
  descriptors: DescriptorTable,
) {
  let successor = 0
  f.hooks.onRequest = (req) => {
    if (req.type === "reserveExec") successor = req.childContext
  }
  const exit = f.processTable.exitProcess
  f.processTable.exitProcess = (pid) =>
    pid === successor
      ? Promise.reject(new Error("injected exit failure"))
      : exit.call(f.processTable, pid)
  const claim = f.processTable.claimSpawned
  f.processTable.claimSpawned = () => {
    throw new VfsErrnoError(Errno.ESRCH, "attach refused for the test")
  }
  try {
    const { completion, admitted } = f.exec(
      image,
      descriptors,
      request("cmd", [{ parent: 5, child: 1 }]),
    )
    await admitted.catch(() => {})
    await until(() => readExecCompletion(completion) !== null, "exec completion")
    expect(readExecCompletion(completion)!.result).toBe(-ProcessErrno.SRCH)
  } finally {
    f.processTable.claimSpawned = claim
    f.processTable.exitProcess = exit
    f.hooks.onRequest = undefined
  }
  return successor
}

// C2-FOLLOWUPS 1: a later exec of the same source must not hide the earlier leaked successor.
for (const later of ["refused", "committed"] as const)
  test(`a failed rollback still fails the source's retirement after a later ${later} exec`, async () => {
    const f = await fixture()
    const { image, descriptors } = await keptSource(f)
    const job = f.supervisor.table.require(image.pid).job
    const leaked = await failedRollback(f, image, descriptors)
    await until(() => String(f.diagnostics).includes("injected exit failure"), "cleanup report")
    expect(f.alive(leaked)).toBe(true)
    const next = request(later === "refused" ? "missing" : "cmd")
    const { completion, admitted } = f.exec(image, descriptors, next)
    await admitted.catch(() => {})
    await until(
      () => readExecCompletion(completion) !== null || image.worker.terminated,
      "second exec disposition",
    )
    expect(readExecCompletion(completion) === null).toBe(later === "committed")
    // A refused exec leaves the source running: kill it. A committed one runs the host
    // successor, which exits by itself.
    if (later === "refused") f.supervisor.kill(image.pid, 9)
    if (later === "refused") image.unwound()
    await until(() => retirementOf(f, job) !== undefined, "source retirement")
    expect(retirementOf(f, job)).toMatchObject({ errno: 29 })
    expect(f.alive(leaked)).toBe(true)
    descriptors.dispose()
  })

// C2-FOLLOWUPS 4: a filesystem worker fault during a command-scoped exec's staging.
test("a filesystem worker fault during a command exec's staging settles the exec and its cleanup", async () => {
  const f = await fixture(async () => 0, testReservations(), "command")
  const { image, descriptors } = await keptSource(f)
  const cloning = Promise.withResolvers<void>()
  f.hooks.onRequest = (req) => {
    if (req.type !== "reserveExec") return
    cloning.resolve()
    return new Promise<void>(() => {})
  }
  const { completion, admitted } = f.exec(
    image,
    descriptors,
    request("cmd", [{ parent: 5, child: 1 }]),
  )
  await cloning.promise
  // The kernel Worker faults during reservation.
  f.fake.onerror?.({ message: "injected kernel fault" } as ErrorEvent)
  await expect(f.readFile("/kept")).rejects.toThrow()
  await admitted.catch(() => {})
  await until(() => readExecCompletion(completion) !== null, "exec completion")
  expect(readExecCompletion(completion)!.result).toBeLessThan(0)
  f.hooks.onRequest = undefined
  const job = f.supervisor.table.require(image.pid).job
  f.supervisor.kill(image.pid, 9)
  image.unwound()
  // The source's retirement settles: complete, or failed with the staging's cleanup error.
  await until(() => retirementOf(f, job) !== undefined, "source retirement")
  descriptors.dispose()
})

test("a root's lane, registry and grant handed to its embedder keep their charges through disposal", async () => {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(256 * 1024 ** 2),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  // Finalization never runs, so only disposal could return a charge.
  const reservations = new SharedMemoryLedger(platform, undefined, () => ({
    register() {},
  })).openRuntime(platform)
  // The fixture adopts its root as an embedder does: a lane from `createIdentity`, a registry it
  // reads back, and no `stop`, so the runtime cannot prove that root's Worker is gone.
  const f = await fixture(async () => 0, reservations)
  expect(f.broker.rootControlGrant(f.root.pid).kind).toBe("bounded")
  await f.broker.dispose()
  await f.fs.dispose()
  reservations.dispose()
  // Control buffers of any origin wait for their receipts, so only the labels are compared.
  const kept = new Set(
    reservations
      .snapshot()
      .holders.filter((holder) => holder.state === "awaiting-collection")
      .map((holder) => holder.label),
  )
  expect(Array.from(kept).toSorted()).toEqual([
    "control",
    "filesystem-cell",
    "filesystem-root",
    "filesystem-slot-table",
    "owner-states",
    "pipe-registry",
  ])
})

for (const kernel of ["answers late", "fails"] as const)
  test(`a guest's lane returns only once the kernel released it, when the kernel ${kernel}`, async () => {
    const reservations = withheldFinalization()
    const f = await fixture(async () => 0, reservations)
    const image = await f.source()
    const charged = chargedLanes(reservations)
    // The exit acknowledgement only queues the kernel's release: hold it open.
    const host = Reflect.get(f.fs, "host") as { exitProcess(pid: number): Promise<void> }
    const exitProcess = host.exitProcess.bind(host)
    const release = Promise.withResolvers<void>()
    host.exitProcess = (pid) =>
      pid === image.identity.contextKey
        ? release.promise.then(() => exitProcess(pid))
        : exitProcess(pid)
    image.worker.emit({ type: "exit", code: 0, sleep: "atomics" })
    await image.exit
    // The physical stop finished, owner lane included, but the kernel may still have the lane
    // attached.
    await ownerLanesReturned(f)
    expect(chargedLanes(reservations)).toBe(charged)
    if (kernel === "answers late") {
      release.resolve()
      await until(() => chargedLanes(reservations) === charged - 1, "the lane's refund")
      return
    }
    // A failed release, with the kernel still running, proves nothing.
    release.reject(new Error("kernel lost"))
    await f.fs.drain().catch(() => {})
    expect(chargedLanes(reservations)).toBe(charged)
  })

test("an exec successor of an exposed process keeps its lane charged after it stops", async () => {
  const reservations = withheldFinalization()
  const f = await fixture(async () => 0, reservations)
  const successor = await execOnce(f, "retired", true)
  await ownerLanesReturned(f)
  await f.fs.drain()
  // Exec admits a new transport, which still reaches whoever holds the source's descriptions.
  expect(reservations.ownsBuffer("filesystem-root", successor.sab)).toBe(true)
})

for (const handedOut of [false, true])
  test(`an exited child's lane stays charged until its parent reaps it${handedOut ? ", and after once handed out" : ""}`, async () => {
    const reservations = withheldFinalization()
    const f = await fixture(async () => 0, reservations)
    const baseline = reservations.snapshot().availableBytes!
    const reap = Promise.withResolvers<void>()
    const image = await f.source(reap.promise)
    f.supervisor.kill(image.pid, 9)
    image.unwound()
    await until(() => !f.workers.includes(image.worker), "image stop")
    await ownerLanesReturned(f)
    await f.fs.drain()
    // A zombie keeps its admitted transport, lane included, which `transportFor` still serves.
    const served = admitted(f, image.pid)?.data as { filesystem?: VfsIdentity }
    expect(served.filesystem?.sab).toBe(image.identity.sab)
    expect(reservations.ownsBuffer("filesystem-root", image.identity.sab)).toBe(true)
    // The broker's public accessor hands the transport out, lane included.
    if (handedOut) f.broker.transportFor(image.pid)
    reap.resolve()
    await image.exit
    await f.fs.drain()
    if (!handedOut) return budgetReturns(reservations, baseline)
    expect(reservations.ownsBuffer("filesystem-root", image.identity.sab)).toBe(true)
  })

test("a memory group member's lanes are forgotten at its stop, never refunded", async () => {
  const reservations = withheldFinalization()
  const f = await fixture(async () => 0, reservations)
  const before = chargedLanes(reservations)
  const identity = f.fs.createPrivateIdentity()
  expect(chargedLanes(reservations)).toBe(before + 1)
  // Its stop is no exit proof: the Worker may still map the lane.
  f.fs.releaseLanes(identity, false)
  expect(chargedLanes(reservations)).toBe(before + 1)
  // Forgotten, so no later stop of the same pid can refund it either.
  f.fs.releaseLanes(identity, true)
  expect(chargedLanes(reservations)).toBe(before + 1)
})

test("a posted lane with an embedder kernel registers no kernel-retirement reaction when its ack fails or is absent", async () => {
  const reservations = withheldFinalization()
  const f = await fixture(async () => 0, reservations, "runtime", true)
  const retirement = (Reflect.get(f.fs, "kernelRetirement") as { promise: Promise<void> }).promise
  const counted = countThenReactions(retirement)
  try {
    // Failed exitProcess acknowledgement while the kernel is still running.
    const image = await f.source()
    const host = Reflect.get(f.fs, "host") as { exitProcess(pid: number): Promise<void> }
    const exitProcess = host.exitProcess.bind(host)
    host.exitProcess = (pid) =>
      pid === image.identity.contextKey
        ? Promise.reject(new Error("ack unavailable"))
        : exitProcess(pid)
    image.worker.emit({ type: "exit", code: 0, sleep: "atomics" })
    await image.exit
    await ownerLanesReturned(f)
    await f.fs.drain()
    expect(counted.reactions()).toBe(0)

    // Posted lane retired without any kernel exitProcess acknowledgement.
    const direct = f.fs.createPrivateIdentity()
    const connection = f.fs.connect(direct)
    connection.port.close()
    f.fs.releaseLanes(direct)
    await f.fs.drain()
    expect(counted.reactions()).toBe(0)
  } finally {
    counted.restore()
  }
})

test("a refused spawn's lane never reaches the spare pool while its transport is served, and returns once it drops", async () => {
  const reservations = withheldFinalization()
  const f = await fixture(async () => 0, reservations)
  const baseline = reservations.snapshot().availableBytes!
  const reserve = f.supervisor.reserveAdmittedSpawn.bind(f.supervisor)
  // The page admitted the child's transport; its supervisor reservation then refuses once.
  let refused: { pid: number; sab: SharedArrayBuffer } | undefined
  f.supervisor.reserveAdmittedSpawn = (...args) => {
    f.supervisor.reserveAdmittedSpawn = reserve
    const data = admitted(f, args[2].pid!)?.data as { filesystem: VfsIdentity }
    refused = { pid: args[2].pid!, sab: data.filesystem.sab }
    throw new Error("reservation refused")
  }
  // Whenever a lane joins the pool, no admitted transport may still serve it.
  const pooledWhileServed: SharedArrayBuffer[] = []
  const spares = Reflect.get(f.fs, "spareLanes") as SharedArrayBuffer[]
  const pooled = spyOn(spares, "push").mockImplementation((...lanes) => {
    const data = refused && (admitted(f, refused.pid)?.data as { filesystem?: VfsIdentity })
    for (const lane of lanes) if (data?.filesystem?.sab === lane) pooledWhileServed.push(lane)
    return Array.prototype.push.apply(spares, lanes)
  })
  try {
    await f.source().catch(() => {})
    await f.fs.drain()
  } finally {
    pooled.mockRestore()
  }
  expect(refused).toBeDefined()
  expect(pooledWhileServed).toEqual([])
  // The refused transport is gone, and nothing handed it out: its lane's charge came back.
  await until(() => admitted(f, refused!.pid) === undefined, "the refused transport drop")
  expect(spares.includes(refused!.sab)).toBe(false)
  expect(reservations.ownsBuffer("filesystem-root", refused!.sab)).toBe(false)
  await budgetReturns(reservations, baseline)
})

test("a lane attached after a refused spawn's transport was served stays charged", async () => {
  const reservations = withheldFinalization()
  const f = await fixture(async () => 0, reservations)
  // The child's attach waits while the page refuses its admission and publishes the transport.
  const held = Promise.withResolvers<void>()
  const attach = f.fs.attachSpawned.bind(f.fs)
  f.fs.attachSpawned = async (template, child, park) => {
    await held.promise
    return attach(template, child, park)
  }
  const commands = Reflect.get(f.broker, "commands") as {
    checkAdmission(transport: WorkerProcessTransport): void
  }
  const check = commands.checkAdmission.bind(commands)
  let refused: WorkerProcessTransport | undefined
  commands.checkAdmission = (transport) => {
    commands.checkAdmission = check
    refused = transport
    throw new Error("admission refused")
  }
  const spawning = f.source().catch(() => {})
  await until(
    () => refused !== undefined && admitted(f, refused.pid) === refused,
    "the refused transport's publication",
  )
  // The broker's public accessor hands the transport out before the attach added a lane.
  const served = f.broker.transportFor(refused!.pid)!
  expect((served.data as { filesystem?: VfsIdentity } | undefined)?.filesystem).toBeUndefined()
  held.resolve()
  await spawning
  await until(() => admitted(f, refused!.pid) === undefined, "the refused transport drop")
  await f.fs.drain()
  // The embedder's transport now names the lane the attach added.
  const lane = (served.data as { filesystem?: VfsIdentity }).filesystem
  expect(lane).toBeDefined()
  expect(reservations.ownsBuffer("filesystem-root", lane!.sab)).toBe(true)
})

test("broker disposal tells the held lanes about every transport it drops", async () => {
  const reservations = withheldFinalization()
  const f = await fixture(async () => 0, reservations)
  const reap = Promise.withResolvers<void>()
  const image = await f.source(reap.promise)
  f.supervisor.kill(image.pid, 9)
  image.unwound()
  await until(() => !f.workers.includes(image.worker), "image stop")
  await ownerLanesReturned(f)
  await f.fs.drain()
  // The zombie's transport holds its lane until a reap that never comes.
  expect(f.broker.transportFor(image.pid)).toBeDefined()
  const options = Reflect.get(Reflect.get(f.broker, "transport"), "options") as {
    onTransportChanged(pid: number): void
  }
  const changed: number[] = []
  const onTransportChanged = options.onTransportChanged
  options.onTransportChanged = (pid) => {
    changed.push(pid)
    onTransportChanged(pid)
  }
  await f.broker.dispose().catch(() => {})
  expect(f.broker.transportFor(image.pid)).toBeUndefined()
  expect(changed).toContain(image.pid)
})

/** Every error inside `error`, through nested AggregateErrors. */
function failuresIn(error: unknown): unknown[] {
  if (!(error instanceof AggregateError)) return [error]
  return error.errors.flatMap((inner: unknown) => failuresIn(inner))
}

/**
 * An adopted root and an unreaped child, both holding transports, with the worker broker's
 * transport listener and, optionally, its pump and the supervisor's disposal made to throw.
 */
async function failingDisposal(options: { pump?: boolean; supervisor?: boolean } = {}) {
  const reservations = withheldFinalization()
  const f = await fixture(async () => 0, reservations)
  const reap = Promise.withResolvers<void>()
  const image = await f.source(reap.promise)
  f.supervisor.kill(image.pid, 9)
  image.unwound()
  await until(() => !f.workers.includes(image.worker), "image stop")
  expect(admitted(f, f.root.pid)).toBeDefined()
  expect(admitted(f, image.pid)).toBeDefined()
  const transports = Reflect.get(f.broker, "transport") as {
    pump(): void
    dropBinding(pid: number): void
  }
  const listener = Reflect.get(transports, "options") as { onTransportChanged(pid: number): void }
  const onTransportChanged = listener.onTransportChanged
  const listenerFailure = new Error("listener failed")
  let thrown = false
  listener.onTransportChanged = (pid) => {
    if (!thrown) {
      thrown = true
      throw listenerFailure
    }
    onTransportChanged(pid)
  }
  // As a collected child's transport is dropped by the pump disposal runs first.
  if (options.pump) transports.pump = () => transports.dropBinding(image.pid)
  const supervisorFailure = new Error("supervisor listener failed")
  const supervisor = Reflect.get(f.broker, "supervisor") as { dispose(): void }
  const disposeSupervisor = supervisor.dispose.bind(supervisor)
  // A supervisor disposes once: a listener failing during it throws only from the first call.
  if (options.supervisor)
    supervisor.dispose = () => {
      supervisor.dispose = disposeSupervisor
      disposeSupervisor()
      throw supervisorFailure
    }
  const first = await f.broker.dispose().then(
    () => undefined,
    (error: unknown) => error,
  )
  await f.broker.dispose().catch(() => {})
  expect(thrown).toBe(true)
  // Disposal finished every step: both transports dropped, unsubscribed, pipes disposed.
  expect(admitted(f, f.root.pid)).toBeUndefined()
  expect(admitted(f, image.pid)).toBeUndefined()
  expect(Reflect.get(transports, "stopListening")).toBeUndefined()
  expect(Reflect.get(Reflect.get(f.broker, "pipes"), "disposed")).toBe(true)
  return { failures: failuresIn(first), listenerFailure, supervisorFailure }
}

test("broker disposal finishes its teardown when a transport listener throws", async () => {
  const { failures, listenerFailure } = await failingDisposal()
  expect(failures).toEqual([listenerFailure])
})

test("broker disposal reports both a transport listener's and the supervisor's failure", async () => {
  const { failures, listenerFailure, supervisorFailure } = await failingDisposal({
    supervisor: true,
  })
  expect(failures).toEqual([listenerFailure, supervisorFailure])
})

test("broker disposal finishes its teardown when a transport its pump drops throws", async () => {
  const { failures, listenerFailure } = await failingDisposal({ pump: true })
  expect(failures).toEqual([listenerFailure])
})

test("a lane handed out through the broker's transportFor stays charged after a refusal", async () => {
  const reservations = withheldFinalization()
  const f = await fixture(async () => 0, reservations)
  const reserve = f.supervisor.reserveAdmittedSpawn.bind(f.supervisor)
  // A caller of the exported broker keeps the admitted child's transport; admission then refuses.
  let kept: { pid: number; sab: SharedArrayBuffer } | undefined
  f.supervisor.reserveAdmittedSpawn = (...args) => {
    f.supervisor.reserveAdmittedSpawn = reserve
    const data = f.broker.transportFor(args[2].pid!)?.data as { filesystem: VfsIdentity }
    kept = { pid: args[2].pid!, sab: data.filesystem.sab }
    throw new Error("reservation refused")
  }
  await f.source().catch(() => {})
  await until(() => admitted(f, kept!.pid) === undefined, "the refused transport drop")
  await f.fs.drain()
  expect(reservations.ownsBuffer("filesystem-root", kept!.sab)).toBe(true)
})

test("the broker refuses a filesystem that releases lanes without recording their exposure, charging nothing", async () => {
  const reservations = withheldFinalization()
  const f = await fixture(async () => 0, reservations)
  const options = Reflect.get(f.broker, "options") as BrowserProcessBrokerOptions
  const filesystem = { ...options.filesystem, exposeProcess: undefined }
  const available = reservations.snapshot().availableBytes
  expect(() => new BrowserProcessBroker({ ...options, filesystem })).toThrow(
    "A filesystem that releases lanes must record their exposure",
  )
  // Refused before the process owner's fault cell or anything else was allocated.
  expect(reservations.snapshot().availableBytes).toBe(available)
})

async function startWithheldExec(f: Fixture, target = "cmd") {
  const image = await f.source()
  image.worker.withholdClose = true
  const descriptors = new DescriptorTable()
  const { completion, admitted } = f.exec(image, descriptors, request(target))
  await admitted
  await until(() => image.worker.terminated, "predecessor stop")
  expect(readExecCompletion(completion)).toBeNull()
  return { image, descriptors }
}

function declaredGuestMemories(reservations: RuntimeReservations) {
  return reservations
    .snapshot()
    .holders.filter((holder) => holder.label === "guest-memory" && holder.declaredBytes > 0)
}

function guestControls(reservations: RuntimeReservations): number {
  return reservations.snapshot().holders.filter((holder) => holder.label === "guest-control").length
}

async function expectWithheldChargesThenRefund(
  f: Fixture,
  reservations: RuntimeReservations,
  image: Awaited<ReturnType<Fixture["source"]>>,
  baselineControls: number,
  label: string,
): Promise<void> {
  expect(declaredGuestMemories(reservations)).toHaveLength(1)
  expect(guestControls(reservations)).toBe(baselineControls + 1)
  expect(reservations.ownsBuffer("filesystem-root", image.identity.sab)).toBe(true)
  image.worker.deliverClose()
  await f.fs.drain()
  await until(() => declaredGuestMemories(reservations).length === 0, label)
  expect(guestControls(reservations)).toBe(baselineControls)
  expect(reservations.ownsBuffer("filesystem-root", image.identity.sab)).toBe(false)
}

test("kill while exec waits on outgoing exit proof settles immediately and keeps outgoing charges until proof", async () => {
  const reservations = withheldFinalization()
  let cmdRuns = 0
  const f = await fixture(async () => {
    cmdRuns++
    return 0
  }, reservations)
  const baselineControls = guestControls(reservations)
  const { image, descriptors } = await startWithheldExec(f)
  try {
    expect(cmdRuns).toBe(0)
    expect(declaredGuestMemories(reservations)).toHaveLength(1)
    f.supervisor.kill(image.pid, 9)
    const exit = await image.exit
    expect(exit).toMatchObject({ kind: "signaled", code: 9 })
    expect(cmdRuns).toBe(0)
    // Cancellation ends only the exec wait; outgoing charges stay held until exit proof arrives.
    await expectWithheldChargesThenRefund(
      f,
      reservations,
      image,
      baselineControls,
      "late exit proof refunds outgoing charges",
    )
  } finally {
    descriptors.dispose()
  }
})

test("disposal while exec waits on outgoing exit proof settles without hanging and keeps charges across disposal", async () => {
  const reservations = withheldFinalization()
  let cmdRuns = 0
  const f = await fixture(async () => {
    cmdRuns++
    return 0
  }, reservations)
  const baselineControls = guestControls(reservations)
  const { image, descriptors } = await startWithheldExec(f)
  try {
    expect(cmdRuns).toBe(0)
    // Disposal must settle cleanly even when the outgoing Worker never emits close.
    await f.broker.dispose()
    await f.fs.dispose()
    reservations.dispose()
    expect(cmdRuns).toBe(0)
    expect(declaredGuestMemories(reservations)).toHaveLength(1)
    expect(guestControls(reservations)).toBe(baselineControls + 1)
    // Delivering late proof after disposal still refunds the outgoing Worker's reservations.
    image.worker.deliverClose()
    expect(declaredGuestMemories(reservations)).toEqual([])
    expect(guestControls(reservations)).toBe(baselineControls)
  } finally {
    descriptors.dispose()
  }
})

test("a withheld physical exit keeps the caller charged and prevents successor entry", async () => {
  const reservations = withheldFinalization()
  let cmdRuns = 0
  const f = await fixture(async () => ++cmdRuns, reservations)
  const { image, descriptors } = await startWithheldExec(f)
  try {
    await f.fs.drain()
    expect(cmdRuns).toBe(0)
    expect(declaredGuestMemories(reservations)).toHaveLength(1)
    expect(f.alive(image.identity.contextKey)).toBe(true)
    image.worker.deliverClose()
    expect(await image.exit).toMatchObject({ kind: "exited", code: 1 })
    expect(cmdRuns).toBe(1)
    expect(f.alive(image.identity.contextKey)).toBe(false)
    expect(declaredGuestMemories(reservations)).toHaveLength(0)
  } finally {
    image.worker.deliverClose()
    descriptors.dispose()
  }
})

function siblingLane(f: Fixture, identity: VfsIdentity) {
  const connection = f.fs.connectSibling(identity)
  const client = new VfsGuestClient({
    laneId: connection.laneId,
    sab: connection.sab,
    doorbellPort: connection.port,
    ownerEpoch: connection.ownerEpoch,
    caller: connection.caller,
    slotTable: connection.slotTable,
  })
  cleanup.push(() => {
    client.close()
    return f.fs.detachLane(connection)
  })
  return client
}

test("exact exec snapshots kernel descriptors and cwd after executable resolution", async () => {
  const f = await fixture()
  const image = await f.source()
  const context = image.identity.contextKey
  const source = f.processTable.requireProcess(context)
  const kept = await f.openKernelFile(context, "/kept")
  const keptId = source.fds.require(kept).ofd.id
  const dropped = await f.openKernelFile(context, "/dropped")
  const alias = 17
  const sibling = siblingLane(f, image.identity)
  await sibling.mkdir("/changed")
  const original = f.registry.resolve.bind(f.registry)
  f.registry.resolve = async (...args) => {
    const resolved = await original(...args)
    await sibling.dup2(kept, alias)
    source.fds.setFdFlags(dropped, FD_FLAG_CLOEXEC)
    await sibling.chdir("/changed")
    return resolved
  }
  let successor = 0
  f.hooks.onRequest = (req) => {
    if (req.type === "attachSpawnedLane") successor = req.context
  }
  const { completion, admitted } = f.exec(image, new DescriptorTable(), {
    ...request("next"),
    exactDescriptors: true,
  })
  await admitted
  await until(() => image.worker.terminated, "predecessor stop")
  expect(readExecCompletion(completion)).toBeNull()
  const child = f.processTable.requireProcess(successor)
  expect(child.fds.get(alias)?.ofd.id).toBe(keptId)
  expect(child.fds.get(dropped)).toBeUndefined()
  expect(await f.processTable.reconstructCwd(successor)).toBe("/changed")
  await until(() => f.workers.some((worker) => worker !== image.worker), "next image")
  const next = f.workers.find((worker) => worker !== image.worker)!
  const transport = next.request.runtimeProcess as WorkerProcessTransport
  expect(transport.bindings.map((binding) => binding.fd)).toEqual([kept, alias])
  expect(transport.cwd).toBe("/changed")
  expect(declaredGuestMemories(f.reservations)).toHaveLength(1)
})

test("a refused reservation leaves both source lanes usable and the descriptor unchanged", async () => {
  const f = await fixture()
  const image = await f.source()
  const sibling = siblingLane(f, image.identity)
  const fd = await sibling.open("/shared", { access: "readwrite", create: true })
  const source = f.processTable.requireProcess(image.identity.contextKey)
  const before = source.fds.describe(fd)
  const descriptors = new DescriptorTable()
  descriptors.openAt(5, { kind: "file", handle: fd + 1, append: false }, ALL_RIGHTS, 0n)
  const { completion, admitted } = f.exec(
    image,
    descriptors,
    request("next", [{ parent: 5, child: 1 }]),
  )
  await admitted
  await until(() => readExecCompletion(completion) !== null, "descriptor refusal")
  expect(readExecCompletion(completion)?.result).toBe(-ProcessErrno.BADF)
  expect(source.fds.describe(fd)).toEqual(before)
  expect(image.worker.terminated).toBe(false)
  expect(await sibling.writev(fd, [encoder.encode("alive")])).toBe(5)
  expect(await f.readFile("/shared")).toBe("alive")
  descriptors.dispose()
  const retry = f.exec(image, new DescriptorTable(), request("cmd"))
  await retry.admitted
  await until(() => image.worker.terminated, "predecessor stop")
  expect(readExecCompletion(retry.completion)).toBeNull()
  await image.exit
})

test("a Preview 1 ticket refusal precedes populate and leaves the source free to retry", async () => {
  const reservations = withheldFinalization()
  const f = await fixture(async () => 0, reservations)
  const image = await f.source()
  const available = reservations.snapshot().availableBytes!
  const lane = VFS_LANE_BYTES + VFS_SLOT_TABLE_BYTES + 2 * VFS_CELL_BYTES + PARK_LANE_BYTES
  const filler = reservations.buffer("control", {
    kind: "fixed-buffer",
    length: bytes(available - lane),
  })
  const operations: string[] = []
  f.hooks.onRequest = (req) => {
    operations.push(req.type)
  }
  const attempt = async (target: string) => {
    const { completion, admitted } = f.exec(image, new DescriptorTable(), request(target))
    await admitted
    await until(
      () => image.worker.terminated || readExecCompletion(completion) !== null,
      "image ticket",
    )
    return readExecCompletion(completion)?.result
  }
  expect(await attempt("next")).toBe(-ProcessErrno.NOMEM)
  expect(operations).toContain("attachSpawnedLane")
  expect(operations).not.toContain("populateExec")
  expect(image.worker.terminated).toBe(false)
  expect(declaredGuestMemories(reservations)).toHaveLength(1)
  expect(await attempt("cmd")).toBeUndefined()
  await image.exit
  expect(filler.byteLength).toBe(available - lane)
})

test("cancellation joins an in-flight snapshot and refunds the unlaunched image", async () => {
  const reservations = withheldFinalization()
  const f = await fixture(async () => 0, reservations)
  const image = await f.source()
  const snapshot = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  cleanup.push(() => release.resolve())
  let successor = 0
  f.hooks.onRequest = (req) => {
    if (req.type !== "populateExec") return
    successor = req.context
    snapshot.resolve()
    return release.promise
  }
  const { completion, admitted } = f.exec(image, new DescriptorTable(), request("next"))
  await snapshot.promise
  expect(declaredGuestMemories(reservations)).toHaveLength(2)
  f.supervisor.kill(image.pid, 9)
  image.unwound()
  await f.readFile("/proc/meminfo")
  expect(readExecCompletion(completion)).toBeNull()
  release.resolve()
  await admitted
  await image.exit
  await f.fs.drain()
  expect(f.alive(successor)).toBe(false)
  expect(declaredGuestMemories(reservations)).toHaveLength(0)
  expect(f.workers).toHaveLength(0)
})

test("a refused threaded successor can retry the same generation before collection", async () => {
  // Three control grants plus both shared maxima already fill the usual 256 MiB before lanes.
  const reservations = withheldFinalization(512)
  let refuse = true
  const f = await fixture(async () => 0, {
    ...reservations,
    admit(plan) {
      if (plan.guest.kind === "shared-alias" && refuse) {
        refuse = false
        throw new ProcessError(ProcessErrno.NOMEM, "ticket refused after backing admission")
      }
      return reservations.admit(plan)
    },
  })
  const threadSource = guestModule({
    imports: [{ module: "wasi", name: "thread-spawn", params: [0x7f] }],
  })
  const threaded = new WebAssembly.Module(threadSource)
  declareThreadModule(threaded, inspectThreadSource(threadSource)!)
  f.registry.register("threaded", {
    adapter: "fixture",
    module: threaded,
    interruptible: true,
    execution: {
      kind: "guest",
      preview1: true,
      launch: () => {
        throw new Error("not launched")
      },
    },
  })
  const image = await f.source()
  const attempt = async () => {
    const { completion, admitted } = f.exec(image, new DescriptorTable(), request("threaded"))
    await admitted
    await until(
      () => image.worker.terminated || readExecCompletion(completion) !== null,
      "threaded successor",
    )
    return readExecCompletion(completion)?.result
  }
  expect(await attempt()).toBe(-ProcessErrno.NOMEM)
  expect(reservations.snapshot().sharedGuests).toMatchObject([
    { phase: "awaiting-collection", fence: "passed" },
  ])
  image.worker.withholdClose = true
  expect(await attempt()).toBeUndefined()
  const [first, next] = reservations.snapshot().sharedGuests
  expect(next!.id).not.toBe(first!.id)
  expect(next!.owner).toEqual(first!.owner)
  expect(next!.phase).toBe("live")
  expect(next!.aliases.reserved).toBe(1)
  expect(f.diagnostics).toEqual([])
  f.supervisor.kill(image.pid, 9)
  image.worker.deliverClose()
  image.unwound()
  await image.exit
})

/** A real owner, lane and permit per Worker. The test controls when each Worker answers. */
async function threadedSource(f: Fixture, siblings: number) {
  const bytes = guestModule({ imports: [{ module: "wasi", name: "thread-spawn", params: [0x7f] }] })
  const threaded = new WebAssembly.Module(bytes)
  declareThreadModule(threaded, inspectThreadSource(bytes)!)
  f.registry.register("parallel", {
    adapter: "fixture",
    module: threaded,
    interruptible: true,
    execution: { kind: "guest", preview1: true, launch: f.launchImage },
  })
  const main = await f.source(undefined, "parallel")
  claimBootstrap(main.worker.request.runtimeProcess)
  const owner = main.worker.request.processOwner!
  const lane = new OwnerRequestLane(owner, owner.doorbell, owner.kick)
  for (let index = 0; index < siblings; index++) {
    const id = lane.publish(encodeOwnerThreadSpawn(index))
    await until(() => f.workers.length === index + 2, "secondary Worker construction")
    const worker = f.workers[index + 1]!
    claimBootstrap(worker.request.runtimeProcess)
    const park = new Int32Array(worker.request.parkLane!)
    await until(() => Atomics.load(park, ParkLaneWord.PERMIT) === PermitState.GRANTED, "grant")
    worker.emit({ type: WorkerMessageType.THREAD_STARTED })
    await until(() => lane.result(id) !== undefined, "spawn reply")
    expect(lane.result(id)).toBe(worker.request.threadEntry!.tid)
  }
  return main
}

function imageLane(worker: Fixture["workers"][number]) {
  const connection = worker.request.filesystem
  const client = new VfsGuestClient({ ...connection, doorbellPort: connection.port })
  cleanup.push(() => client.close())
  return client
}

async function threadedSnapshot(secondary: boolean) {
  const f = await fixture(async () => 0, withheldFinalization(512))
  const main = await threadedSource(f, 2)
  const caller = secondary ? f.workers[1]! : main.worker
  const pinned = secondary ? main.worker : f.workers[1]!
  const changing = f.workers[2]!
  const pinning = imageLane(pinned)
  const writer = imageLane(changing)
  const context = main.identity.contextKey
  const table = f.processTable.requireProcess(context).fds
  const kept = await f.openKernelFile(context, "/kept")
  const original = table.require(kept).ofd.id
  const target = 17
  const dropped = await f.openKernelFile(context, "/dropped")
  const rival = siblingLane(f, (f.root.data as { filesystem: VfsIdentity }).filesystem)
  const file = await rival.open("/kept", { access: "read" })
  const other = await rival.open("/dropped", { access: "read" })
  const lock = { style: "posix", type: "exclusive", start: 0n, length: 8n } as const
  await writer.fcntlLock(kept, lock)
  await writer.fcntlLock(dropped, lock)
  const competing = () => rival.fcntlGetLock(file, lock)
  expect((await competing())?.pid).toBe(main.pid)
  const before = f.exec({ ...main, worker: caller }, new DescriptorTable(), request("missing"))
  await until(() => readExecCompletion(before.completion) !== null, "pre-seal refusal")
  expect(readExecCompletion(before.completion)?.result).toBe(-44)
  await writer.mkdir("/changed")
  expect(await pinning.getcwd()).toEqual(encoder.encode("/"))
  expect((await competing())?.pid).toBe(main.pid)

  let retired = 0
  const pipe = new CanonicalOfd(
    { kind: "pipe-end", endpointId: 101, direction: "write" },
    { onLastRef: () => retired++ },
  )
  table.installAt(target, pipe, { cloexec: true })
  expect(pinning.pinSlot(target, SlotKind.PIPE)?.descId).toBe(pipe.slotDescId)
  const resolve = f.registry.resolve.bind(f.registry)
  f.registry.resolve = async (...args) => {
    const resolved = await resolve(...args)
    expect(await writer.dup2(kept, target)).toBe(target)
    table.setFdFlags(dropped, FD_FLAG_CLOEXEC)
    await writer.chdir("/changed")
    return resolved
  }
  const detach = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const revoked = new Set<number>()
  let populated = false
  f.hooks.onRequest = (req) => {
    if (req.type === "populateExec") populated = true
    if (req.type !== "detachLane" || req.releasePin !== false) return
    revoked.add(req.laneId)
    if (req.laneId !== changing.request.filesystem.laneId) return
    detach.resolve()
    return release.promise
  }
  pinned.withholdClose = true
  const { completion } = f.exec({ ...main, worker: caller }, new DescriptorTable(), {
    ...request("next"),
    exactDescriptors: true,
  })
  try {
    await detach.promise
    await until(() => pinned.terminated, "noncaller native stop")
    expect(revoked).toEqual(
      new Set([pinned.request.filesystem.laneId, changing.request.filesystem.laneId]),
    )
    expect(readArbiter(workerProcessState(main.transport).signals.arbiter)).toEqual({
      kind: ArbiterState.EXECING,
      tid: caller.request.threadEntry?.tid ?? 1,
    })
    expect(caller.terminated).toBe(false)
    expect(retired).toBe(0)
    expect(populated).toBe(false)
    pinned.deliverClose()
    await until(() => retired === 1, "pinned endpoint retirement before snapshot")
    expect(populated).toBe(false)
    release.resolve()
    const next = () => f.workers.find((worker) => worker.request.runtimeProcess?.generation === 2)
    await until(() => next() !== undefined, "successor")
    expect(caller.terminated).toBe(true)
    expect(readExecCompletion(completion)).toBeNull()
    const successor = next()!.request.runtimeProcess!
    expect(successor.bindings.map(({ fd }) => fd)).toEqual([kept, target])
    expect(successor.cwd).toBe("/changed")
    expect(
      f.processTable.requireProcess(next()!.request.filesystem.contextKey).fds.require(target).ofd
        .id,
    ).toBe(original)
    expect((await competing())?.pid).toBe(main.pid)
    expect(await rival.fcntlGetLock(other, lock)).toBeUndefined()
    next()!.emit({ type: WorkerMessageType.EXIT, code: 7 })
    expect(await main.exit).toMatchObject({ code: 7 })
    expect(await competing()).toBeUndefined()
    expect(f.diagnostics).toEqual([])
  } finally {
    pinned.deliverClose()
    release.resolve()
  }
}

for (const secondary of [false, true])
  test(`exec snapshots committed sibling dup2 after pin and lane settlement (secondary=${secondary})`, () =>
    threadedSnapshot(secondary))

test("quiescing a pending sibling dup2 before the kernel claims it keeps the original slot", async () => {
  const f = await fixture(async () => 0, withheldFinalization(512))
  const main = await threadedSource(f, 1)
  const other = f.workers[1]!
  const lane = imageLane(other)
  await lane.getcwd()
  const table = f.processTable.requireProcess(main.identity.contextKey).fds
  const from = await f.openKernelFile(main.identity.contextKey, "/from")
  const to = await f.openKernelFile(main.identity.contextKey, "/to")
  const before = table.require(to).ofd.id
  const revoke = f.fs.revokeLane.bind(f.fs)
  const reply = Promise.withResolvers<unknown>()
  f.fs.revokeLane = (identity) => {
    if (identity.laneId === other.request.filesystem.laneId) {
      // The real dispatcher shares this turn's event loop. Publication rings its
      // doorbell, then detach wins before the dispatcher can claim the request.
      void lane.dup2(from, to).then(reply.resolve, reply.resolve)
    }
    return revoke(identity)
  }
  const { completion } = f.exec(main, new DescriptorTable(), {
    ...request("next"),
    exactDescriptors: true,
  })
  expect(await reply.promise).toBeInstanceOf(Error)
  const next = () => f.workers.find((worker) => worker.request.runtimeProcess?.generation === 2)
  await until(() => next() !== undefined, "successor after cancelled dup2")
  const record = f.processTable.requireProcess(next()!.request.filesystem.contextKey)
  expect(record.fds.require(to).ofd.id).toBe(before)
  expect(readExecCompletion(completion)).toBeNull()
  next()!.emit({ type: WorkerMessageType.EXIT, code: 0 })
  expect(await main.exit).toMatchObject({ code: 0 })
})

test("a late competing exec cannot release the sealed command handoff while a sibling stops", async () => {
  const f = await fixture(async () => 0, withheldFinalization(512), "command")
  const main = await threadedSource(f, 1)
  const sibling = f.workers[1]!
  const state = workerProcessState(main.transport)
  const handoff = commandExecTransfer(main.transport)!
  let snapshots = 0
  f.hooks.onRequest = (req) => {
    if (req.type === "populateExec") snapshots++
  }
  sibling.withholdClose = true
  const first = f.exec(main, new DescriptorTable(), request("next"))
  try {
    await until(() => sibling.terminated, "sibling stop before snapshot")
    expect(readArbiter(state.signals.arbiter).kind).toBe(ArbiterState.EXECING)
    const replay = new SharedArrayBuffer(EXEC_COMPLETION_BYTES)
    main.worker.emit({
      ...first.message,
      transport: { ...first.message.transport },
      completion: replay,
    })
    await f.readFile("/proc/meminfo")
    expect(controlLoad(handoff)).toBe(2)
    expect(readExecCompletion(replay)).toBeNull()
    expect(snapshots).toBe(0)
    f.supervisor.kill(main.pid, 9)
    sibling.deliverClose()
    expect(await main.exit).toMatchObject({ kind: "signaled", code: 9 })
    expect(snapshots).toBe(0)
    expect(readExecCompletion(first.completion)).toBeNull()
    expect(f.workers).toHaveLength(0)
  } finally {
    sibling.deliverClose()
  }
})

test("a failed sibling detach after seal kills the process and rolls back its reserved image", async () => {
  const f = await fixture(async () => 0, withheldFinalization(512))
  const main = await threadedSource(f, 1)
  const sibling = f.workers[1]!
  const detach = f.fs.detachLane.bind(f.fs)
  f.fs.detachLane = async (identity) => {
    await detach(identity)
    if (identity.laneId === sibling.request.filesystem.laneId) throw new Error("lost detach proof")
  }
  let successor = 0
  f.hooks.onRequest = (req) => {
    if (req.type === "reserveExec") successor = req.childContext
  }
  const { completion } = f.exec(main, new DescriptorTable(), request("next"))
  expect(await main.exit).toMatchObject({ kind: "signaled", code: 9 })
  expect(readExecCompletion(completion)).toBeNull()
  expect(successor).toBeGreaterThan(0)
  expect(f.alive(successor)).toBe(false)
  expect(f.workers).toHaveLength(0)
  expect(f.reservations.snapshot().sharedGuests[0]?.phase).toBe("debt")
})

test("SIGKILL during successor publication joins the kernel acknowledgement before discarding", async () => {
  const f = await fixture()
  const image = await f.source()
  const publishing = Promise.withResolvers<number>()
  const release = Promise.withResolvers<void>()
  const record = f.supervisor.table.require(image.pid)
  f.hooks.onRequest = (req) => {
    if (req.type !== "publishProcess") return
    publishing.resolve(req.context)
    return release.promise
  }
  const { completion } = f.exec(image, new DescriptorTable(), request("next"))
  try {
    const successor = await publishing.promise
    expect(image.worker.terminated).toBe(true)
    f.supervisor.kill(image.pid, 9)
    await f.readFile("/proc/meminfo")
    expect(f.alive(successor)).toBe(true)
    expect(f.workers).toHaveLength(0)
    release.resolve()
    expect(await image.exit).toMatchObject({ kind: "signaled", code: 9 })
    await record.stopping?.complete
    expect(f.alive(successor)).toBe(false)
    expect(readExecCompletion(completion)).toBeNull()
    expect(f.workers).toHaveLength(0)
  } finally {
    release.resolve()
  }
})

test("proc_exit selected during noncaller settlement wins before snapshot even before exit publication", async () => {
  const f = await fixture(async () => 0, withheldFinalization(512))
  const main = await threadedSource(f, 1)
  const outcome = workerProcessState(main.transport).signals.outcome
  const sibling = f.workers[1]!
  const revoke = f.fs.revokeLane.bind(f.fs)
  let snapshots = 0
  f.fs.revokeLane = (identity) => {
    if (identity.laneId === sibling.request.filesystem.laneId)
      selectOutcome(outcome, { kind: "exited", code: 17 })
    return revoke(identity)
  }
  f.hooks.onRequest = (req) => {
    if (req.type === "populateExec") snapshots++
  }
  const { completion } = f.exec(main, new DescriptorTable(), request("next"))
  expect(await main.exit).toMatchObject({ kind: "exited", code: 17 })
  expect(readExecCompletion(completion)).toBeNull()
  expect(snapshots).toBe(0)
  expect(f.workers).toHaveLength(0)
})

test("explicit exec keeps locks through remapped files and releases locks for omitted files", async () => {
  const f = await fixture()
  const main = await f.source()
  const writer = imageLane(main.worker)
  const rival = siblingLane(f, (f.root.data as { filesystem: VfsIdentity }).filesystem)
  const context = main.identity.contextKey
  const kept = await f.openKernelFile(context, "/remapped")
  const omitted = await f.openKernelFile(context, "/omitted")
  const lock = { style: "posix", type: "exclusive", start: 0n, length: 4n } as const
  await writer.fcntlLock(kept, lock)
  await writer.fcntlLock(omitted, lock)
  const rivalKept = await rival.open("/remapped", { access: "read" })
  const rivalOmitted = await rival.open("/omitted", { access: "read" })
  expect((await rival.fcntlGetLock(rivalOmitted, lock))?.pid).toBe(main.pid)
  const table = new DescriptorTable()
  cleanup.push(() => table.dispose())
  table.openAt(5, { kind: "file", handle: kept, append: true }, ALL_RIGHTS, 0n)
  const { completion } = f.exec(main, table, request("next", [{ parent: 5, child: 11 }]))
  const next = () => f.workers.find((worker) => worker.request.runtimeProcess?.generation === 2)
  await until(() => next() !== undefined, "explicit successor")
  expect(readExecCompletion(completion)).toBeNull()
  expect((await rival.fcntlGetLock(rivalKept, lock))?.pid).toBe(main.pid)
  expect(await rival.fcntlGetLock(rivalOmitted, lock)).toBeUndefined()
  next()!.emit({ type: WorkerMessageType.EXIT, code: 0 })
  await main.exit
})

test("exec cannot pass a lost release to a new image, but positive Worker exits still retire the backing", async () => {
  const f = await fixture(async () => 0, withheldFinalization(512))
  const main = await threadedSource(f, 1)
  const record = f.supervisor.table.require(main.pid)
  const claim = new Int32Array(f.workers[1]!.request.filesystem.bootstrapClaim!)
  expect(enterClaimedReleases(claim)).toBe(true)
  const { completion } = f.exec(main, new DescriptorTable(), request("next"))
  await until(() => record.result !== null || record.image.generation === 2, "lost release outcome")
  expect(record.result).toMatchObject({ kind: "signaled", code: 9 })
  await main.exit
  await record.stopping?.complete
  expect(readExecCompletion(completion)).toBeNull()
  expect(f.workers).toHaveLength(0)
  expect(f.diagnostics.map(String).join()).toContain("stopped inside its lane's releases")
  await until(
    () => f.reservations.snapshot().sharedGuests[0]?.fence === "passed",
    "alias witnesses",
  )
})

for (const secondary of [false, true])
  test(`exec releases the caller's directory wait before exit proof (secondary=${secondary})`, async () => {
    const f = await fixture(async () => 0, withheldFinalization(512))
    const main = secondary ? await threadedSource(f, 1) : await f.source()
    const caller = secondary ? f.workers[1]! : main.worker
    const wake = workerProcessState(main.transport).wake
    const revoke = f.fs.revokeLane.bind(f.fs)
    let sequence: number | undefined
    f.fs.revokeLane = async (identity) => {
      await revoke(identity)
      if (identity.laneId === caller.request.filesystem.laneId) sequence = Atomics.load(wake, 0)
    }
    caller.withholdClose = true
    const { completion } = f.exec(
      { ...main, worker: caller },
      new DescriptorTable(),
      request("next"),
    )
    try {
      await until(() => caller.terminated, "caller termination")
      expect(sequence).toBeDefined()
      expect(Atomics.load(wake, 0)).not.toBe(sequence)
      expect(readExecCompletion(completion)).toBeNull()
      expect(f.workers.some((worker) => worker.request.runtimeProcess?.generation === 2)).toBe(
        false,
      )
    } finally {
      caller.deliverClose()
    }
    const next = () => f.workers.find((worker) => worker.request.runtimeProcess?.generation === 2)
    await until(() => next() !== undefined, "successor after close")
    next()!.emit({ type: WorkerMessageType.EXIT, code: 0 })
    expect(await main.exit).toMatchObject({ code: 0 })
  })

import { expect } from "bun:test"
import { BrowserProcessBroker } from "../../browser/process-broker.js"
import type { RuntimeWorkerRequest } from "../../browser/worker.js"
import { DescriptorTable } from "../../core/descriptors.js"
import {
  connectTestIdentity as connectFilesystemIdentity,
  createTestIdentity as createFilesystemIdentity,
} from "./vfs-test-identity.js"
import {
  reapVfsIdentity as reapFilesystem,
  revokeVfsIdentity as revokeFilesystem,
  waitForVfsQuiescence as waitForFilesystemQuiescence,
  type VfsIdentity,
} from "../../vfs/runtime-bridge.js"
import { ProcessIdentityAllocator } from "../../proc/identity.js"
import { ExecutableRegistry } from "../../proc/registry.js"
import { ProcessTable } from "../../proc/table.js"
import type { ProcessHandle } from "../../proc/types.js"
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js"
import { observationModule, awaitObservationBarrier } from "./process-observation-controls.js"
import { testReservations } from "./shared-memory-platform.js"
import type { StagedSuccessor } from "../../browser/process-broker/contracts.js"
import { attachOwner, guestChannel, inProcessOwner } from "../owner-page-helpers.js"
import { onAbandonedTest, realGlobalWorker, swapGlobalWorker } from "../helpers/global-worker.js"
import { noRootRecord } from "./unused-process-filesystem.js"
import { mainImageOwner } from "./image-owner.js"
import { publishHostSpawn } from "../../proc/owner/host-spawn.js"

type Options = {
  owned?: boolean
  adapterHeld?: boolean
  nativeHeld?: boolean
  lateHandle?: boolean
  joinJob?: number
}
type Event = { phase: string; pid: number; serial: number }
type AdmissionActor = ReturnType<typeof actor>
/** The actor's pid is bound when the page registers the child; see `entryFor`. */
function actor(pid: number, options: Options) {
  const adapter = Promise.withResolvers<void>()
  const native = Promise.withResolvers<void>()
  const handle = Promise.withResolvers<void>()
  if (!options.adapterHeld) adapter.resolve()
  if (!options.nativeHeld) native.resolve()
  if (!options.lateHandle) handle.resolve()
  return {
    pid,
    gate: new Int32Array(new SharedArrayBuffer(12)),
    filesystem: createFilesystemIdentity(),
    adapter,
    native,
    handle,
    starting: Promise.resolve(),
    serial: 0,
  }
}
export function releaseSection(entry: AdmissionActor) {
  Atomics.store(entry.gate, 1, 1)
  Atomics.notify(entry.gate, 1)
}
async function acceptHandle(entry: AdmissionActor, handle: ProcessHandle, events: Event[]) {
  await entry.handle.promise
  events.push({ phase: "adapter-returned", pid: entry.pid, serial: entry.serial })
  return {
    terminate() {
      events.push({ phase: "accepted-handle-invoked", pid: entry.pid, serial: entry.serial })
      return observeStop(entry, handle.terminate(), events, "accepted-handle")
    },
  }
}
function observeStop<T extends void | Promise<void>>(
  entry: AdmissionActor,
  stopping: T,
  events: Event[],
  prefix: string,
): T {
  const event = (phase: string) => events.push({ phase, pid: entry.pid, serial: entry.serial })
  if (stopping)
    void stopping.then(
      () => event(`${prefix}-fulfilled`),
      () => event(`${prefix}-rejected`),
    )
  else event(`${prefix}-fulfilled`)
  return stopping
}

/** Controls own real Workers; only the unavailable platform refusal is injected. */
export async function admissionControl(capacity = 16) {
  const workers: ControlledWorker[] = []
  const ports: MessagePort[] = []
  const descriptors: DescriptorTable[] = []
  const errors: unknown[] = []
  const events: Event[] = []
  const actors = new Map<number, AdmissionActor>()
  const sections = new Map<SharedArrayBuffer, AdmissionActor>()
  const notices: { sender: number; message: WorkerProcessMessage }[] = []
  const identities = new ProcessIdentityAllocator()
  const table = new ProcessTable(identities)
  const registry = new ExecutableRegistry()
  const reservations = testReservations()
  let supplied: Options = {}
  let constructing: AdmissionActor | undefined
  let attempts = 0
  let injected: Error | undefined
  // The production owner on this thread, so guest-side test clients can get image channels.
  const owner = inProcessOwner()
  registry.register("fixture", {
    adapter: "fixture",
    module: observationModule,
    interruptible: true,
  })

  class ControlledWorker extends realGlobalWorker {
    private stopping?: Promise<void>
    readonly entry: AdmissionActor
    constructor(url: string | URL, options?: WorkerOptions) {
      attempts++
      if (injected) {
        const error = injected
        injected = undefined
        throw error
      }
      const entry = constructing
      if (!entry) throw new Error("unbound Worker acquisition")
      super(url, options)
      this.entry = entry
      entry.serial = workers.length + 1
      workers.push(this)
      events.push({ phase: "constructed", pid: entry.pid, serial: entry.serial })
    }
    // oxlint-disable-next-line typescript/no-misused-promises -- Worker.terminate fakes model Node's promise-returning terminate, which the runtime awaits when present.
    override terminate(): Promise<void> {
      if (this.stopping) return this.stopping
      const stopping = (this.stopping = this.stopNow())
      return observeStop(this.entry, stopping, events, "native-stop")
    }
    private async stopNow() {
      const entry = this.entry
      events.push({ phase: "native-invoked", pid: entry.pid, serial: entry.serial })
      await entry.native.promise
      await super.terminate()
      events.push({ phase: "native-api-returned", pid: entry.pid, serial: entry.serial })
    }
  }
  const broker = new BrowserProcessBroker({
    reservations,
    identities,
    table,
    registry,
    onError: (error) => errors.push(error),
    processOwnerWorker: owner.source,
    filesystem: {
      serveKernelEndpoints: () => Promise.resolve(),
      initProcessCwd: noRootRecord,
      // Page receipt mints each spawned child's identity; its sections name the child's actor.
      async attachSpawned(): Promise<StagedSuccessor> {
        const entry = actor(0, supplied)
        sections.set(entry.filesystem.sections, entry)
        return {
          identity: entry.filesystem,
          kernelFds: [],
          publish() {},
          rollback: async () => {},
        }
      },
      async exitSpawned() {},
      connect(identity) {
        const pair = connectFilesystemIdentity(identity)
        ports.push(pair.client.port, pair.server.port)
        return pair.client
      },
      revoke: revokeFilesystem,
      reap: reapFilesystem,
      async quiesce(identity) {
        const entry = sections.get(identity.sections)
        if (entry) events.push({ phase: "fs-entered", pid: entry.pid, serial: entry.serial })
        await waitForFilesystemQuiescence(identity)
        if (entry) events.push({ phase: "fs-returned", pid: entry.pid, serial: entry.serial })
      },
    },
    launch(context): ProcessHandle | Promise<ProcessHandle> {
      const entry = entryFor(context.pid)
      broker.registerController(context.pid, { quiesce: () => entry.adapter.promise })
      constructing = entry
      let handle: ProcessHandle
      try {
        handle = broker.launchWorker<RuntimeWorkerRequest & { gate: SharedArrayBuffer }>(context, {
          worker: new URL("./process-observation-worker.ts", import.meta.url).href,
          request: { module: context.module, args: [], env: {}, gate: entry.gate.buffer },
        })
      } finally {
        constructing = undefined
      }
      return acceptHandle(entry, handle, events)
    },
  })

  /** The actor whose identity page receipt attached to the registered child `pid`. */
  function entryFor(pid: number): AdmissionActor {
    const known = actors.get(pid)
    if (known) return known
    const data = broker.transportFor(pid)?.data as { filesystem?: VfsIdentity } | undefined
    const entry = data?.filesystem && sections.get(data.filesystem.sections)
    if (!entry) throw new Error("missing actor")
    entry.pid = pid
    actors.set(pid, entry)
    return entry
  }
  /** A page-side client for an admitted child registers its own image on the owner. */
  function client(transport: WorkerProcessTransport) {
    const filesystem = (transport.data as { filesystem: VfsIdentity }).filesystem
    return processClient(transport, guestChannel(owner.workers[0]!, transport, filesystem, broker))
  }
  function processClient(
    transport: WorkerProcessTransport,
    processOwner?: ReturnType<typeof guestChannel>,
  ) {
    const fds = new DescriptorTable()
    descriptors.push(fds)
    return new WorkerProcessClient({
      transport,
      descriptors: fds,
      codec: {
        export(): never {
          throw new Error("no descriptors in this control")
        },
        import(): never {
          throw new Error("no descriptors in this control")
        },
        discard() {},
      },
      postMessage: (message) => notices.push({ sender: transport.pid, message }),
      ...mainImageOwner(processOwner),
    })
  }
  const root = createWorkerProcessTransport({
    pid: identities.pid(),
    job: identities.job(),
    identity: identities.buffer,
    capacity,
  })
  root.data = { filesystem: createFilesystemIdentity() }
  const parent = processClient(root)
  let restoreWorker = () => {}
  const releaseActors = () => {
    for (const entry of actors.values()) {
      releaseSection(entry)
      entry.adapter.resolve()
      entry.native.resolve()
      entry.handle.resolve()
    }
  }
  const disarm = onAbandonedTest(async () => {
    restoreWorker()
    releaseActors()
    try {
      await Promise.all(
        workers.map((worker) => Reflect.apply(realGlobalWorker.prototype.terminate, worker, [])),
      )
    } finally {
      for (const port of ports) port.close()
      for (const fds of descriptors) fds.dispose()
      reservations.dispose()
    }
  })
  const dispose = async () => {
    releaseActors()
    try {
      await broker.dispose()
    } finally {
      await stopWorkers()
      disarm()
    }
  }
  async function stopWorkers() {
    try {
      await Promise.all(workers.map((worker) => worker.terminate()))
    } finally {
      for (const port of ports) port.close()
      for (const fds of descriptors) fds.dispose()
      reservations.dispose()
      restoreWorker()
    }
  }
  restoreWorker = swapGlobalWorker(ControlledWorker)
  try {
    await broker.adoptRuntimeRoot(root, { memory: [] })
    attachOwner(broker, parent)
    const supervisor = await broker.ready()
    async function spawn(spawner = parent, options: Options = {}) {
      supplied = options
      const pid = await publishHostSpawn(spawner, spawner.pid, {
        executable: "fixture",
        argv: [],
        env: {},
        cwd: "/",
        job: options.joinJob ?? -1,
        fds: [],
        ...(options.owned ? { jobLifetime: "caller-fatal" } : {}),
      })
      await broker.admitted(pid)
      const entry = entryFor(pid)
      entry.starting = supervisor.start(pid)
      return entry
    }
    const ready = (entry: AdmissionActor) =>
      awaitObservationBarrier(() => Atomics.load(entry.gate, 0) === 1)
    const phase = (entry: AdmissionActor, name: string) =>
      events.some((event) => event.pid === entry.pid && event.phase === name)
    function scalar(label: string) {
      return {
        label,
        attempts,
        constructed: workers.length,
        errors: errors.length,
        events: events.slice(),
      }
    }
    function assertFresh() {
      expect(new Set(workers).size).toBe(workers.length)
      for (const worker of workers) expect(broker.isIdleWorker(worker)).toBe(false)
    }
    return {
      broker,
      supervisor,
      parent,
      spawn,
      client,
      ready,
      phase,
      scalar,
      errors,
      dispose,
      assertFresh,
      attempts: () => attempts,
      inject: (error: Error) => {
        injected = error
      },
    }
  } catch (error) {
    await dispose()
    throw error
  }
}

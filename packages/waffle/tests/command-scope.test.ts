import { withFifoAdmission } from "./fixtures/staged-fifo.js"
import { expect, test } from "bun:test"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import { DescriptorTable } from "../core/descriptors.js"
import { createTestVfsIdentity as createFilesystemIdentity } from "./vfs-test-fs.js"
import type { VfsIdentity as FilesystemIdentity } from "../vfs/runtime-bridge.js"
import { commandExecTransfer, commandTransferBytes } from "../proc/command-transfer.js"
import { controlLoad } from "../proc/control.js"
import { readExecCompletion } from "../proc/exec.js"
import { findDirectoryJob } from "../proc/directory.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import type { ProcessAdmissionEvent } from "../proc/admission.js"
import { readOutcome } from "../proc/outcome.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessTable } from "../proc/table.js"
import type { CommandPrograms, ProcessContext } from "../proc/types.js"
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  type ImageOwnerOptions,
  type WorkerProcessClientBaseOptions,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client.js"
import { SignalClaim } from "../proc/signals.js"
import { testReservations } from "./fixtures/shared-memory-platform.js"
import type { OwnerSpawnStep } from "../proc/owner/spawn.js"
import {
  commandSpawn,
  emptyModule as executable,
  guestChannel,
  guestRequest as request,
  inProcessOwner,
  noDescriptors,
  spawnableFilesystem,
  type SpawnableHooks,
} from "./owner-page-helpers.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"

const ready = () => {}

interface FixtureOptions {
  launch?: (context: ProcessContext) => void | Promise<void>
  quiesce?: (filesystem: FilesystemIdentity) => void | Promise<void>
  /** Releases an exec successor the page staged; a rejection is the exact rollback failure. */
  rollbackSuccessor?: (filesystem: FilesystemIdentity) => void | Promise<void>
  queued?: (root: WorkerProcessTransport, broker: BrowserProcessBroker) => void
  capacity?: number
  programs?: CommandPrograms
  barrier?: (step: OwnerSpawnStep) => Promise<void> | void
  /** The page receipt's filesystem hooks for spawned children. */
  spawned?: SpawnableHooks
  admission?: (event: ProcessAdmissionEvent) => void
}
/** Cleanup strictness belongs to the command root, whichever programs it admits. */
const policies = ["byte-backed", "guest"] as const

async function fixture(options: FixtureOptions = {}) {
  const calls: number[] = []
  const diagnostics: unknown[] = []
  const identities = new ProcessIdentityAllocator()
  const table = new ProcessTable(identities)
  const registry = new ExecutableRegistry()
  const launch = (context: ProcessContext) => {
    calls.push(context.pid)
    const pending = options.launch?.(context)
    const handle = { terminate: ready }
    return pending ? pending.then(() => handle) : handle
  }
  registry.register("/guest", {
    module: executable,
    adapter: "test",
    interruptible: true,
    execution: { kind: "guest", launch },
  })
  const owner = inProcessOwner(options.barrier ? { barrier: options.barrier } : {})
  const broker = new BrowserProcessBroker({
    identities,
    table,
    registry,
    launch,
    reservations: testReservations(),
    processOwnerWorker: owner.source,
    filesystem: spawnableFilesystem(
      {
        connect() {
          throw Error("this control never starts a Worker")
        },
        revoke: ready,
        reap: ready,
        async quiesce(filesystem) {
          await options.quiesce?.(filesystem)
        },
        async reserveSuccessor(source) {
          const identity = createFilesystemIdentity(source)
          return {
            identity,
            kernelFds: [],
            populate: async () => undefined,
            publish() {},
            rollback: async () => {
              await options.rollbackSuccessor?.(identity)
            },
          }
        },
      },
      options.spawned,
    ),
    onProcessAdmission(event) {
      options.admission?.(event)
      if (event.stage === "queued") options.queued?.(root, broker)
    },
    onError(error) {
      diagnostics.push(error)
    },
  })
  const transport = createWorkerProcessTransport({
    identity: identities.buffer,
    capacity: options.capacity ?? 6,
  })
  const root = {
    ...transport,
    commandTransfer: new SharedArrayBuffer(commandTransferBytes(transport.directory)),
  }
  const filesystem = createFilesystemIdentity()
  const supervisor = await broker.ready()
  await broker.adoptCommandRoot(
    root,
    { memory: [], filesystem, stop: ready },
    options.programs ?? "byte-backed",
  )
  const notices: WorkerProcessMessage[] = []
  const descriptors = new DescriptorTable()
  const client = (
    transport: WorkerProcessTransport = root,
    overrides: Partial<WorkerProcessClientBaseOptions> & ImageOwnerOptions = {},
  ) =>
    new WorkerProcessClient({
      transport,
      descriptors,
      codec: noDescriptors,
      postMessage: (message) => notices.push(message),
      ...overrides,
    })
  const host = client()
  /** The in-process owner; it starts with the command root's first host spawn. */
  const ownerWorker = () => owner.workers[0]!
  /** A host spawn from the command root, as `runCommand` sends it. */
  async function request_(input = request) {
    return commandSpawn(broker, root, host, input)
  }
  /** Host spawn whose launch payload stays between the owner and the page. */
  async function commit(input = request) {
    owner.hold()
    const pid = await request_(input)
    const payload = ownerWorker().payloads.get(pid)!
    return { pid, payload, transport: payload.transport as WorkerProcessTransport }
  }
  /** Host spawn, awaited until the page registered the child or settled its refusal. */
  async function spawn(input = request) {
    const child = await commit(input)
    await owner.deliver()
    await broker.admitted(child.pid)
    return child
  }
  /** A spawn from `source`, a guest image on `transport` whose launch started no Worker. */
  async function guestSpawn(source: WorkerProcessTransport, input = request) {
    const channel = guestChannel(ownerWorker(), source, filesystemOf(source), broker)
    const guest = client(source, { processOwner: channel, signalClaim: SignalClaim.MAIN })
    owner.hold()
    const pid = await publishHostSpawn(guest, guest.pid, input)
    const payload = ownerWorker().payloads.get(pid)!
    await owner.deliver()
    await broker.admitted(pid)
    return { pid, payload, transport: payload.transport as WorkerProcessTransport }
  }
  function close() {
    descriptors.dispose()
    return broker.dispose().catch(() => {})
  }
  return {
    calls,
    diagnostics,
    root,
    broker,
    supervisor,
    spawn,
    commit,
    request: request_,
    guestSpawn,
    owner,
    close,
    client,
    descriptors,
  }
}

function filesystemOf(transport: WorkerProcessTransport): FilesystemIdentity {
  return (transport.data as { filesystem: FilesystemIdentity }).filesystem
}

async function until(test: () => boolean) {
  const abort = AbortSignal.timeout(5000)
  while (!test()) {
    if (abort.aborted) throw new Error("command scope did not settle")
    await Bun.sleep(0)
  }
}

for (const stage of [
  "between the owner's turns",
  "in flight to the page",
  "queued admission",
] as const) {
  test(`stop while a host spawn is ${stage} launches nothing and cleans up`, async () => {
    let stop: (() => void) | undefined
    const f = await fixture({
      queued:
        stage === "queued admission" ? (root, broker) => broker.stopCommandRoot(root) : undefined,
      barrier: (step) => {
        if (step !== "prepared" || !stop) return
        stop()
        stop = undefined
      },
    })
    try {
      if (stage === "between the owner's turns") stop = () => f.broker.stopCommandRoot(f.root)
      const child = await f.commit().catch(() => undefined)
      if (stage === "in flight to the page") f.broker.stopCommandRoot(f.root)
      expect(stop).toBeUndefined()
      await f.owner.deliver()
      if (child) {
        await f.broker.admitted(child.pid)
        const state = workerProcessState(child.transport)
        await until(() => controlLoad(state.confirmed) === 1)
        // A stop before the commit finds no row to kill; the page's command admission check at
        // receipt refuses the child instead, and that refusal settles as a start failure.
        expect(readOutcome(state.signals.outcome)?.kind).toBe(
          stage === "between the owner's turns" ? "start-failed" : "signaled",
        )
      }
      await until(() => f.broker.checkCommandCleanup(f.root, true))
      await f.broker.retireCommandRoot(f.root)
      expect(f.calls).toEqual([])
      expect(Array.from(f.supervisor.table.values())).toEqual([])
    } finally {
      await f.close()
    }
  })
}

for (const location of ["direct rejection", "queued rejection"] as const) {
  test(`command cleanup retains the failed transfer from ${location}`, async () => {
    const fail = new Error("unconfirmed rejected transfer")
    let fenceEntered = false
    const f = await fixture({
      queued:
        location === "queued rejection"
          ? (root, broker) => broker.stopCommandRoot(root)
          : undefined,
      quiesce: () => {
        fenceEntered = true
        throw fail
      },
    })
    try {
      const child = await f.commit()
      if (location === "direct rejection") f.broker.stopCommandRoot(f.root)
      await f.owner.deliver()
      await f.broker.admitted(child.pid)
      await until(() => f.diagnostics.length > 0)
      expect(fenceEntered).toBe(true)
      expect(controlLoad(workerProcessState(child.transport).confirmed)).toBe(0)
      expect(() => f.broker.checkCommandCleanup(f.root, true)).toThrow("transfer cleanup failed")
      expect(f.calls).toEqual([])
    } finally {
      await f.close()
    }
  })
}

test("a collected process still holds its command until its late adapter handle returns", async () => {
  const entered = Promise.withResolvers<ProcessContext>()
  const release = Promise.withResolvers<void>()
  const f = await fixture({
    launch(context) {
      context.started()
      entered.resolve(context)
      return release.promise
    },
  })
  try {
    const child = await f.commit()
    const { job } = workerProcessState(child.transport)
    await f.owner.deliver()
    const context = await entered.promise
    context.exit(0)
    await f.supervisor.waitForExit(f.root.pid, child.pid)
    expect(controlLoad(workerProcessState(child.transport).confirmed)).toBe(1)
    expect(f.supervisor.waitJob(f.root.pid, job)).toMatchObject({ kind: "exited", code: 0 })
    expect(findDirectoryJob(f.root.directory, job)).toBeUndefined()
    expect(f.broker.checkCommandCleanup(f.root, true)).toBe(false)
    release.resolve()
    await until(() => f.broker.checkCommandCleanup(f.root, true))
    await f.broker.retireCommandRoot(f.root)
    expect(f.supervisor.get(child.pid)).toBeUndefined()
  } finally {
    release.resolve()
    await f.close()
  }
})

test.each(policies)(
  "a descriptor export failure leaves the command root with nothing to clean up (%s)",
  async (programs) => {
    const f = await fixture({ programs })
    try {
      const stream = () => ({
        kind: "pipe" as const,
        read: () => 0,
        write: () => 0,
        readiness: () => ({ readable: true, writable: true, hangup: false }),
      })
      for (const fd of [0, 1]) f.descriptors.openAt(fd, stream(), 0n, 0n)
      let exported = false
      const source = f.client(f.root, {
        codec: {
          ...noDescriptors,
          export() {
            if (exported) throw new Error("second descriptor export failed")
            exported = true
            return { kind: "retained" }
          },
        },
      })
      // The request describes descriptors without taking references, so a failed description
      // leaves nothing to discard and the owner never sees the spawn.
      expect(() =>
        source.ownerRequest(source.pid, {
          ...request,
          fds: [
            { parent: 0, child: 0 },
            { parent: 1, child: 1 },
          ],
        }),
      ).toThrow("second descriptor export failed")
      expect(f.broker.checkCommandCleanup(f.root, true)).toBe(true)
      expect(f.calls).toEqual([])
    } finally {
      await f.close()
    }
  },
)

test.each(policies)(
  "a rejected exec stages nothing, releases nothing and confirms the source cleanly (%s)",
  async (programs) => {
    const staged: FilesystemIdentity[] = []
    const f = await fixture({
      programs,
      launch: (context) => {
        context.started()
      },
      rollbackSuccessor: (identity) => {
        staged.push(identity)
      },
    })
    try {
      const child = await f.spawn()
      const message = Promise.withResolvers<Extract<WorkerProcessMessage, { operation: "exec" }>>()
      const source = f.client(child.transport, {
        prepareExec: () => ({}),
        registerRevocation: () => ready,
        postMessage(posted) {
          if (posted.operation !== "exec") throw new Error("expected exec")
          message.resolve(posted)
        },
      })
      const completion = source.exec(child.pid, request)
      const posted = await message.promise
      const handoff = commandExecTransfer(child.transport)
      if (!handoff) throw new Error("missing scoped exec handoff")
      expect(controlLoad(handoff)).toBe(2)
      void f.broker.rejectRuntimeMessage(posted, child.pid)
      await until(() => readExecCompletion(completion) !== null)
      expect(readExecCompletion(completion)!.result).toBeLessThan(0)
      expect(controlLoad(handoff)).toBe(0)
      expect(staged).toEqual([])
      expect(f.diagnostics).toEqual([])
    } finally {
      await f.close()
    }
  },
)

test("the leader can exit while an independent child's real retirement fences remain pending", async () => {
  const contexts = new Map<number, ProcessContext>()
  const release = Promise.withResolvers<void>()
  let held: FilesystemIdentity | undefined
  const f = await fixture({
    launch(context) {
      contexts.set(context.pid, context)
      context.started()
    },
    quiesce(identity) {
      if (identity === held) return release.promise
    },
  })
  try {
    const leader = await f.spawn()
    const child = await f.guestSpawn(leader.transport)
    held = filesystemOf(child.transport)
    const parent = contexts.get(leader.pid)
    const descendant = contexts.get(child.pid)
    if (!parent || !descendant) throw new Error("missing process adapter")
    const outcome = workerProcessState(leader.transport).jobOutcome
    parent.exit(17)
    await until(() => readOutcome(outcome)?.code === 17)
    expect(f.broker.checkCommandCleanup(f.root, true)).toBe(false)
    f.broker.stopCommandRoot(f.root)
    expect(f.broker.checkCommandCleanup(f.root, true)).toBe(false)
    const childState = workerProcessState(child.transport)
    expect(readOutcome(childState.signals.outcome)).toMatchObject({ kind: "signaled", code: 9 })
    expect(controlLoad(childState.confirmed)).toBe(0)
    release.resolve()
    await until(() => f.broker.checkCommandCleanup(f.root, true))
    await f.broker.retireCommandRoot(f.root)
  } finally {
    release.resolve()
    await f.close()
  }
})

/** A host spawn refused at page admission while its filesystem attach is still held. */
async function refusedWhileAttaching(spawned: SpawnableHooks = {}, refusal?: Error) {
  const held = Promise.withResolvers<void>()
  const exited: number[] = []
  let rejected = false
  const f = await fixture({
    spawned: {
      ...spawned,
      exited,
      attach: async () => {
        await held.promise
        if (refusal) throw refusal
      },
    },
    admission: (event) => {
      if (event.stage === "rejected") rejected = true
    },
  })
  const child = await f.commit()
  // A stopped command refuses the child at admission, before its attach settles.
  f.broker.stopCommandRoot(f.root)
  await f.owner.deliver()
  await until(() => rejected)
  return { f, child, exited, release: () => held.resolve() }
}

test("a refused child stays unwaitable until its filesystem rollback finishes", async () => {
  const { f, child, exited, release } = await refusedWhileAttaching()
  try {
    const state = workerProcessState(child.transport)
    const host = f.client()
    // The rejection may not confirm the child while the attach holds its kernel record.
    for (let turn = 0; turn < 50 && !controlLoad(state.confirmed); turn++) await Bun.sleep(1)
    expect(controlLoad(state.confirmed)).toBe(0)
    expect(host.wait(f.root.pid, child.pid)).toBeNull()
    release()
    await until(() => controlLoad(state.confirmed) === 1)
    // Confirmed only once the attach was undone.
    expect(exited).toContain(child.payload.contextKey)
    // The stop's kill selected the outcome before the refusal could.
    expect(host.wait(f.root.pid, child.pid)).toMatchObject({ kind: "signaled", code: 9 })
    await until(() => f.broker.checkCommandCleanup(f.root, true))
    expect(f.calls).toEqual([])
  } finally {
    release()
    await f.close()
  }
})

test("a refused child's failed filesystem rollback stays a command cleanup failure", async () => {
  const fail = new Error("spawned attach rollback failed")
  const { f, child, release } = await refusedWhileAttaching({
    rollback: () => {
      throw fail
    },
  })
  try {
    release()
    await until(() => f.diagnostics.includes(fail))
    expect(controlLoad(workerProcessState(child.transport).confirmed)).toBe(0)
    expect(() => f.broker.checkCommandCleanup(f.root, true)).toThrow("transfer cleanup failed")
    expect(f.calls).toEqual([])
  } finally {
    release()
    await f.close()
  }
})

test("a refused attach whose exit fails stays a cleanup failure and never confirms", async () => {
  const refusal = new Error("spawned attach refused")
  const fail = new Error("spawned attach exit failed")
  const { f, child, release } = await refusedWhileAttaching(
    {
      exit: () => {
        throw fail
      },
    },
    refusal,
  )
  try {
    release()
    await until(() => f.diagnostics.includes(fail))
    // The stop's kill is the outcome; the failed exit still holds the kernel record.
    const state = workerProcessState(child.transport)
    expect(readOutcome(state.signals.outcome)).toMatchObject({ kind: "signaled", code: 9 })
    expect(controlLoad(state.confirmed)).toBe(0)
    expect(() => f.broker.checkCommandCleanup(f.root, true)).toThrow("transfer cleanup failed")
    expect(f.calls).toEqual([])
  } finally {
    release()
    await f.close()
  }
})

test("command stop waits for a blocked FIFO action to give back its admission", async () => {
  const f = await fixture()
  try {
    await withFifoAdmission(f.root, async (release) => {
      f.broker.stopCommandRoot(f.root)
      expect(f.broker.checkCommandCleanup(f.root, true)).toBe(false)
      await release()
      await until(() => f.broker.checkCommandCleanup(f.root, true))
    })
    await f.broker.retireCommandRoot(f.root)
    expect(Array.from(f.supervisor.table.values())).toEqual([])
    expect(f.calls).toEqual([])
  } finally {
    await f.close()
  }
})

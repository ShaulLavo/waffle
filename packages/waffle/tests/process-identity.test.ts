import { OWNER_BODY_MAX_BYTES } from "../proc/owner/lane.js"
import { afterEach, expect, test } from "bun:test"
import { DescriptorTable } from "../core/descriptors.js"
import { TestVfs as MemFS } from "./vfs-test-fs.js"
import { ProcessABI } from "../proc/abi.js"
import { controlStore } from "../proc/control.js"
import {
  collectDirectoryProcess,
  createDirectoryLifetime,
  directoryHasProcessSibling,
} from "../proc/directory.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import { captureNativeReturn } from "../proc/observation.js"
import { claimOutcome, readOutcome } from "../proc/outcome.js"
import { ExecutableRegistry } from "../proc/registry.js"
import {
  SignalMaskHow,
  blockedPendingSignals,
  changeSignalMask,
  requestSignal,
  signalMask,
  SignalClaim,
} from "../proc/signals.js"
import { ProcessSupervisor } from "../proc/supervisor.js"
import { ProcessTable } from "../proc/table.js"
import {
  ProcessErrno,
  type AdmittedSpawnReservation,
  type ProcessContext,
  type SpawnRequest,
} from "../proc/types.js"
import type { OwnerSpawnStep } from "../proc/owner/spawn.js"
import { WorkerProcessBroker } from "../proc/worker-broker.js"
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  confirmWorkerProcessJob,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client.js"
import { createOwnerHarness } from "./owner-harness.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"
import { threadedOwnedSupervisor } from "./support/owned-supervisor.js"

const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})
const request = (overrides: Partial<SpawnRequest> = {}): SpawnRequest => ({
  executable: "fixture",
  argv: [],
  env: {},
  cwd: "/",
  job: -1,
  fds: [],
  ...overrides,
})
const codec = {
  export(): never {
    throw new Error("unused export")
  },
  import(): never {
    throw new Error("unused import")
  },
  discard() {},
}
function fixture(capacity = 16, barrier?: (step: OwnerSpawnStep) => Promise<void> | void) {
  const identities = new ProcessIdentityAllocator()
  const root = createWorkerProcessTransport({
    identity: identities.buffer,
    capacity,
  })
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module, adapter: "fixture" })
  const contexts: ProcessContext[] = []
  const supervisor = new ProcessSupervisor({
    table: new ProcessTable(identities),
    registry,
    launch(context) {
      contexts.push(context)
      return { terminate() {} }
    },
  })
  supervisor.createRoot({
    pid: root.pid,
    job: workerProcessState(root).job,
    observation: root,
    ...workerProcessState(root).signals,
  })
  const broker = new WorkerProcessBroker({
    supervisor: async () => supervisor,
    codec,
  })
  broker.adoptRoot(root)
  const owner = createOwnerHarness({
    broker,
    root,
    ...(barrier ? { barrier } : {}),
  })
  const messages: WorkerProcessMessage[] = []
  function client(
    transport: WorkerProcessTransport,
    post = (message: WorkerProcessMessage) => {
      messages.push(message)
    },
  ) {
    const descriptors = new DescriptorTable()
    cleanups.push(() => descriptors.dispose())
    return new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport,
      descriptors,
      codec,
      postMessage: post,
      processOwner: owner.channel(transport),
    })
  }
  cleanups.push(() => {
    owner.dispose()
    broker.dispose()
    supervisor.dispose()
  })
  const parent = client(root)
  async function spawn(caller: WorkerProcessClient, spec = request()) {
    const pid = await publishHostSpawn(caller, caller.pid, spec)
    await owner.admitted(pid)
    const transport = owner.transport(pid)
    return { pid, transport, client: client(transport) }
  }
  /** Commit a spawn in the owner and keep its launch payload away from the page. */
  async function commit(caller: WorkerProcessClient, spec = request()) {
    owner.hold()
    const pid = await publishHostSpawn(caller, caller.pid, spec)
    return { pid, payload: owner.payloads.get(pid)! }
  }
  return {
    identities,
    supervisor,
    contexts,
    root,
    parent,
    broker,
    owner,
    client,
    spawn,
    commit,
  }
}
function code(action: () => unknown, errno: number) {
  expect(action).toThrow(expect.objectContaining({ errno }))
}
async function refused(spawn: Promise<number>, errno: number) {
  await expect(spawn).rejects.toMatchObject({ errno })
}

test("automatic shared roots reserve fresh IDs and explicit reservations are preserved", () => {
  const identities = new ProcessIdentityAllocator()
  const first = createWorkerProcessTransport({
    identity: identities.buffer,
    capacity: 1,
  })
  const second = createWorkerProcessTransport({
    identity: identities.buffer,
    capacity: 1,
  })
  const explicit = createWorkerProcessTransport({
    identity: identities.buffer,
    pid: 71,
    capacity: 1,
  })
  const next = createWorkerProcessTransport({
    identity: identities.buffer,
    capacity: 1,
  })
  expect([first.pid, second.pid, explicit.pid, next.pid]).toEqual([1, 2, 71, 72])
  for (const root of [first, second, explicit, next])
    expect(workerProcessState(root).processIdentity).toEqual({
      pid: root.pid,
      parentPid: 0,
    })
  const f = fixture()
  const reserved = f.identities.pid()
  const adopted = createWorkerProcessTransport({
    identity: f.identities.buffer,
    pid: reserved,
    capacity: 1,
  })
  f.broker.adoptRoot(adopted)
  expect(f.identities.pid()).toBe(reserved + 1)
})

test("actual host reservations keep execution ancestry separate from logical processes", async () => {
  const f = fixture()
  const s = f.supervisor,
    root = f.root.pid
  const first = s.reserveSpawn(root, request({ cgroup: "tree" }))
  const second = s.reserveSpawn(root, request({ worker: { opaque: true } }))
  const thread = s.reserveSpawn(first, request({ processKind: "thread" }))
  const nested = s.reserveSpawn(thread, request({ processKind: "thread", worker: {} }))
  const child = s.reserveSpawn(thread, request())
  code(
    () => s.reserveSpawn(root, request({ processKind: "thread", cgroup: "tree" })),
    ProcessErrno.PERM,
  )
  code(
    () => s.reserveSpawn(first, request({ processKind: "thread", cgroup: "x" })),
    ProcessErrno.PERM,
  )
  expect([first, second, thread, nested, child]).toEqual([2, 3, 4, 5, 6])
  expect(s.get(first)!.processIdentity).toEqual({
    pid: first,
    parentPid: root,
  })
  expect(s.get(second)!.processIdentity).toEqual({
    pid: second,
    parentPid: root,
  })
  expect(s.get(thread)!.processIdentity).toEqual(s.get(first)!.processIdentity)
  expect(s.get(nested)!.processIdentity).toEqual(s.get(first)!.processIdentity)
  expect(s.get(child)!.processIdentity).toEqual({
    pid: child,
    parentPid: first,
  })
  expect(s.get(child)!.parentPid).toBe(thread)
  code(() => s.wait(first, child), ProcessErrno.CHILD)
  expect([first, second, thread, nested, child].map((pid) => s.get(pid)!.cgroup)).toEqual([
    "tree",
    undefined,
    "tree",
    "tree",
    "tree",
  ])
  await s.start(thread)
  expect(f.contexts[0]!.processIdentity).toEqual({
    pid: first,
    parentPid: root,
  })
  expect(f.contexts[0]!.cgroup).toBe("tree")
  expect(Object.isFrozen(f.contexts[0]!.processIdentity)).toBe(true)
})

test("worker and nested-worker admission copies the caller pair before delivery", async () => {
  const f = fixture()
  const child = await f.spawn(f.parent, request({ cgroup: "tree" }))
  const thread = await f.spawn(child.client, request({ processKind: "thread" }))
  const nested = await f.spawn(thread.client, request({ processKind: "thread" }))
  const grandchild = await f.spawn(thread.client, request())
  for (const member of [child, thread, nested, grandchild]) {
    expect(member.transport.cgroup).toBe("tree")
    expect(f.supervisor.get(member.pid)!.cgroup).toBe("tree")
  }
  expect(f.contexts.map((context) => context.cgroup)).toEqual(["tree", "tree", "tree", "tree"])
  await refused(
    publishHostSpawn(f.parent, f.root.pid, request({ processKind: "thread", cgroup: "tree" })),
    ProcessErrno.PERM,
  )
  expect(thread.client.processIdentity).toEqual({
    pid: child.pid,
    parentPid: f.root.pid,
  })
  expect(nested.client.processIdentity).toEqual(thread.client.processIdentity)
  expect(grandchild.client.processIdentity).toEqual({
    pid: grandchild.pid,
    parentPid: child.pid,
  })
  expect(f.supervisor.get(grandchild.pid)!.parentPid).toBe(thread.pid)
  expect(f.supervisor.get(thread.pid)!.processIdentity).toEqual(thread.client.processIdentity)
  expect(Object.isFrozen(thread.client.processIdentity)).toBe(true)
  const identity: { pid: number } = thread.client.processIdentity
  expect(() => {
    identity.pid = 700
  }).toThrow(TypeError)
  const oldPair = thread.client.processIdentity
  f.supervisor.exit(child.pid, 0)
  f.supervisor.wait(f.root.pid, child.pid)
  expect(f.supervisor.get(child.pid)).toBeUndefined()
  const later = await f.spawn(thread.client, request())
  expect(thread.client.processIdentity).toBe(oldPair)
  expect(later.client.processIdentity.parentPid).toBe(child.pid)
})

test("delayed adoption uses the published pair after creator collection", async () => {
  const f = fixture()
  const thread = await f.spawn(f.parent, request({ processKind: "thread" }))
  const { pid, payload } = await f.commit(thread.client, request({ cgroup: "tree" }))
  const pair = workerProcessState(payload.transport).processIdentity
  f.supervisor.exit(thread.pid, 0)
  f.supervisor.wait(f.root.pid, thread.pid)
  f.broker.pump()
  f.owner.deliver()
  await f.owner.admitted(pid)
  expect(f.supervisor.get(pid)!.processIdentity).toEqual(pair)
  expect(pair).toEqual({ pid, parentPid: f.root.pid })
  expect(f.contexts.at(-1)!.pid).toBe(pid)
  expect(f.contexts.at(-1)!.cgroup).toBe("tree")
})

for (const kind of [null, 0, "unknown", {}, []]) {
  test(`malformed process kind ${JSON.stringify(kind)} cannot publish a host or guest reservation`, async () => {
    const f = fixture()
    const malformed = {
      ...request(),
      processKind: kind,
    } as unknown as SpawnRequest
    await refused(publishHostSpawn(f.parent, f.root.pid, malformed), ProcessErrno.INVAL)
    code(() => f.supervisor.reserveSpawn(f.root.pid, malformed), ProcessErrno.INVAL)
    expect(f.owner.payloads.size).toBe(0)
    expect(f.identities.pid()).toBe(2)
  })
}

test("worker metadata is independent from explicit process kind", async () => {
  const f = fixture()
  const ordinary = await f.spawn(f.parent, request({ worker: { processKind: "thread", pid: 700 } }))
  const thread = await f.spawn(f.parent, request({ processKind: "thread" }))
  expect(ordinary.client.processIdentity).toEqual({
    pid: ordinary.pid,
    parentPid: f.root.pid,
  })
  expect(thread.client.processIdentity).toEqual({
    pid: f.root.pid,
    parentPid: 0,
  })
})

function withLifetime(transport: Omit<WorkerProcessTransport, "lifetime">): WorkerProcessTransport {
  return { ...transport, lifetime: createDirectoryLifetime(transport.directory, transport.pid) }
}

for (const collectParent of [false, true]) {
  test(`admitted transfer requires its captured pair after parent collection=${collectParent}`, async () => {
    const f = fixture()
    const creator = await f.spawn(f.parent, request({ cgroup: "tree" }))
    const { pid, payload: notice } = await f.commit(
      creator.client,
      request({ processKind: "thread" }),
    )
    const transport = withLifetime(notice.transport)
    const state = workerProcessState(transport)
    const mutablePair = { ...state.processIdentity }
    const retained = new DescriptorTable()
    const reservation = {
      pid,
      observation: transport,
      ...state.signals,
      job: state.job,
      processIdentity: mutablePair,
    }
    if (collectParent) {
      f.supervisor.exit(creator.pid, 0)
      f.supervisor.wait(f.root.pid, creator.pid)
      expect(f.supervisor.get(creator.pid)).toBeUndefined()
    }
    const missing = {
      ...reservation,
      processIdentity: undefined,
    } as unknown as AdmittedSpawnReservation
    code(
      () => f.supervisor.reserveAdmittedSpawn(creator.pid, notice.request, missing, retained),
      ProcessErrno.INVAL,
    )
    code(
      () =>
        f.supervisor.reserveAdmittedSpawn(
          creator.pid,
          notice.request,
          { ...reservation, processIdentity: { pid, parentPid: creator.pid } },
          retained,
        ),
      ProcessErrno.INVAL,
    )
    code(
      () => f.supervisor.reserveAdmittedSpawn(creator.pid, request(), reservation, retained),
      ProcessErrno.INVAL,
    )
    code(
      () =>
        f.supervisor.reserveSpawn(creator.pid, request(), {
          processIdentity: state.processIdentity,
        }),
      ProcessErrno.INVAL,
    )
    f.supervisor.reserveAdmittedSpawn(creator.pid, notice.request, reservation, retained)
    mutablePair.pid = 700
    expect(f.supervisor.get(pid)!.processIdentity).toEqual(state.processIdentity)
    expect(f.supervisor.get(pid)!.cgroup).toBe("tree")
    await f.supervisor.start(pid)
    expect(f.contexts.at(-1)!.pid).toBe(pid)
    expect(f.contexts.at(-1)!.cgroup).toBe("tree")
    retained.dispose()
  })
}

for (const collectParent of [false, true]) {
  test(`adoption keeps a signal sent after publication, parent collection=${collectParent}`, async () => {
    const f = fixture()
    const creator = await f.spawn(f.parent)
    const creatorCells = workerProcessState(creator.transport).signals.signalState
    changeSignalMask(creatorCells, SignalMaskHow.BLOCK, 2n)
    const { pid, payload: notice } = await f.commit(creator.client)
    const transport = withLifetime(notice.transport)
    const state = workerProcessState(transport)
    // Publication gave the child the creator's mask: SIGINT is blocked.
    expect(signalMask(state.signals.signalState)).toBe(2n)
    expect(requestSignal(state.signals, 2)).toEqual({ action: "blocked", outcome: null })
    // The creator changes its own mask, or is collected, before the supervisor adopts.
    changeSignalMask(creatorCells, SignalMaskHow.SETMASK, 0n)
    if (collectParent) {
      f.supervisor.exit(creator.pid, 0)
      f.supervisor.wait(f.root.pid, creator.pid)
    }
    const retained = new DescriptorTable()
    f.supervisor.reserveAdmittedSpawn(
      creator.pid,
      notice.request,
      {
        pid,
        observation: transport,
        ...state.signals,
        job: state.job,
        processIdentity: state.processIdentity,
      },
      retained,
    )
    expect(signalMask(state.signals.signalState)).toBe(2n)
    expect(blockedPendingSignals(state.signals.signalState)).toBe(2n)
    expect(readOutcome(state.signals.outcome)).toBeNull()
    retained.dispose()
  })
}

test("a changed delayed request kind is rejected with owned rollback", async () => {
  const f = fixture()
  const { pid, payload } = await f.commit(f.parent, request({ processKind: "thread" }))
  ;(payload.request as { processKind: string }).processKind = "process"
  f.owner.deliver()
  await f.owner.admitted(pid)
  expect(f.owner.receipts.size).toBe(0)
  expect(f.supervisor.get(pid)).toBeUndefined()
  expect(directoryHasProcessSibling(f.root, f.root.pid)).toBe(false)
})

test("ABI scalar queries capture immutable admission without memory, service or waits", () => {
  const f = fixture()
  const pair = { pid: 31, parentPid: 7 }
  const unused = (): never => {
    throw new Error("scalar query accessed a service")
  }
  const abi = new ProcessABI({
    pid: 47,
    processIdentity: pair,
    memory: unused,
    descriptors: new DescriptorTable(),
    fs: new MemFS(),
    service: new Proxy(f.supervisor, { get: unused }),
    signals: workerProcessState(f.root).signals,
    wait: unused,
  })
  pair.pid = 99
  pair.parentPid = 98
  expect(abi.imports.getpid!()).toBe(47)
  expect(abi.imports.process_id!()).toBe(31)
  expect(abi.imports.parent_process_id!()).toBe(7)
})

test("a collected member blocks through native return but completed unconsumed results do not", async () => {
  const f = fixture()
  const { payload: notice } = await f.commit(f.parent, request({ processKind: "thread" }))
  const transport = withLifetime(notice.transport)
  const state = workerProcessState(transport)
  const returned = captureNativeReturn(transport)
  expect(directoryHasProcessSibling(f.root, f.root.pid)).toBe(true)
  claimOutcome(state.signals.outcome, { kind: "exited", code: 0 })
  expect(directoryHasProcessSibling(f.root, f.root.pid)).toBe(true)
  controlStore(state.confirmed, 0, 1)
  confirmWorkerProcessJob(transport)
  collectDirectoryProcess(transport)
  expect(directoryHasProcessSibling(f.root, f.root.pid)).toBe(true)
  returned()
  expect(directoryHasProcessSibling(f.root, f.root.pid)).toBe(false)
  const { pid: again, payload: completed } = await f.commit(
    f.parent,
    request({ processKind: "thread" }),
  )
  const completedTransport = withLifetime(completed.transport)
  const live = workerProcessState(completedTransport)
  claimOutcome(live.signals.outcome, { kind: "exited", code: 0 })
  captureNativeReturn(completedTransport)()
  controlStore(live.confirmed, 0, 1)
  confirmWorkerProcessJob(completedTransport)
  expect(directoryHasProcessSibling(f.root, f.root.pid)).toBe(false)
  expect(workerProcessState(completedTransport).pid).toBe(again)
})

test("a request too large for the guest's request area reserves nothing", async () => {
  const f = fixture(2)
  const channel = f.owner.channel(f.root)
  const failing = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport: f.root,
    descriptors: new DescriptorTable(),
    codec,
    postMessage() {},
    processOwner: channel,
  })
  // The encoded body exceeds the area's 128 KiB region, so publish refuses it unmarked.
  const oversized = request({ processKind: "thread", argv: ["x".repeat(OWNER_BODY_MAX_BYTES)] })
  await expect(publishHostSpawn(failing, f.root.pid, oversized)).rejects.toMatchObject({
    errno: ProcessErrno.TOOBIG,
  })
  // The owner never saw the request, so the guest's cancelled lane is the whole outcome.
  expect(directoryHasProcessSibling(f.root, f.root.pid)).toBe(false)
  expect(f.owner.payloads.size).toBe(0)
  expect(await publishHostSpawn(f.parent, f.root.pid, request({ processKind: "thread" }))).toBe(2)
})

test("thread publication rejects retiring and stale image generations", async () => {
  const f = fixture()
  const state = workerProcessState(f.root)
  controlStore(state.imageAdmission, 0, -1)
  code(
    () => f.supervisor.reserveSpawn(f.root.pid, request({ processKind: "thread" })),
    ProcessErrno.SRCH,
  )
  await refused(
    publishHostSpawn(f.parent, f.root.pid, request({ processKind: "thread" })),
    ProcessErrno.SRCH,
  )
  controlStore(state.imageAdmission, 0, 2)
  code(
    () => f.supervisor.reserveSpawn(f.root.pid, request({ processKind: "thread" })),
    ProcessErrno.SRCH,
  )
  await refused(
    publishHostSpawn(f.parent, f.root.pid, request({ processKind: "thread" })),
    ProcessErrno.SRCH,
  )
  const successor = f.client({ ...f.root, generation: 2 })
  expect(await publishHostSpawn(successor, f.root.pid, request({ processKind: "thread" }))).toBe(2)
})

test("identity exhaustion burns execution gaps and never wraps", async () => {
  const f = fixture(2)
  f.identities.observePid(0x7ffffffd)
  const { pid, payload } = await f.commit(f.parent, request({ processKind: "thread" }))
  expect(pid).toBe(0x7ffffffe)
  expect(workerProcessState(payload.transport).processIdentity.pid).toBe(f.root.pid)
  await refused(publishHostSpawn(f.parent, f.root.pid, request()), ProcessErrno.AGAIN)
})

test("no-consumer rollback frees membership and reuses rows without reusing identities", async () => {
  const f = fixture(2)
  const source = f.parent.options.descriptors.open(
    {
      kind: "device",
      read: () => 0,
      write: () => 0,
      readiness: () => ({ readable: true, writable: true, hangup: false }),
    },
    0n,
    0n,
  )
  await expect(
    publishHostSpawn(
      f.parent,
      f.root.pid,
      request({
        job: f.parent.job,
        processKind: "thread",
        fds: [{ parent: source, child: 0 }],
      }),
    ),
  ).rejects.toThrow("unused export")
  expect(directoryHasProcessSibling(f.root, f.root.pid)).toBe(false)
  const { pid, payload: notice } = await f.commit(
    f.parent,
    request({ job: f.parent.job, processKind: "thread" }),
  )
  const transport = withLifetime(notice.transport)
  const old = f.client(transport)
  const pair = old.processIdentity
  const state = workerProcessState(transport)
  claimOutcome(state.signals.outcome, { kind: "exited", code: 0 })
  captureNativeReturn(transport)()
  controlStore(state.confirmed, 0, 1)
  confirmWorkerProcessJob(transport)
  collectDirectoryProcess(transport)
  const { pid: next, payload: reused } = await f.commit(f.parent, request({ job: f.parent.job }))
  expect(reused.transport.slot).toBe(transport.slot)
  expect(next).toBeGreaterThan(pid)
  expect(pair).toEqual({ pid: f.root.pid, parentPid: 0 })
  expect(() => workerProcessState(transport)).toThrow()
  expect(workerProcessState(reused.transport).processIdentity).toEqual({
    pid: next,
    parentPid: f.root.pid,
  })
})

test("the owner's commit turn rechecks image retirement after its prepare turn", async () => {
  let retire = false
  const f = fixture(16, (step) => {
    if (step === "prepared" && retire) controlStore(state.imageAdmission, 0, -1)
  })
  const state = workerProcessState(f.root)
  retire = true
  await refused(
    publishHostSpawn(f.parent, f.root.pid, request({ processKind: "thread" })),
    ProcessErrno.SRCH,
  )
  expect(f.owner.payloads.size).toBe(0)
  expect(directoryHasProcessSibling(f.root, f.root.pid)).toBe(false)
  retire = false
  controlStore(state.imageAdmission, 0, 1)
  expect(
    await publishHostSpawn(f.parent, f.root.pid, request({ processKind: "thread" })),
  ).toBeGreaterThan(2)
})

test("host thread publication rechecks its captured image after descriptor reentry", () => {
  const f = fixture()
  const parent = f.supervisor.get(f.root.pid)!
  const descriptor = parent.image.descriptors.open(
    {
      kind: "terminal",
      read: () => 0,
      write: () => 0,
      readiness: () => ({ readable: true, writable: true, hangup: false }),
      forProcess() {
        parent.image.phase = "retiring"
        return this
      },
    },
    0n,
    0n,
  )
  code(
    () =>
      f.supervisor.reserveSpawn(
        f.root.pid,
        request({
          processKind: "thread",
          fds: [{ parent: descriptor, child: 0 }],
        }),
      ),
    ProcessErrno.SRCH,
  )
  expect(Array.from(f.supervisor.table.values())).toHaveLength(1)
})

test("the actual ABI validates JSON kinds and exec rejects an identity selection", async () => {
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module, adapter: "fixture" })
  // The guest's spawn blocks on a process owner on its own thread, as a Worker guest's does.
  const f = await threadedOwnedSupervisor({ registry, launch: () => ({ terminate() {} }) })
  try {
    const memory = new WebAssembly.Memory({ initial: 1 })
    const abi = new ProcessABI({
      memory,
      processIdentity: f.client.processIdentity,
      pid: f.root,
      fs: new MemFS(),
      descriptors: f.descriptors,
      service: f.client,
      wake: f.client.wake,
      signals: f.client.signals,
    })
    const invoke = (operation: "spawn" | "exec", value: unknown) => {
      const bytes = new TextEncoder().encode(JSON.stringify(value))
      new Uint8Array(memory.buffer).set(bytes)
      return abi.imports[operation]!(0, bytes.length)
    }
    const admitted = async (pid: number) => {
      expect(pid).toBeGreaterThan(0)
      await f.owner.admitted(pid)
      return f.supervisor.get(pid)!
    }
    for (const processKind of [null, 1, "other", {}, []])
      expect(invoke("spawn", { ...request(), processKind })).toBe(-ProcessErrno.INVAL)
    const thread = await admitted(invoke("spawn", request({ processKind: "thread" })))
    expect(thread.processIdentity).toEqual({ pid: f.root, parentPid: 0 })
    const ordinary = await admitted(invoke("spawn", request({ worker: {} })))
    expect(ordinary.processIdentity).toEqual({ pid: ordinary.pid, parentPid: f.root })
    const exec = { executable: "fixture", argv: [], env: {}, cwd: "/", fds: [] }
    expect(invoke("exec", { ...exec, processKind: "process" })).toBe(-ProcessErrno.INVAL)
  } finally {
    f.dispose()
  }
})

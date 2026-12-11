import { afterEach, expect, test } from "bun:test"
import { createRuntimeNetwork } from "../browser/net/runtime.js"
import { socketGuest } from "./preview1-socket-support.js"
import { createRing } from "../browser/net/ring.js"
import { DescriptorTable } from "../core/descriptors.js"
import { ProcessABI } from "../proc/abi.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessErrno, type ProcessContext, type SpawnRequest } from "../proc/types.js"
import { WorkerProcessBroker } from "../proc/worker-broker.js"
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client.js"
import { TestVfs } from "./vfs-test-fs.js"
import { createOwnerHarness } from "./owner-harness.js"
import { encodeOwnerRequest } from "../proc/owner/request-codec.js"
import { publishRaw } from "./owner-page-helpers.js"
import { SignalClaim } from "../proc/signals.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"
import { ownedSupervisor, threadedOwnedSupervisor } from "./support/owned-supervisor.js"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})
const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
const codec = {
  export(): never {
    throw new Error("unexpected descriptor export")
  },
  import(): never {
    throw new Error("unexpected descriptor import")
  },
  discard() {},
}
const noFetch = async () => {
  throw Error("External fetch forbidden")
}

function fixture() {
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module, adapter: "fixture" })
  const launched = new Map<number, ProcessContext>()
  const owned = ownedSupervisor({
    registry,
    launch: (context) => {
      launched.set(context.pid, context)
      return { terminate() {} }
    },
  })
  cleanups.push(() => owned.dispose())
  const { supervisor, root } = owned
  const spec = (job: number, cgroup?: unknown) =>
    ({ executable: "fixture", argv: [], env: {}, cwd: "/", job, fds: [], cgroup }) as SpawnRequest
  /** The owner's answer to `parent`'s spawn: a refusal rejects with its errno. */
  const publish = (parent: number, job: number, cgroup?: unknown) =>
    owned.publish(spec(job, cgroup), parent)
  async function spawn(parent: number, job: number, cgroup?: string) {
    const pid = await owned.spawn(spec(job, cgroup), parent)
    await supervisor.start(pid)
    return pid
  }
  return { supervisor, root, launched, publish, spawn }
}
async function expectRefusal(pending: Promise<unknown>, errno: number) {
  const error = await pending.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect((error as { errno?: unknown } | undefined)?.errno).toBe(errno)
}

test("every descendant inherits the cgroup across jobs, and members cannot leave it", async () => {
  const f = fixture()
  const leader = await f.spawn(f.root, -1, "submission-1")
  const child = await f.spawn(leader, f.supervisor.get(leader)!.job)
  const grandchild = await f.spawn(child, f.supervisor.get(child)!.job)
  const background = await f.spawn(grandchild, -1)
  const subshell = await f.spawn(grandchild, 0)
  const explicit = await f.spawn(subshell, 0, "submission-1")
  for (const pid of [leader, child, grandchild, background, subshell, explicit]) {
    expect(f.supervisor.get(pid)!.cgroup).toBe("submission-1")
    expect(f.launched.get(pid)!.cgroup).toBe("submission-1")
  }
  const jobs = [leader, background, subshell].map((pid) => f.launched.get(pid)!.job)
  expect(new Set(jobs).size).toBe(3)
  expect(f.launched.get(grandchild)!.job).toBe(jobs[0]!)
  await expectRefusal(f.publish(grandchild, 0, "elsewhere"), ProcessErrno.PERM)
  await expectRefusal(f.publish(leader, -1, "submission-2"), ProcessErrno.PERM)
  const unrelated = await f.spawn(f.root, -1)
  expect(f.supervisor.get(f.root)!.cgroup).toBeUndefined()
  expect(f.launched.get(unrelated)!.cgroup).toBeUndefined()
  for (const invalid of ["", "x".repeat(257), 7])
    await expectRefusal(f.publish(f.root, 0, invalid), ProcessErrno.INVAL)
})

test("Preview 1 listeners opened by a labelled grandchild report its cgroup; an unrelated one does not", async () => {
  const f = fixture()
  const leader = await f.spawn(f.root, -1, "submission-1")
  const child = await f.spawn(leader, -1)
  const grandchild = await f.spawn(child, 0)
  const unrelated = await f.spawn(f.root, -1)
  const network = await createRuntimeNetwork(() => {})
  cleanups.push(() => network.dispose())
  for (const [pid, port] of [
    [grandchild, 32171],
    [unrelated, 32172],
  ] as const) {
    const guest = await socketGuest({
      network: network.network,
      owner: f.launched.get(pid)!,
      bindings: [{ fd: 3, socket: { listen: { host: "127.0.0.1", port } } }],
    })
    cleanups.push(() => guest.close())
  }
  const listeners = network.network
    .getListenerSnapshot()
    .toSorted((left, right) => left.route.port - right.route.port)
  expect(listeners.map(({ route, owner }) => [route.port, owner])).toEqual([
    [
      32171,
      {
        kind: "process",
        pid: grandchild,
        job: f.supervisor.get(grandchild)!.job,
        cgroup: "submission-1",
      },
    ],
    [32172, { kind: "process", pid: unrelated, job: f.supervisor.get(unrelated)!.job }],
  ])
  expect(Object.isFrozen(listeners[0]!.owner)).toBe(true)
  expect(() =>
    network.network.createHelper({
      ring: createRing(),
      fetch: noFetch,
      owner: { pid: 3, job: 3, cgroup: "", registerRevocation: () => () => {} },
    }),
  ).toThrow(/cgroup/)
})

test("guest exec cannot select a cgroup and guest spawn validates it", async () => {
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module, adapter: "fixture" })
  const f = await threadedOwnedSupervisor({ registry, launch: () => ({ terminate() {} }) })
  cleanups.push(() => f.dispose())
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1 })
  const fs = new TestVfs()
  cleanups.push(() => fs.close())
  const abi = new ProcessABI({
    processIdentity: f.client.processIdentity,
    memory,
    fs,
    descriptors: f.descriptors,
    service: f.client,
    wake: f.client.wake,
    pid: f.root,
    signals: f.client.signals,
  })
  const write = (value: object) => {
    const bytes = new TextEncoder().encode(JSON.stringify(value))
    new Uint8Array(memory.buffer).set(bytes, 0)
    return bytes.length
  }
  /** The guest's blocking spawn, then the page's admission of the child it committed. */
  const admitted = async (pid: number) => {
    expect(pid).toBeGreaterThan(0)
    await f.owner.admitted(pid)
    return f.supervisor.get(pid)!
  }
  const base = { executable: "fixture", argv: [], env: {}, cwd: "/", fds: [] }
  expect(abi.imports.exec!(0, write({ ...base, cgroup: "escape" }))).toBe(-ProcessErrno.INVAL)
  expect(abi.imports.spawn!(0, write({ ...base, job: 0, cgroup: 5 }))).toBe(-ProcessErrno.INVAL)
  let inherited = 0
  Object.defineProperty(Object.prototype, "cgroup", {
    configurable: true,
    get() {
      inherited++
      return "inherited"
    },
  })
  let plain: number
  try {
    expect(abi.imports.exec!(0, write(base))).not.toBe(-ProcessErrno.INVAL)
    plain = abi.imports.spawn!(0, write({ ...base, job: 0 }))
    expect(inherited).toBe(0)
  } finally {
    Reflect.deleteProperty(Object.prototype, "cgroup")
  }
  const record = await admitted(plain)
  expect(Object.hasOwn(record, "cgroup")).toBe(true)
  expect(record.cgroup).toBeUndefined()
  const labelled = await admitted(
    abi.imports.spawn!(0, write({ ...base, job: 0, cgroup: "guest" })),
  )
  expect(labelled.cgroup).toBe("guest")
})

test("worker-spawned descendants carry the cgroup through transport, broker admission and exec", async () => {
  const f = fixture()
  const transport = createWorkerProcessTransport({ pid: 900, job: 900 })
  const state = workerProcessState(transport)
  f.supervisor.createRoot({
    pid: state.pid,
    job: state.job,
    observation: transport,
    ...state.signals,
  })
  const descriptors = new DescriptorTable()
  cleanups.push(() => descriptors.dispose())
  const messages: WorkerProcessMessage[] = []
  const post = (message: WorkerProcessMessage) => messages.push(message)
  const broker = new WorkerProcessBroker({
    supervisor: async () => f.supervisor,
    codec,
  })
  broker.adoptRoot(transport)
  cleanups.push(() => broker.dispose())
  const owner = createOwnerHarness({ broker, root: transport })
  cleanups.push(() => owner.dispose())
  const root = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport,
    descriptors,
    codec,
    postMessage: post,
    processOwner: owner.channel(transport),
  })
  const spec = (job: number, cgroup?: string): SpawnRequest => ({
    executable: "fixture",
    argv: [],
    env: {},
    cwd: "/",
    job,
    fds: [],
    ...(cgroup === undefined ? {} : { cgroup }),
  })
  async function admit(client: WorkerProcessClient, request: SpawnRequest) {
    const pid = await publishHostSpawn(client, client.pid, request)
    await owner.admitted(pid)
    const notice = owner.payloads.get(pid)!
    const transport = notice.transport as WorkerProcessTransport
    await f.supervisor.start(pid)
    const child = new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport,
      descriptors,
      codec,
      postMessage: post,
      prepareExec: () => ({}),
      registerRevocation: () => () => {},
      processOwner: owner.channel(transport),
    })
    return { pid, notice, child }
  }
  const leader = await admit(root, spec(-1, "submission-1"))
  const grandchild = await admit(leader.child, spec(0))
  const background = await admit(grandchild.child, spec(-1))
  for (const { pid, notice } of [leader, grandchild, background]) {
    expect(notice.transport.cgroup).toBe("submission-1")
    expect(notice.request.cgroup).toBe("submission-1")
    expect(f.launched.get(pid)!.cgroup).toBe("submission-1")
  }
  const committed = owner.payloads.size
  await expect(
    publishHostSpawn(grandchild.child, grandchild.pid, spec(0, "elsewhere")),
  ).rejects.toMatchObject({ errno: ProcessErrno.PERM })
  expect(owner.payloads.size).toBe(committed)
  expect(messages).toHaveLength(0)
  grandchild.child.exec(grandchild.pid, {
    executable: "fixture",
    argv: [],
    env: {},
    cwd: "/",
    fds: [],
  })
  const exec = messages.shift()!
  expect(exec.operation).toBe("exec")
  if (exec.operation === "exec") expect(exec.transport.cgroup).toBe("submission-1")
  // A guest that bypasses its client and posts a forged cgroup is refused in the owner's turn P.
  const channel = owner.channel(grandchild.notice.transport as WorkerProcessTransport)
  const plan = grandchild.child.ownerRequest(grandchild.pid, spec(0))
  const { lane, id } = publishRaw(
    channel,
    encodeOwnerRequest({ ...plan.request, cgroup: "forged" }),
    plan.attachment,
  )
  const deadline = Date.now() + 10_000
  while (lane.result(id) === undefined && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 1))
  expect(lane.result(id)).toBe(-ProcessErrno.PERM)
  expect(owner.payloads.size).toBe(committed)
})

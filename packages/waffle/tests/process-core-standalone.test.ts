// Supervisor-side reservation features that only `reserveSpawn` reaches: caller-chosen pids, jobs
// and signal cells, descriptor bindings the supervisor inherits itself, and owned-job lifetimes
// the supervisor keeps itself rather than in a shared directory row. Production admits every child
// through the process owner (see process-core.test.ts), so these go with `reserveSpawn`.
import { expect, test } from "bun:test"
import { controlLoad } from "../proc/control.js"
import {
  ExecutableRegistry,
  ProcessErrno,
  ProcessError,
  ProcessSupervisor,
  Signal,
  type ProcessContext,
  type SpawnRequest,
} from "../proc/index.js"
import {
  blockedPendingSignals,
  changeSignalMask,
  createSignalState,
  publishSignal,
  signalMask,
  SignalMaskHow,
} from "../proc/signals.js"
import { startChild } from "./support/spawn.js"
import { readOutcome } from "../proc/outcome.js"
import { JobLifetimeState } from "../proc/table.js"
import { JobLifetime } from "../proc/types.js"

const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
const request = (overrides: Partial<SpawnRequest> = {}): SpawnRequest => ({
  executable: "fixture",
  argv: ["fixture"],
  env: {},
  cwd: "/",
  job: 0,
  fds: [],
  ...overrides,
})
function fixture() {
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module, adapter: "preview1" })
  const contexts = new Map<number, ProcessContext>()
  const supervisor = new ProcessSupervisor({
    registry,
    launch(context) {
      contexts.set(context.pid, context)
      return { terminate() {} }
    },
  })
  const root = supervisor.createRoot()
  return { registry, supervisor, root, contexts }
}

test("spawn atomically rejects bad descriptor bindings", () => {
  const { supervisor, root } = fixture()
  const descriptors = supervisor.get(root)!.image.descriptors
  const fd = descriptors.open({ kind: "directory", handle: 1 }, 7n, 3n)
  const description = descriptors.get(fd)!.description
  for (const fds of [
    [
      { child: 3, parent: fd },
      { child: 4, parent: 999 },
    ],
    [
      { child: 3, parent: fd },
      { child: 3, parent: fd },
    ],
  ]) {
    expect(() => startChild(supervisor, root, request({ fds }))).toThrow()
    expect(description.references).toBe(1)
  }
  supervisor.dispose()
})

test("descriptor cleanup exceptions still drain all references", async () => {
  const { supervisor, root } = fixture()
  const descriptors = supervisor.get(root)!.image.descriptors
  let releases = 0
  const a = descriptors.open({ kind: "directory", handle: 1 }, 1n, 1n, () => {
    releases++
    throw new Error("close failed")
  })
  const b = descriptors.open({ kind: "directory", handle: 2 }, 1n, 1n, () => {
    releases++
  })
  const pid = supervisor.reserveSpawn(
    root,
    request({
      fds: [
        { child: 3, parent: a },
        { child: 4, parent: b },
      ],
    }),
  )
  descriptors.close(a)
  descriptors.close(b)
  const waiting = supervisor.waitForExit(root, pid)
  supervisor.dispose()
  expect((await waiting).status).toBe(137)
  expect(releases).toBe(2)
})

function spawnReservationError(
  supervisor: ProcessSupervisor,
  root: number,
  binding: SpawnRequest["fds"][number],
): unknown {
  try {
    supervisor.reserveSpawn(root, request({ fds: [binding] }))
  } catch (error) {
    return error
  }
}

test("supervisor validates both fd bindings within the signed WASM success range before retaining", () => {
  const { supervisor, root } = fixture()
  const descriptors = supervisor.get(root)!.image.descriptors
  const fd = descriptors.open({ kind: "directory", handle: 1 }, 7n, 3n)
  const source = descriptors.get(fd)!
  try {
    const bindings = [0x80000000, 0xffffffff, -1, 1.5, NaN].flatMap((invalid) => [
      { child: invalid, parent: fd },
      { child: 3, parent: invalid },
    ])
    for (const binding of bindings) {
      const error = spawnReservationError(supervisor, root, binding)
      expect(error).toMatchObject({ name: "ProcessError", errno: 28 })
      expect(source.description.references).toBe(1)
    }
    descriptors.inherit(0x7fffffff, source)
    const pid = supervisor.reserveSpawn(
      root,
      request({ fds: [{ child: 0x7fffffff, parent: 0x7fffffff }] }),
    )
    const child = supervisor.get(pid)!.image.descriptors
    expect(child.get(0x7fffffff)!.description).toBe(source.description)
    const duplicate = child.dup(0x7fffffff)
    expect(duplicate).toBeGreaterThanOrEqual(0)
    expect(duplicate).toBeLessThanOrEqual(0x7fffffff)
    expect(child.get(duplicate)!.description).toBe(source.description)
  } finally {
    supervisor.dispose()
  }
})

test("adopted guest pid, job and signal buffers remain the authoritative identities", async () => {
  const { supervisor, contexts } = fixture()
  const root = supervisor.createRoot({ pid: 40, job: 20 })
  const interrupt = new Int32Array(new SharedArrayBuffer(4))
  const requestedSignal = new Int32Array(new SharedArrayBuffer(4))
  const pid = supervisor.reserveSpawn(root, request({ job: 20 }), {
    pid: 41,
    job: 20,
    interrupt,
    requestedSignal,
  })
  expect(pid).toBe(41)
  await supervisor.start(pid)
  expect(contexts.get(pid)!.interrupt).toBe(interrupt)
  supervisor.kill(pid, Signal.SIGTERM)
  expect(controlLoad(requestedSignal, 0)).toBe(Signal.SIGTERM)
  expect(supervisor.jobOf(pid)).toBe(20)
  expect(() => supervisor.reserveSpawn(root, request(), { pid: 41 })).toThrow()
})

test("ordinary reservation rejects supplied signal state with pending deliveries before mutating it", () => {
  const { supervisor, root, contexts } = fixture()
  const state = createSignalState()
  const termBit = 1n << BigInt(Signal.SIGTERM - 1)
  changeSignalMask(state, SignalMaskHow.BLOCK, termBit)
  expect(publishSignal(state, Signal.SIGTERM)).toBe("blocked")
  expect(blockedPendingSignals(state)).toBe(termBit)

  let caught: unknown
  try {
    supervisor.reserveSpawn(root, request(), { signalState: state })
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(ProcessError)
  expect((caught as InstanceType<typeof ProcessError>).errno).toBe(ProcessErrno.INVAL)
  expect(signalMask(state)).toBe(termBit)
  expect(blockedPendingSignals(state)).toBe(termBit)
  expect(contexts.size).toBe(0)
  supervisor.dispose()
})

test("spawn forks process-owned streams once and revokes before releasing inherited dups", () => {
  const { supervisor, root } = fixture()
  const events: string[] = []
  const resources = new Map<number, import("../core/descriptors.js").Stream>()
  const parent = {
    kind: "pipe" as const,
    read: () => -6,
    write: () => 0,
    readiness: () => ({ readable: false, writable: true, hangup: false }),
    forProcess(pid: number) {
      events.push(`fork ${pid}`)
      const stream = {
        kind: "pipe" as const,
        read: () => -6,
        write: () => 0,
        readiness: this.readiness,
        revoke: () => events.push(`revoke ${pid}`),
        close: () => events.push(`close ${pid}`),
      }
      resources.set(pid, stream)
      return stream
    },
    close: () => events.push("close parent"),
  }
  const descriptors = supervisor.get(root)!.image.descriptors
  const fd = descriptors.open(parent, 7n, 3n)
  const duplicate = descriptors.dup(fd)
  const pid = supervisor.reserveSpawn(
    root,
    request({
      fds: [
        { child: 1, parent: fd },
        { child: 2, parent: duplicate },
      ],
    }),
  )
  expect(events).toEqual([`fork ${pid}`])
  const child = supervisor.get(pid)!.image.descriptors
  expect(child.get(1)!.resource).toBe(resources.get(pid)!)
  expect(child.get(1)!.description).toBe(child.get(2)!.description)
  descriptors.close(fd)
  descriptors.close(duplicate)
  expect(events).toEqual([`fork ${pid}`, "close parent"])
  supervisor.kill(pid, 9)
  expect(events).toEqual([`fork ${pid}`, "close parent", `revoke ${pid}`, `close ${pid}`])
  supervisor.dispose()
})

test.each([false, true])(
  "inheritance shares descriptions without widening per-fd rights (fork=%s)",
  (fork) => {
    const { supervisor, root } = fixture()
    const stream = {
      kind: "pipe" as const,
      read: () => -6,
      write: () => 0,
      readiness: () => ({ readable: false, writable: true, hangup: false }),
      ...(fork
        ? {
            forProcess: () => ({
              kind: "pipe" as const,
              read: () => -6,
              write: () => 0,
              readiness: () => ({ readable: false, writable: true, hangup: false }),
            }),
          }
        : {}),
    }
    const parent = supervisor.get(root)!.image.descriptors
    const fd = parent.open(stream, 7n, 3n),
      dup = parent.dup(fd)
    parent.get(dup)!.rightsBase = 1n
    parent.get(dup)!.rightsInheriting = 0n
    const pid = supervisor.reserveSpawn(
      root,
      request({
        fds: [
          { child: 1, parent: fd },
          { child: 2, parent: dup },
        ],
      }),
    )
    const child = supervisor.get(pid)!.image.descriptors
    expect(child.get(1)!.description).toBe(child.get(2)!.description)
    expect([child.get(1)!.rightsBase, child.get(1)!.rightsInheriting]).toEqual([7n, 3n])
    expect([child.get(2)!.rightsBase, child.get(2)!.rightsInheriting]).toEqual([1n, 0n])
    supervisor.dispose()
  },
)

test("failed endpoint inheritance removes only the reservation's new empty job", () => {
  const { supervisor, root } = fixture()
  const descriptors = supervisor.get(root)!.image.descriptors
  let released = 0
  const ready = descriptors.open(
    {
      kind: "pipe",
      read: () => 0,
      write: () => 0,
      readiness: () => ({ readable: true, writable: true, hangup: false }),
      forProcess: () => ({
        kind: "pipe",
        read: () => 0,
        write: () => 0,
        readiness: () => ({ readable: true, writable: true, hangup: false }),
        close: () => released++,
      }),
    },
    0n,
    0n,
  )
  const failing = descriptors.open(
    {
      kind: "pipe",
      read: () => 0,
      write: () => 0,
      readiness: () => ({ readable: true, writable: true, hangup: false }),
      forProcess: () => {
        throw new Error("writer slots exhausted")
      },
    },
    0n,
    0n,
  )
  const bindings = [
    { child: 1, parent: ready },
    { child: 2, parent: failing },
  ]
  expect(() => supervisor.reserveSpawn(root, request({ fds: bindings }), { job: 200 })).toThrow(
    "writer slots exhausted",
  )
  expect(released).toBe(1)
  expect(supervisor.job(200)).toBeUndefined()
  const child = supervisor.reserveSpawn(root, request())
  const job = supervisor.jobOf(child)
  expect(() => supervisor.reserveSpawn(root, request({ job, fds: bindings }))).toThrow(
    "writer slots exhausted",
  )
  expect(released).toBe(2)
  expect(supervisor.job(job)!.members.has(child)).toBe(true)
  supervisor.dispose()
})

// On the owner path the job is shared, and the broker's pump mirrors the disarm: see "a page pump
// mirrors a shared ordinary disarm into the host job record" in owned-job-cleanup.test.ts.
test("ordinary owner exit disarms a supervisor-kept lifetime without killing its child", async () => {
  const { supervisor, root } = fixture()
  try {
    const owner = supervisor.reserveSpawn(root, request())
    const child = supervisor.reserveSpawn(owner, request({ jobLifetime: JobLifetime.CALLER_FATAL }))
    supervisor.exit(owner, 128 + Signal.SIGKILL)
    await supervisor.waitForExit(root, owner)
    expect(supervisor.job(supervisor.jobOf(child))?.lifetimeState).toBe(JobLifetimeState.DISARMED)
    expect(readOutcome(supervisor.get(child)!.outcome)).toBeNull()
  } finally {
    supervisor.dispose()
  }
})

import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { controlExchange, controlLoad, controlStore } from "../proc/control.js"
import { reserveDirectoryProcess } from "../proc/directory.js"
import { KERNEL_FIFO_HOLDER_PID } from "../proc/identity.ts"
import {
  claimOutcome,
  createSignalState,
  ExecutableRegistry,
  outcomeWord,
  ProcessErrno,
  ProcessError,
  ProcessIdentityAllocator,
  ProcessSupervisor,
  Signal,
  SIGNAL_PENDING,
  SignalDisposition,
  signalDisposition,
  setSignalDisposition,
  takeSignal,
  workerProcessState,
  type AdmittedSpawnReservation,
  type ProcessContext,
  type SpawnRequest,
  type SupervisorOptions,
} from "../proc/index.js"
import { publishSignal, requestSignal } from "../proc/signals.js"
import { sourceGraphViolations } from "./helpers/source-graph.ts"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"
import {
  adoptDirectoryChild,
  ownedSupervisor,
  type OwnedSupervisor,
} from "./support/owned-supervisor.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
const request = (overrides: Partial<SpawnRequest> = {}): SpawnRequest => ({
  executable: "fixture",
  argv: ["fixture"],
  env: {},
  cwd: "/",
  job: 0,
  fds: [],
  ...overrides,
})

/** A spawn the caller, the process owner or the page refuses, with the errno a guest would see. */
async function expectRefused(spawned: Promise<number> | undefined, errno: number) {
  expect(spawned).toBeDefined()
  const error = await spawned!.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(ProcessError)
  expect((error as ProcessError).errno).toBe(errno)
}

const fixtures: OwnedSupervisor[] = []
afterEach(() => {
  for (const owned of fixtures.splice(0)) owned.dispose()
})

/** Children are admitted through the process owner, as production admits them. */
function fixture(
  options: Partial<Omit<SupervisorOptions, "registry" | "launch" | "table">> = {},
  launch?: SupervisorOptions["launch"],
) {
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module, adapter: "preview1" })
  const contexts = new Map<number, ProcessContext>()
  const terminated: number[] = []
  const owned = ownedSupervisor({
    ...options,
    registry,
    launch:
      launch ??
      ((context) => {
        contexts.set(context.pid, context)
        return {
          terminate() {
            terminated.push(context.pid)
          },
        }
      }),
  })
  fixtures.push(owned)
  return { ...owned, registry, contexts, terminated }
}

test("an exited parent hands its running child's control ancestry to its own control parent", async () => {
  const { supervisor, root, spawn } = fixture()
  const parent = await spawn(request())
  await supervisor.start(parent)
  const child = await spawn(request({ job: -1 }), parent)
  await supervisor.start(child)
  const job = supervisor.jobOf(child)
  expect(supervisor.table.parentOf(child)).toBe(parent)
  expect(supervisor.table.job(job)?.controlParent).toBe(parent)
  supervisor.exit(parent, 0)
  expect(await supervisor.waitForExit(root, parent)).toMatchObject({ kind: "exited", code: 0 })
  expect(supervisor.get(child)?.result).toBeNull()
  // The parent is still an unreaped zombie, so the exit itself, not its collection, moved the child.
  expect(supervisor.get(parent)?.result).toMatchObject({ kind: "exited", code: 0 })
  expect(supervisor.table.parentOf(child)).toBe(root)
  expect(supervisor.table.job(job)?.controlParent).toBe(root)
})

for (const recovery of ["retry", "dispose"] as const)
  test(`throwing completion gate stays pending and permits ${recovery} cleanup`, async () => {
    let throwGate = true,
      closed = 0,
      revoked = 0
    const { supervisor, root, spawn, terminated } = fixture({
      canConfirmExit() {
        if (throwGate) throw new Error("completion gate failed")
        return true
      },
    })
    try {
      const pid = await spawn(request())
      await supervisor.start(pid)
      supervisor
        .get(pid)!
        .image.descriptors.open({ kind: "directory", handle: 42 }, 7n, 3n, () => closed++)
      supervisor.registerRevocation(pid, () => revoked++)
      expect(() => supervisor.exit(pid, 23)).toThrow("completion gate failed")
      expect(supervisor.get(pid)!.result).toBeNull()
      expect(supervisor.get(pid)!.revoked).toBe(false)
      expect([closed, revoked, terminated.length]).toEqual([0, 0, 0])
      if (recovery === "retry") {
        throwGate = false
        supervisor.exit(pid, 23)
        expect(supervisor.wait(root, pid)).toEqual({ kind: "exited", code: 23, status: 23 })
      } else supervisor.dispose()
      expect([closed, revoked, terminated.length]).toEqual([1, 1, 1])
    } finally {
      supervisor.dispose()
    }
  })

test("shared allocators reserve independent pid and job number spaces without reuse", () => {
  const first = new ProcessIdentityAllocator()
  const second = new ProcessIdentityAllocator(first.buffer)
  expect(first.pid()).toBe(1)
  expect(second.pid()).toBe(2)
  expect(second.job()).toBe(1)
  expect(first.pid()).toBe(3)
  expect(first.job()).toBe(2)
})

test("registry shares concurrent compilation by loader, not executable name or adapter", async () => {
  const registry = new ExecutableRegistry()
  let loads = 0
  const compilation = deferred<WebAssembly.Module>()
  const load = () => {
    loads++
    return compilation.promise
  }
  registry.register("a", { module: load, adapter: "preview1" })
  registry.register("b", { module: load, adapter: "other" })
  const a = registry.resolve("a"),
    b = registry.resolve("b")
  compilation.resolve(module)
  expect((await a).module).toBe(module)
  expect((await b).adapter).toBe("other")
  expect(loads).toBe(1)
})

test("missing and unrunnable executables retain distinct typed start failures", async () => {
  const { registry, supervisor, root, spawn } = fixture()
  registry.register("bad", {
    module: async () => {
      throw new Error("invalid wasm")
    },
    adapter: "preview1",
  })
  const events: number[] = []
  const unsubscribe = supervisor.onChildExit((event) => events.push(event.pid))
  const missing = await spawn(request({ executable: "missing" }))
  const bad = await spawn(request({ executable: "bad" }))
  expect(await supervisor.waitForExit(root, missing)).toEqual({
    kind: "start-failed",
    code: 2,
    error: "ENOENT",
    status: null,
  })
  expect(await supervisor.waitForExit(root, bad)).toEqual({
    kind: "start-failed",
    code: 5,
    error: "EIO",
    status: null,
  })
  expect(events.toSorted()).toEqual([missing, bad].toSorted())
  expect(supervisor.wait(root, missing)).toEqual({
    kind: "start-failed",
    code: 2,
    error: "ENOENT",
    status: null,
  })
  expect(() => supervisor.wait(root, missing)).toThrow()
  unsubscribe()
})

for (const [error, code] of [
  ["ENOENT", 2],
  ["EACCES", 13],
] as const) {
  test(`a provisional worker handle can report typed startup failure ${error}`, async () => {
    const { supervisor, root, contexts, spawn } = fixture()
    try {
      const pid = await spawn(request())
      await supervisor.start(pid)
      contexts.get(pid)!.startFailed(Object.assign(new Error("could not start"), { code: error }))
      expect(await supervisor.waitForExit(root, pid)).toEqual({
        kind: "start-failed",
        code,
        error,
        status: null,
      })
    } finally {
      supervisor.dispose()
    }
  })
}

test("spawn snapshots request data before the caller can change it", async () => {
  const { supervisor, contexts, spawn } = fixture()
  const spec = request({ argv: ["original"], env: { A: "original" } })
  const spawned = spawn(spec)
  spec.argv[0] = "changed"
  spec.env.A = "changed"
  const pid = await spawned
  await supervisor.start(pid)
  expect(contexts.get(pid)!.request.argv).toEqual(["original"])
  expect(contexts.get(pid)!.request.env).toEqual({ A: "original" })
  contexts.get(pid)!.exit(0)
})

test("kill records signal, interrupts, revokes and publishes logical exit before teardown", async () => {
  const { supervisor, root, contexts, terminated, spawn } = fixture()
  const pid = await spawn(request())
  await supervisor.start(pid)
  const context = contexts.get(pid)!
  const order: string[] = []
  context.registerRevocation(() => {
    expect(controlLoad(context.interrupt, 0)).toBe(Signal.SIGINT)
    expect(controlLoad(context.requestedSignal, 0)).toBe(Signal.SIGINT)
    order.push("revoked")
  })
  supervisor.onChildExit((event) => {
    if (event.pid === pid) order.push("exit")
  })
  supervisor.kill(pid, Signal.SIGINT)
  // No guest checkpoint or default-action acknowledgement is needed.
  expect(order).toEqual(["revoked", "exit"])
  expect(terminated).toEqual([pid])
  expect(supervisor.childExited(root, pid)).toBe(true)
  expect(controlExchange(context.interrupt, 0, 0)).toBe(Signal.SIGINT)
  expect(controlLoad(context.requestedSignal, 0)).toBe(Signal.SIGINT)
  context.exit(0) // Late zombie messages cannot change recorded cancellation.
  expect(supervisor.wait(root, pid)).toEqual({
    kind: "signaled",
    code: Signal.SIGINT,
    status: 130,
  })
})

test("killJob includes same-job descendants but preserves explicit background jobs", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  const foreground = await spawn(request())
  const background = await spawn(request({ job: -1 }))
  await supervisor.start(foreground)
  await supervisor.start(background)
  const child = await spawn(request({ job: supervisor.jobOf(foreground) }), foreground)
  await supervisor.start(child)
  const descendant = await spawn(request({ job: -1 }), child)
  await supervisor.start(descendant)
  expect(supervisor.jobOf(child)).toBe(supervisor.jobOf(foreground))
  expect(supervisor.jobOf(descendant)).not.toBe(supervisor.jobOf(foreground))
  expect(supervisor.job(supervisor.jobOf(background))!.foreground).toBe(false)
  const selectedRecords = [supervisor.get(foreground)!, supervisor.get(child)!]
  supervisor.killJob(supervisor.jobOf(foreground), Signal.SIGTERM)
  for (const record of selectedRecords) {
    expect(record.result).toEqual({ kind: "signaled", code: Signal.SIGTERM, status: 143 })
  }
  expect(supervisor.get(child)).toBeUndefined() // A dead parent's zombie child is collected.
  expect(controlLoad(contexts.get(descendant)!.interrupt, 0)).toBe(0)
  expect(supervisor.wait(child, descendant)).toBeNull()
  contexts.get(descendant)!.exit(0)
  expect(supervisor.wait(root, background)).toBeNull()
  contexts.get(background)!.exit(11)
  expect(await supervisor.waitForExit(root, background)).toEqual({
    kind: "exited",
    code: 11,
    status: 11,
  })
})

test("pending processes killed before module activation never launch", async () => {
  const { registry, supervisor, root, contexts, spawn } = fixture()
  const activation = deferred<WebAssembly.Module>()
  registry.register("slow", { module: () => activation.promise, adapter: "preview1" })
  const pid = await spawn(request({ executable: "slow" }))
  const starting = supervisor.start(pid)
  supervisor.kill(pid, Signal.SIGKILL)
  activation.resolve(module)
  await starting
  expect(contexts.has(pid)).toBe(false)
  expect(supervisor.wait(root, pid)).toEqual({
    kind: "signaled",
    code: Signal.SIGKILL,
    status: 137,
  })
})

test("late asynchronous launch handles are terminated and late revocation hooks run immediately", async () => {
  const handle = deferred<{ terminate(): void }>()
  let context!: ProcessContext,
    terminated = 0,
    revoked = 0
  const { supervisor, root, spawn } = fixture({}, (value) => {
    context = value
    return handle.promise
  })
  const pid = await spawn(request())
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  supervisor.kill(pid, Signal.SIGPIPE)
  context.defaultSignal(Signal.SIGPIPE)
  context.registerRevocation(() => revoked++)
  handle.resolve({
    terminate() {
      terminated++
    },
  })
  await supervisor.start(pid)
  expect(terminated).toBe(1)
  expect(revoked).toBe(1)
  expect(supervisor.wait(root, pid)).toEqual({
    kind: "signaled",
    code: Signal.SIGPIPE,
    status: 141,
  })
})

test("revocation exceptions do not strand descriptors, waiters or other job members", async () => {
  const { supervisor, root, contexts, terminated, spawn } = fixture()
  const a = await spawn(request())
  const b = await spawn(request({ job: supervisor.jobOf(a) }))
  await supervisor.start(a)
  await supervisor.start(b)
  contexts.get(a)!.registerRevocation(() => {
    throw new Error("broken resource")
  })
  let secondHook = false
  contexts.get(a)!.registerRevocation(() => {
    secondHook = true
  })
  supervisor.killJob(supervisor.jobOf(a), Signal.SIGKILL)
  expect(secondHook).toBe(true)
  expect(await supervisor.waitForExit(root, a)).toEqual({
    kind: "signaled",
    code: Signal.SIGKILL,
    status: 137,
  })
  expect(await supervisor.waitForExit(root, b)).toEqual({
    kind: "signaled",
    code: Signal.SIGKILL,
    status: 137,
  })
  expect(terminated.toSorted()).toEqual([a, b].toSorted())
})

test("handled SIGINT may exit zero and pending requested signal never reclassifies a later trap", async () => {
  const { supervisor, root, contexts, terminated, spawn } = fixture()
  const handled = await spawn(request())
  const crashed = await spawn(request())
  await supervisor.start(handled)
  await supervisor.start(crashed)
  setSignalDisposition(contexts.get(handled)!.signalState, Signal.SIGINT, SignalDisposition.HANDLE)
  setSignalDisposition(contexts.get(crashed)!.signalState, Signal.SIGINT, SignalDisposition.HANDLE)
  supervisor.kill(handled, Signal.SIGINT)
  expect(controlExchange(contexts.get(handled)!.interrupt, 0, 0)).toBe(Signal.SIGINT)
  expect(supervisor.wait(root, handled)).toBeNull()
  expect(terminated).toEqual([])
  contexts.get(handled)!.exit(0)
  expect(supervisor.wait(root, handled)).toEqual({ kind: "exited", code: 0, status: 0 })
  supervisor.kill(crashed, Signal.SIGINT)
  controlExchange(contexts.get(crashed)!.interrupt, 0, 0)
  contexts.get(crashed)!.fail(new WebAssembly.RuntimeError("unrelated trap after handling"))
  expect(supervisor.wait(root, crashed)).toEqual({ kind: "exited", code: 126, status: 126 })
})

test("SIGKILL during a handler overrides later handled exits and default actions", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  const pid = await spawn(request())
  await supervisor.start(pid)
  setSignalDisposition(contexts.get(pid)!.signalState, Signal.SIGINT, SignalDisposition.HANDLE)
  supervisor.kill(pid, Signal.SIGINT)
  controlExchange(contexts.get(pid)!.interrupt, 0, 0)
  supervisor.kill(pid, Signal.SIGKILL)
  contexts.get(pid)!.exit(0)
  contexts.get(pid)!.defaultSignal(Signal.SIGINT)
  expect(supervisor.wait(root, pid)).toEqual({ kind: "signaled", code: 9, status: 137 })
})

test("handled EPIPE keeps its exit code but the explicit default SIGPIPE action reports141", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  const handled = await spawn(request()),
    unhandled = await spawn(request())
  await supervisor.start(handled)
  await supervisor.start(unhandled)
  contexts.get(handled)!.exit(23)
  contexts.get(unhandled)!.defaultSignal(Signal.SIGPIPE)
  expect(supervisor.wait(root, handled)).toEqual({ kind: "exited", code: 23, status: 23 })
  expect(supervisor.wait(root, unhandled)).toEqual({ kind: "signaled", code: 13, status: 141 })
})

test("reaping an ancestor preserves descendant job discovery and released pids cannot be reused", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  const a = await spawn(request())
  await supervisor.start(a)
  const descendant = await spawn(request({ job: supervisor.jobOf(a) }), a)
  await supervisor.start(descendant)
  const job = supervisor.jobOf(a)
  contexts.get(a)!.exit(0)
  supervisor.reap(root, a)
  const orphan = supervisor.get(descendant)!
  supervisor.killJob(job, Signal.SIGKILL)
  expect(orphan.result!.status).toBe(137)
  expect(supervisor.get(descendant)).toBeUndefined()
  expect(await spawn(request())).toBeGreaterThan(descendant)
})

test("dispose cancels pending starts and refuses later spawns", async () => {
  const { registry, supervisor, root, contexts, spawn } = fixture()
  const activation = deferred<WebAssembly.Module>()
  registry.register("slow", { module: () => activation.promise, adapter: "preview1" })
  const pid = await spawn(request({ executable: "slow" }))
  const waiting = supervisor.waitForExit(root, pid)
  supervisor.dispose()
  activation.resolve(module)
  expect((await waiting).status).toBe(137)
  expect(contexts.has(pid)).toBe(false)
  await expectRefused(spawn(request()), ProcessErrno.SRCH)
})

test("job teardown tolerates exit observers reaping another target synchronously", async () => {
  const { supervisor, root, spawn } = fixture()
  const a = await spawn(request())
  const b = await spawn(request({ job: supervisor.jobOf(a) }))
  await supervisor.start(a)
  await supervisor.start(b)
  supervisor.onChildExit((event) => {
    if (event.pid !== a) return
    supervisor.kill(b, Signal.SIGKILL)
    supervisor.reap(root, b)
  })
  expect(() => supervisor.killJob(supervisor.jobOf(a), Signal.SIGKILL)).not.toThrow()
  supervisor.dispose()
})

test("identity exhaustion never wraps to a reused or negative pid", () => {
  const allocator = new ProcessIdentityAllocator()
  allocator.observePid(0x7ffffffd)
  expect(allocator.pid()).toBe(0x7ffffffe)
  expect(() => allocator.pid()).toThrow("exhausted")
  expect(allocator.job()).toBe(1)
})

test("the kernel FIFO holder pid is never issued or observed", () => {
  const allocator = new ProcessIdentityAllocator()
  expect(KERNEL_FIFO_HOLDER_PID).toBe(0x7fffffff)
  expect(() => allocator.observePid(KERNEL_FIFO_HOLDER_PID)).toThrow(RangeError)
  allocator.observePid(0x7ffffffe)
  expect(() => allocator.pid()).toThrow(expect.objectContaining({ errno: ProcessErrno.AGAIN }))
  // Jobs are a namespace of their own and keep their last identity.
  allocator.observeJob(0x7ffffffe)
  expect(allocator.job()).toBe(0x7fffffff)
})

test("killJob records every member before any teardown callback can spawn more descendants", async () => {
  const { supervisor, contexts, spawn } = fixture()
  const a = await spawn(request())
  const b = await spawn(request({ job: supervisor.jobOf(a) }))
  await supervisor.start(a)
  await supervisor.start(b)
  let spawned: Promise<number> | undefined
  contexts.get(a)!.registerRevocation(() => {
    expect(controlLoad(contexts.get(b)!.requestedSignal, 0)).toBe(Signal.SIGKILL)
    spawned = spawn(request(), b)
  })
  supervisor.killJob(supervisor.jobOf(a), Signal.SIGKILL)
  // The owner decides a spawn on a later turn, after killJob returns, so the refusal checks that
  // the recorded SIGKILL stuck; the assertion inside the callback checks it came first.
  await expectRefused(spawned, ProcessErrno.SRCH)
})

test("job wait releases retained final-member metadata without affecting background descendants", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  const a = await spawn(request())
  await supervisor.start(a)
  const job = supervisor.jobOf(a)
  const b = await spawn(request({ job: -1 }), a)
  await supervisor.start(b)
  const descendantJob = supervisor.jobOf(b)
  contexts.get(a)!.exit(0)
  supervisor.reap(root, a)
  expect(supervisor.job(job)).toBeDefined()
  expect(supervisor.job(descendantJob)).toBeDefined()
  contexts.get(b)!.exit(0)
  expect(supervisor.get(b)).toBeUndefined()
  expect(() => supervisor.reap(a, b)).toThrow()
  expect(supervisor.waitJob(root, job)?.status).toBe(0)
  expect(supervisor.waitJob(root, descendantJob)?.status).toBe(0)
  expect(supervisor.job(job)).toBeUndefined()
  expect(supervisor.job(descendantJob)).toBeUndefined()
})

test("an already recorded job SIGKILL cannot be replaced by a reentrant handled exit", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  const a = await spawn(request())
  const b = await spawn(request({ job: supervisor.jobOf(a) }))
  await supervisor.start(a)
  await supervisor.start(b)
  contexts.get(a)!.registerRevocation(() => {
    supervisor.kill(b, Signal.SIGINT)
    contexts.get(b)!.exit(0)
  })
  supervisor.killJob(supervisor.jobOf(a), Signal.SIGKILL)
  // Reaping collects the child's directory row, so its words are read first.
  expect(controlLoad(contexts.get(b)!.interrupt, 0)).toBe(9)
  expect(supervisor.wait(root, b)).toEqual({ kind: "signaled", code: 9, status: 137 })
})

test("explicit adopted job ids cannot be reused after their final member is reaped", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  const pid = await spawn(request())
  const job = supervisor.jobOf(pid)
  await supervisor.start(pid)
  contexts.get(pid)!.exit(0)
  supervisor.reap(root, pid)
  await expectRefused(spawn(request({ job })), ProcessErrno.CHILD)
})

test("a guest-side SIGKILL recorded before a delayed broker notification wins an exit ACK", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  const pid = await spawn(request())
  await supervisor.start(pid)
  const context = contexts.get(pid)!
  controlStore(context.requestedSignal, 0, Signal.SIGKILL)
  controlStore(context.interrupt, 0, Signal.SIGKILL)
  context.exit(0)
  expect(supervisor.wait(root, pid)).toEqual({ kind: "signaled", code: 9, status: 137 })
})

test("observing an already delivered signal records it without publishing a second interrupt", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  const pid = await spawn(request())
  await supervisor.start(pid)
  const context = contexts.get(pid)!
  setSignalDisposition(context.signalState, Signal.SIGINT, SignalDisposition.HANDLE)
  for (let request = 0; request < 2; request++) {
    controlStore(context.requestedSignal, 0, Signal.SIGINT)
    controlStore(context.interrupt, 0, Signal.SIGINT)
    expect(controlExchange(context.interrupt, 0, 0)).toBe(Signal.SIGINT)
    supervisor.observeSignal(pid, Signal.SIGINT)
    expect(supervisor.get(pid)!.signal).toBe(Signal.SIGINT)
    expect(controlLoad(context.interrupt, 0)).toBe(0)
  }
  context.exit(0)
  expect(supervisor.wait(root, pid)!.status).toBe(0)
})

test("observing an already published SIGKILL still revokes and completes the process", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  const pid = await spawn(request())
  await supervisor.start(pid)
  controlStore(contexts.get(pid)!.requestedSignal, 0, Signal.SIGKILL)
  supervisor.observeSignal(pid, Signal.SIGKILL)
  expect(supervisor.wait(root, pid)!.status).toBe(137)
})

for (const delivery of ["kill", "killJob", "defaultSignal", "observeSignal"] as const) {
  test(`${delivery} cannot downgrade a guest SIGKILL published before host observation`, async () => {
    const { supervisor, root, contexts, spawn } = fixture()
    const pid = await spawn(request())
    await supervisor.start(pid)
    const context = contexts.get(pid)!
    controlStore(context.requestedSignal, 0, Signal.SIGKILL)
    controlStore(context.interrupt, 0, Signal.SIGKILL)
    if (delivery === "killJob") supervisor.killJob(supervisor.jobOf(pid), Signal.SIGTERM)
    else supervisor[delivery](pid, Signal.SIGINT)
    expect(supervisor.childExited(root, pid)).toBe(true)
    expect(controlLoad(context.requestedSignal, 0)).toBe(9)
    expect(controlLoad(context.interrupt, 0)).toBe(9)
    context.exit(0)
    expect(supervisor.wait(root, pid)!.status).toBe(137)
  })
}

test("a terminal exit cannot be replaced by a later SIGKILL request", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  const pid = await spawn(request())
  await supervisor.start(pid)
  const context = contexts.get(pid)!
  context.exit(23)
  supervisor.kill(pid, Signal.SIGKILL)
  expect(controlLoad(context.requestedSignal, 0)).toBe(0)
  expect(supervisor.wait(root, pid)).toEqual({ kind: "exited", code: 23, status: 23 })
})

test("default action adopts a shared terminal winner even before its signal words are published", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  const pid = await spawn(request())
  await supervisor.start(pid)
  const context = contexts.get(pid)!
  claimOutcome(context.outcome, { kind: "signaled", code: 9 })
  expect(() => context.defaultSignal()).not.toThrow()
  expect(controlLoad(context.requestedSignal, 0)).toBe(9)
  expect(controlLoad(context.interrupt, 0)).toBe(9)
  expect(supervisor.wait(root, pid)).toEqual({ kind: "signaled", code: 9, status: 137 })
})

test("a shared terminal winner prevents launch even before pending signal publication", async () => {
  const { registry, supervisor, root, contexts, spawn } = fixture()
  const activation = deferred<WebAssembly.Module>()
  registry.register("slow", { module: () => activation.promise, adapter: "preview1" })
  const pid = await spawn(request({ executable: "slow" }))
  claimOutcome(supervisor.get(pid)!.outcome, { kind: "signaled", code: 9 })
  activation.resolve(module)
  await supervisor.start(pid)
  expect(contexts.size).toBe(0)
  expect(supervisor.wait(root, pid)).toEqual({ kind: "signaled", code: 9, status: 137 })
})

test("a parent with a sealed terminal outcome cannot spawn descendants before host finalization", async () => {
  const { supervisor, root, spawn } = fixture()
  claimOutcome(supervisor.get(root)!.outcome, { kind: "signaled", code: 9 })
  await expectRefused(spawn(request()), ProcessErrno.SRCH)
})

test("signal state starts default, adopts all cells, and validates registration", () => {
  const state = createSignalState()
  expect(state.length).toBe(65)
  for (const sig of [2, 13, 15, 64])
    expect(signalDisposition(state, sig)).toBe(SignalDisposition.DEFAULT)
  setSignalDisposition(state, 15, SignalDisposition.HANDLE)
  expect(createSignalState(state)).toBe(state)
  expect(signalDisposition(createSignalState(state.buffer as SharedArrayBuffer), 15)).toBe(
    SignalDisposition.HANDLE,
  )
  for (const sig of [0, 9, 65, -1, 1.5])
    expect(() => setSignalDisposition(state, sig, SignalDisposition.HANDLE)).toThrow()
  for (const mode of [-1, 3, 4, 1.5]) expect(() => setSignalDisposition(state, 2, mode)).toThrow()
  expect(() => createSignalState(new Int32Array(new SharedArrayBuffer(4)))).toThrow()
})

test("distinct pending signals coalesce individually and dequeue in signal order", () => {
  const state = createSignalState()
  for (const sig of [2, 13, 15]) setSignalDisposition(state, sig, SignalDisposition.HANDLE)
  expect(publishSignal(state, 15)).toBe("handled")
  expect(publishSignal(state, 2)).toBe("handled")
  expect(publishSignal(state, 13)).toBe("handled")
  expect(publishSignal(state, 2)).toBe("handled")
  expect(controlLoad(state, 2)).toBe(SignalDisposition.HANDLE | SIGNAL_PENDING)
  expect([takeSignal(state), takeSignal(state), takeSignal(state), takeSignal(state)]).toEqual([
    2, 13, 15, 0,
  ])
  expect(signalDisposition(state, 2)).toBe(SignalDisposition.HANDLE)
})

test("pending disposition changes ignore or select default atomically", () => {
  const state = createSignalState()
  setSignalDisposition(state, 13, SignalDisposition.HANDLE)
  publishSignal(state, 13)
  expect(setSignalDisposition(state, 13, SignalDisposition.IGNORE)).toBe(false)
  expect(takeSignal(state)).toBe(0)
  expect(publishSignal(state, 13)).toBe("ignore")
  setSignalDisposition(state, 2, SignalDisposition.HANDLE)
  publishSignal(state, 2)
  expect(setSignalDisposition(state, 2, SignalDisposition.DEFAULT)).toBe(true)
  expect(takeSignal(state)).toBe(0)
  expect(publishSignal(state, 15)).toBe("default")
  expect(publishSignal(state, 9)).toBe("default")
})

test("dequeue clears pending before a once handler restores default", () => {
  const state = createSignalState()
  setSignalDisposition(state, 2, SignalDisposition.HANDLE)
  publishSignal(state, 2)
  expect(takeSignal(state)).toBe(2)
  expect(setSignalDisposition(state, 2, SignalDisposition.DEFAULT)).toBe(false)
  expect(publishSignal(state, 2)).toBe("default")
})

for (const sig of [Signal.SIGINT, Signal.SIGTERM, Signal.SIGPIPE]) {
  test(`default signal ${sig} immediately revokes, terminates and preserves its typed outcome`, async () => {
    const { supervisor, root, contexts, terminated, spawn } = fixture()
    const pid = await spawn(request())
    await supervisor.start(pid)
    let revoked = 0
    contexts.get(pid)!.registerRevocation(() => revoked++)
    supervisor.kill(pid, sig)
    expect(supervisor.childExited(root, pid)).toBe(true)
    expect(revoked).toBe(1)
    expect(terminated).toEqual([pid])
    contexts.get(pid)!.exit(0)
    expect(supervisor.wait(root, pid)!.kind).toBe("signaled")
  })
  test(`registered signal ${sig} leaves the guest's own exit authoritative`, async () => {
    const { supervisor, root, contexts, terminated, spawn } = fixture()
    const pid = await spawn(request())
    await supervisor.start(pid)
    const context = contexts.get(pid)!
    setSignalDisposition(context.signalState, sig, SignalDisposition.HANDLE)
    supervisor.kill(pid, sig)
    expect(supervisor.wait(root, pid)).toBeNull()
    expect(terminated).toEqual([])
    expect(takeSignal(context.signalState)).toBe(sig)
    expect(setSignalDisposition(context.signalState, sig, SignalDisposition.DEFAULT)).toBe(false)
    supervisor.observeSignal(pid, sig)
    expect(takeSignal(context.signalState)).toBe(0)
    expect(supervisor.wait(root, pid)).toBeNull()
    context.exit(23)
    expect(supervisor.wait(root, pid)).toEqual({ kind: "exited", code: 23, status: 23 })
  })
}

test("ignored PIPE does not interrupt and preserves the EPIPE handler's exit", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  const pid = await spawn(request())
  await supervisor.start(pid)
  const context = contexts.get(pid)!
  setSignalDisposition(context.signalState, 13, SignalDisposition.IGNORE)
  supervisor.kill(pid, 13)
  expect(controlLoad(context.interrupt, 0)).toBe(0)
  expect(takeSignal(context.signalState)).toBe(0)
  expect(supervisor.wait(root, pid)).toBeNull()
  context.exit(23)
  expect(supervisor.wait(root, pid)!.status).toBe(23)
})

test("mixed jobs preclaim every default fatal outcome before reentrant teardown", async () => {
  const { supervisor, root, contexts, terminated, spawn } = fixture()
  const a = await spawn(request())
  const job = supervisor.jobOf(a)
  const b = await spawn(request({ job }))
  const handled = await spawn(request({ job }))
  const ignored = await spawn(request({ job }))
  for (const pid of [a, b, handled, ignored]) await supervisor.start(pid)
  setSignalDisposition(contexts.get(handled)!.signalState, 15, SignalDisposition.HANDLE)
  setSignalDisposition(contexts.get(ignored)!.signalState, 15, SignalDisposition.IGNORE)
  let spawned: Promise<number> | undefined
  contexts.get(a)!.registerRevocation(() => {
    contexts.get(b)!.exit(0)
    spawned = spawn(request(), b)
  })
  supervisor.killJob(job, 15)
  // Refused once the owner reaches the spawn, after killJob returns, because b has exited.
  await expectRefused(spawned, ProcessErrno.SRCH)
  for (const pid of [a, b])
    expect(supervisor.wait(root, pid)).toEqual({ kind: "signaled", code: 15, status: 143 })
  expect(terminated.toSorted()).toEqual([a, b].toSorted())
  expect(takeSignal(contexts.get(handled)!.signalState)).toBe(15)
  expect(controlLoad(contexts.get(ignored)!.interrupt, 0)).toBe(0)
  expect(supervisor.wait(root, handled)).toBeNull()
  expect(supervisor.wait(root, ignored)).toBeNull()
  supervisor.dispose()
})

test("children start with default dispositions for the signals their parent handles", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  setSignalDisposition(supervisor.get(root)!.signalState, 2, SignalDisposition.HANDLE)
  const pid = await spawn(request())
  await supervisor.start(pid)
  const state = contexts.get(pid)!.signalState
  expect(state).toBe(supervisor.get(pid)!.signalState)
  expect(signalDisposition(state, 2)).toBe(SignalDisposition.DEFAULT)
})

test("shared request preclaims default before delayed host observation", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  const pid = await spawn(request())
  await supervisor.start(pid)
  const context = contexts.get(pid)!
  const result = requestSignal(context, 15)
  expect(result.action).toBe("default")
  expect(result.outcome).toEqual({ kind: "signaled", code: 15, status: 143 })
  setSignalDisposition(context.signalState, 15, SignalDisposition.HANDLE)
  context.exit(0)
  supervisor.observeSignal(pid, 15)
  expect(supervisor.wait(root, pid)).toEqual({ kind: "signaled", code: 15, status: 143 })
})

test("shared request does not replay handled root delivery on supervisor adoption", () => {
  const transport = {
    signalState: createSignalState(),
    interrupt: new Int32Array(new SharedArrayBuffer(4)),
    requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
    outcome: outcomeWord(),
  }
  setSignalDisposition(transport.signalState, 2, SignalDisposition.HANDLE)
  expect(requestSignal(transport, 2)).toEqual({ action: "handled", outcome: null })
  expect(takeSignal(transport.signalState)).toBe(2)
  setSignalDisposition(transport.signalState, 2, SignalDisposition.DEFAULT)
  const supervisor = new ProcessSupervisor({
    registry: new ExecutableRegistry(),
    launch: () => ({ terminate() {} }),
  })
  const root = supervisor.createRoot(transport)
  supervisor.observeSignal(root, 2)
  expect(supervisor.get(root)!.result).toBeNull()
  expect(supervisor.get(root)!.signalState).toBe(transport.signalState)
  expect(supervisor.get(root)!.outcome).toBe(transport.outcome)
  expect(takeSignal(transport.signalState)).toBe(0)
  supervisor.dispose()
})

for (const sig of [2, 13, 15]) {
  test(`default signal ${sig} prevents a starting guest from launching`, async () => {
    const { supervisor, root, registry, contexts, spawn } = fixture()
    const activation = deferred<WebAssembly.Module>()
    registry.register("slow", { module: () => activation.promise, adapter: "preview1" })
    const pid = await spawn(request({ executable: "slow" }))
    supervisor.kill(pid, sig)
    activation.resolve(module)
    await supervisor.start(pid)
    expect(contexts.has(pid)).toBe(false)
    expect(supervisor.wait(root, pid)).toEqual({
      kind: "signaled",
      code: sig,
      status: 128 + sig,
    })
  })
}

test("changing pending handled signal to default selects immediate guest default action", async () => {
  const { supervisor, root, contexts, terminated, spawn } = fixture()
  const pid = await spawn(request())
  await supervisor.start(pid)
  const context = contexts.get(pid)!
  setSignalDisposition(context.signalState, 2, SignalDisposition.HANDLE)
  supervisor.kill(pid, 2)
  if (setSignalDisposition(context.signalState, 2, SignalDisposition.DEFAULT))
    context.defaultSignal(2)
  expect(setSignalDisposition(context.signalState, 2, SignalDisposition.DEFAULT)).toBe(false)
  expect(terminated).toEqual([pid])
  expect(supervisor.wait(root, pid)).toEqual({ kind: "signaled", code: 2, status: 130 })
})

for (const sig of [1, 10, 64]) {
  test(`self-raised signal ${sig} adopts its typed outcome`, async () => {
    const { supervisor, root, contexts, spawn } = fixture()
    const pid = await spawn(request())
    await supervisor.start(pid)
    const context = contexts.get(pid)!
    expect(requestSignal(context, sig)).toEqual({
      action: "default",
      outcome: { kind: "signaled", code: sig, status: 128 + sig },
    })
    expect(() => supervisor.observeSignal(pid, sig)).not.toThrow()
    expect(supervisor.wait(root, pid)).toEqual({ kind: "signaled", code: sig, status: 128 + sig })
  })
  test(`self-raised signal ${sig} handler removal can select explicit default action`, async () => {
    const { supervisor, root, contexts, spawn } = fixture()
    const pid = await spawn(request())
    await supervisor.start(pid)
    const context = contexts.get(pid)!
    setSignalDisposition(context.signalState, sig, SignalDisposition.HANDLE)
    expect(requestSignal(context, sig).action).toBe("handled")
    expect(() => supervisor.observeSignal(pid, sig)).not.toThrow()
    expect(supervisor.wait(root, pid)).toBeNull()
    if (setSignalDisposition(context.signalState, sig, SignalDisposition.DEFAULT))
      context.defaultSignal(sig)
    expect(supervisor.wait(root, pid)).toEqual({ kind: "signaled", code: sig, status: 128 + sig })
  })
}

test("generic self-raise rejects out-of-range signals and KILL bypasses raw ignore", async () => {
  const { supervisor, root, contexts, spawn } = fixture()
  const pid = await spawn(request())
  await supervisor.start(pid)
  const context = contexts.get(pid)!
  for (const sig of [0, -1, 65, 1.5]) {
    expect(() => requestSignal(context, sig)).toThrow()
    expect(() => supervisor.observeSignal(pid, sig)).toThrow()
    expect(() => context.defaultSignal(sig)).toThrow()
  }
  controlStore(context.signalState, 9, SignalDisposition.IGNORE)
  expect(requestSignal(context, 9).outcome).toEqual({ kind: "signaled", code: 9, status: 137 })
  supervisor.observeSignal(pid, 9)
  expect(supervisor.wait(root, pid)!.status).toBe(137)
})

test("the source-graph walk counts the imports Node's type stripping keeps", () => {
  const root = mkdtempSync(join(tmpdir(), "source-graph-"))
  // tsc accepts each module, but Node keeps the import and cannot resolve `./thing.js` from source.
  const loads = {
    "value-as-type.ts": 'import { Thing } from "./thing.js"\nexport type Named = Thing\n',
    "inline-type.ts": 'import { type Thing } from "./thing.js"\nexport type Named = Thing\n',
    "inline-type-export.ts": 'export { type Thing } from "./thing.js"\n',
    "inline-type-after-comment.ts":
      'import {\n  // the class\n  type Thing,\n} from "./thing.js"\nexport type Named = Thing\n',
    "brace-in-comment.ts":
      'import { /* } */ type Thing } from "./thing.js"\nexport type Named = Thing\n',
    // A value import of an export named `type`, not a modifier.
    "named-type.ts": 'import { type } from "./thing.js"\nexport const value = type\n',
    "named-type-renamed.ts":
      'import { type as kind } from "./thing.js"\nexport const value = kind\n',
    "dynamic.ts": 'export const load = () => import("./thing.js")\n',
  }
  // Node erases these whole, so they load nothing.
  const erased = {
    "type-only.ts": 'import type { Thing } from "./thing.js"\nexport type Named = Thing\n',
    "type-only-export.ts": 'export type { Thing } from "./thing.js"\n',
    "type-only-after-comment.ts":
      'import type /* { */ { Thing } from "./thing.js"\nexport type Named = Thing\n',
  }
  try {
    writeFileSync(join(root, "thing.ts"), "export class Thing {}\n")
    for (const [name, code] of Object.entries({ ...loads, ...erased }))
      writeFileSync(join(root, name), code)
    for (const name of Object.keys(loads))
      expect(sourceGraphViolations([name], root)).toEqual([`${name} imports ./thing.js`])
    for (const name of Object.keys(erased)) expect(sourceGraphViolations([name], root)).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("shared signal helper imports directly under Node strip-only TypeScript", () => {
  // Every module these entries reach, including ones loaded only on some paths, loads under Node.
  expect(sourceGraphViolations(["proc/signals.ts", "proc/outcome.ts"])).toEqual([])
  const url = new URL("../proc/signals.ts", import.meta.url).href
  const script = `
    import assert from "node:assert/strict";
    const { createSignalState, requestSignal, setSignalDisposition, SignalDisposition, takeSignal } = await import(${JSON.stringify(url)});
    const { outcomeWord } = await import(${JSON.stringify(new URL("../proc/outcome.ts", import.meta.url).href)});
    const transport = {
      signalState: createSignalState(), interrupt: new Int32Array(new SharedArrayBuffer(4)),
      requestedSignal: new Int32Array(new SharedArrayBuffer(4)), outcome: outcomeWord(),
    };
    setSignalDisposition(transport.signalState, 64, SignalDisposition.HANDLE);
    assert.equal(requestSignal(transport, 64).action, "handled");
    assert.equal(takeSignal(transport.signalState), 64);
    assert.throws(() => setSignalDisposition(transport.signalState, 9, SignalDisposition.IGNORE), { name: "ProcessError", errno: 28 });
  `
  const result = spawnSync("node", ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: CHILD_LIMIT_MS,
  })
  expect(result.error).toBeUndefined()
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
})

for (const finalizeParent of [false, true]) {
  test(`previously admitted foreground and background spawns survive lazy registration (parent finalized=${finalizeParent})`, async () => {
    const { supervisor, root, contexts, spawn, transport } = fixture()
    const parent = supervisor.get(root)!
    const rootTransport = transport(root)
    const foregroundPid = supervisor.table.identities.pid()
    const foregroundTransport = reserveDirectoryProcess(
      rootTransport,
      foregroundPid,
      root,
      parent.job,
      root,
      workerProcessState(rootTransport).jobSlot,
    )
    const foregroundState = workerProcessState(foregroundTransport)
    const foregroundOutcome = foregroundState.signals.outcome
    const state = foregroundState.signals.signalState
    const backgroundPid = supervisor.table.identities.pid()
    const backgroundJob = supervisor.table.identities.job()
    const backgroundTransport = reserveDirectoryProcess(
      rootTransport,
      backgroundPid,
      root,
      backgroundJob,
      root,
    )
    const backgroundState = workerProcessState(backgroundTransport)
    claimOutcome(foregroundOutcome, { kind: "signaled", code: 2 })
    claimOutcome(parent.outcome, { kind: "signaled", code: 2 })
    if (finalizeParent) supervisor.observeSignal(root, 2)
    await expectRefused(spawn(request()), ProcessErrno.SRCH)
    setSignalDisposition(state, 15, SignalDisposition.HANDLE)
    const foreground = adoptDirectoryChild(
      supervisor,
      root,
      request({ job: parent.job }),
      foregroundTransport,
      foregroundState.signals,
    )
    const background = adoptDirectoryChild(
      supervisor,
      root,
      request({ job: -1 }),
      backgroundTransport,
      backgroundState.signals,
    )
    expect(backgroundState.job).toBe(backgroundJob)
    expect(supervisor.get(foreground)!.signalState).toBe(state)
    expect(signalDisposition(state, 15)).toBe(SignalDisposition.HANDLE)
    expect(supervisor.get(foreground)!.outcome).toBe(foregroundOutcome)
    await supervisor.start(foreground)
    await supervisor.start(background)
    expect(contexts.has(foreground)).toBe(false)
    expect(claimOutcome(foregroundOutcome, { kind: "exited", code: 99 })).toEqual({
      kind: "signaled",
      code: 2,
      status: 130,
    })
    if (finalizeParent) {
      expect(supervisor.get(foreground)).toBeUndefined()
      expect(() => supervisor.wait(root, foreground)).toThrow()
    } else
      expect(supervisor.wait(root, foreground)).toEqual({ kind: "signaled", code: 2, status: 130 })
    expect(contexts.has(background)).toBe(true)
    expect(supervisor.jobOf(background)).not.toBe(parent.job)
    expect(supervisor.wait(root, background)).toBeNull()
    let spawned: Promise<number> | undefined
    contexts.get(background)!.registerRevocation(() => {
      spawned = spawn(request())
    })
    const backgroundRecord = supervisor.get(background)!
    contexts.get(background)!.exit(23)
    // Refused once the owner reaches the spawn, after the exit returns: the root's outcome is
    // already claimed.
    await expectRefused(spawned, ProcessErrno.SRCH)
    expect(backgroundRecord.result).toEqual({ kind: "exited", code: 23, status: 23 })
    if (finalizeParent) {
      expect(supervisor.get(background)).toBeUndefined()
      expect(() => supervisor.wait(root, background)).toThrow()
    } else
      expect(supervisor.wait(root, background)).toEqual({ kind: "exited", code: 23, status: 23 })
    supervisor.dispose()
  })
}

test("admitted registration validates its published row, job selection and supervisor lifetime", () => {
  const { supervisor, root, transport } = fixture()
  const rootTransport = transport(root)
  const pid = supervisor.table.identities.pid()
  const row = reserveDirectoryProcess(
    rootTransport,
    pid,
    root,
    supervisor.get(root)!.job,
    root,
    workerProcessState(rootTransport).jobSlot,
  )
  const refusal = (
    parentPid: number,
    spec: SpawnRequest,
    reservation: Partial<AdmittedSpawnReservation> = {},
  ) => {
    try {
      adoptDirectoryChild(supervisor, parentPid, spec, row, reservation)
    } catch (error) {
      return (error as ProcessError).errno
    }
  }
  expect(refusal(root, request(), { pid: root })).toBe(ProcessErrno.INVAL)
  expect(refusal(root, request(), { processIdentity: { pid: root, parentPid: 0 } })).toBe(
    ProcessErrno.INVAL,
  )
  expect(refusal(root, request({ processKind: "thread" }))).toBe(ProcessErrno.INVAL)
  expect(refusal(999999, request())).toBe(ProcessErrno.INVAL)
  expect(refusal(root, request({ job: -2 }))).toBe(ProcessErrno.INVAL)
  expect(supervisor.get(pid)).toBeUndefined()
  supervisor.dispose()
  expect(refusal(root, request())).toBe(ProcessErrno.SRCH)
})

test("a refused adoption removes only the job it created for the child", () => {
  const refusal = new ProcessError(ProcessErrno.AGAIN, "command programs refused")
  let refuse = false
  const { supervisor, root, transport } = fixture({
    commandPrograms() {
      if (refuse) throw refusal
      return undefined
    },
  })
  const rootTransport = transport(root)
  const parentJob = supervisor.get(root)!.job
  const pid = supervisor.table.identities.pid()
  const job = supervisor.table.identities.job()
  const row = reserveDirectoryProcess(rootTransport, pid, root, job, root)
  refuse = true
  expect(() => adoptDirectoryChild(supervisor, root, request({ job: -1 }), row)).toThrow(refusal)
  expect(supervisor.job(job)).toBeUndefined()
  expect(supervisor.job(parentJob)?.members.has(root)).toBe(true)
  expect(supervisor.get(pid)).toBeUndefined()
})

test("supervisor disposal drains every descriptor even when a release throws", () => {
  const failure = new Error("close failed")
  const errors: unknown[] = []
  const { supervisor, root } = fixture({ onError: (error) => errors.push(error) })
  const descriptors = supervisor.get(root)!.image.descriptors
  const released: number[] = []
  descriptors.open({ kind: "directory", handle: 1 }, 1n, 1n, () => {
    released.push(1)
    throw failure
  })
  descriptors.open({ kind: "directory", handle: 2 }, 1n, 1n, () => {
    released.push(2)
  })
  supervisor.dispose()
  expect(released.toSorted()).toEqual([1, 2])
  // The table drains every entry, then reports its release failures once.
  expect(errors).toHaveLength(1)
  expect(errors[0]).toBeInstanceOf(AggregateError)
  expect((errors[0] as AggregateError).errors).toEqual([failure])
})

test("guest signalling authority stays with self, ancestors and the job owner", async () => {
  const { supervisor, root, spawn } = fixture()
  const first = await spawn(request())
  const sibling = await spawn(request())
  const grandchild = await spawn(request({ job: supervisor.jobOf(first) }), first)
  expect(supervisor.canSignal(root, grandchild)).toBe(true)
  expect(supervisor.canSignal(first, grandchild)).toBe(true)
  expect(supervisor.canSignal(first, first)).toBe(true)
  expect(supervisor.canSignal(first, sibling)).toBe(false)
  expect(supervisor.canSignal(first, root)).toBe(false)
  expect(supervisor.canSignalJob(root, supervisor.jobOf(first))).toBe(true)
  expect(supervisor.canSignalJob(first, supervisor.jobOf(first))).toBe(false)
  supervisor.exit(first, 0)
  supervisor.reap(root, first)
  expect(supervisor.canSignal(root, grandchild)).toBe(true)
  expect(() => supervisor.canSignal(root, 123456)).toThrow("unknown process")
  expect(() => supervisor.canSignalJob(root, 123456)).toThrow("unknown job")
  supervisor.dispose()
})

test("child exit stays hidden from wait until every revocation hook and fd release finishes", async () => {
  const { supervisor, root, spawn } = fixture()
  const pid = await spawn(request())
  const visible: unknown[] = []
  supervisor.registerRevocation(pid, () => {
    visible.push(supervisor.wait(root, pid))
    supervisor.exit(pid, 99) // Reentrant cleanup cannot replace the chosen winner.
  })
  supervisor.get(pid)!.image.descriptors.open(
    {
      kind: "terminal",
      read: () => 0,
      write: () => 0,
      readiness: () => ({ readable: true, writable: false, hangup: true }),
      close: () => visible.push(supervisor.wait(root, pid)),
    },
    0n,
    0n,
  )
  supervisor.kill(pid, 9)
  expect(visible).toEqual([null, null])
  expect(supervisor.wait(root, pid)).toEqual({ kind: "signaled", code: 9, status: 137 })
  supervisor.dispose()
})

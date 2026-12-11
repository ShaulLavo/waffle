import { afterEach, expect, test } from "bun:test"
import {
  ExecutableRegistry,
  readOutcome,
  claimOutcome,
  type ProcessContext,
  type ProcessHandle,
  type SpawnRequest,
} from "../proc"
import { createTestVfsIdentity as createFilesystemIdentity } from "./vfs-test-fs.js"
import { FilesystemSection } from "../core/filesystem-section.js"
import {
  reapVfsIdentity,
  revokeVfsIdentity as revokeFilesystem,
  waitForVfsQuiescence as waitForFilesystemQuiescence,
} from "../vfs/runtime-bridge.js"
import { ownedSupervisor, type OwnedSupervisor } from "./support/owned-supervisor.ts"
import { CommandPrograms } from "../proc/types.js"

/** Every owned supervisor a test makes is disposed after it, even when a spawn or check fails. */
const owners: OwnedSupervisor[] = []
afterEach(() => {
  for (const owned of owners.splice(0)) owned.dispose()
})
function trackedOwner(options: Parameters<typeof ownedSupervisor>[0]): OwnedSupervisor {
  const owned = ownedSupervisor(options)
  owners.push(owned)
  return owned
}

const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
const request: SpawnRequest = {
  executable: "custom",
  argv: [],
  env: {},
  cwd: "/",
  job: 0,
  fds: [],
}
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
function registry() {
  const registry = new ExecutableRegistry()
  registry.register("custom", { module, adapter: "custom" })
  return registry
}

for (const completion of ["kill", "exit", "dispose"] as const)
  test(`${completion} publishes and revokes before fencing, but stops a custom handle only after its filesystem section drains`, async () => {
    const identity = createFilesystemIdentity()
    const section = new FilesystemSection(identity)
    const stoppedWithActiveSection: number[] = []
    let child = 0
    let context!: ProcessContext
    const owned = trackedOwner({
      registry: registry(),
      launch(value) {
        context = value
        context.registerRevocation(() => revokeFilesystem(identity))
        return {
          terminate() {
            stoppedWithActiveSection.push(Atomics.load(new Int32Array(identity.sections), 0))
          },
        }
      },
      quiesce: (pid) => (pid === child ? waitForFilesystemQuiescence(identity) : undefined),
    })
    const { supervisor, root } = owned
    child = await owned.spawn(request)
    let entered = false
    try {
      await supervisor.start(child)
      section.enter()
      entered = true
      const record = supervisor.get(child)!
      const waiting = supervisor.waitForExit(root, child)
      if (completion === "exit") context.exit(23)
      else if (completion === "kill") supervisor.kill(child, 9)
      else supervisor.dispose()
      expect(readOutcome(context.outcome)?.status).toBe(completion === "exit" ? 23 : 137)
      expect(record.revoked).toBe(true)
      expect(record.result).toBeNull()
      await turn()
      expect(stoppedWithActiveSection).toEqual([])
      section.exit()
      entered = false
      expect((await waiting).status).toBe(completion === "exit" ? 23 : 137)
      expect(stoppedWithActiveSection).toEqual([0])
    } finally {
      if (entered) section.exit()
      owned.dispose()
      await turn()
    }
  })

for (const release of ["before-fence", "after-fence"] as const)
  test(`a late custom launch handle arriving ${release} stops only after successful quiescence`, async () => {
    const admission = deferred<ProcessHandle>()
    const launched = deferred<void>()
    const fence = deferred<void>()
    let child = 0,
      stops = 0
    const owned = trackedOwner({
      registry: registry(),
      launch() {
        launched.resolve()
        return admission.promise
      },
      quiesce: (pid) => (pid === child ? fence.promise : undefined),
    })
    const { supervisor, root } = owned
    child = await owned.spawn(request)
    const starting = supervisor.start(child)
    const handle = {
      terminate() {
        stops++
      },
    }
    try {
      await launched.promise
      supervisor.kill(child, 9)
      const waiting = supervisor.waitForExit(root, child)
      if (release === "before-fence") {
        admission.resolve(handle)
        await starting
        expect(stops).toBe(0)
        expect(supervisor.get(child)!.image.handle).toBe(handle)
      }
      fence.resolve()
      expect((await waiting).status).toBe(137)
      if (release === "after-fence") {
        expect(stops).toBe(0)
        admission.resolve(handle)
        await starting
      }
      expect(stops).toBe(1)
    } finally {
      admission.resolve(handle)
      fence.resolve()
      await starting
      owned.dispose()
    }
  })

for (const failure of ["throw", "reject"] as const)
  for (const late of [false, true])
    test(`${failure}ing quiescence retains a ${late ? "late" : "running"} custom handle without physical stop`, async () => {
      const error = new Error("filesystem fence failed")
      const admission = deferred<ProcessHandle>()
      const launched = deferred<void>()
      const errors: unknown[] = []
      let child = 0,
        stops = 0
      const handle = {
        terminate() {
          stops++
        },
      }
      const owned = trackedOwner({
        registry: registry(),
        launch() {
          launched.resolve()
          return late ? admission.promise : handle
        },
        quiesce(pid) {
          if (pid !== child) return
          if (failure === "throw") throw error
          return Promise.reject(error)
        },
        onError: (error) => errors.push(error),
      })
      const { supervisor } = owned
      child = await owned.spawn(request)
      const starting = supervisor.start(child)
      try {
        await launched.promise
        if (!late) await starting
        supervisor.kill(child, 9)
        admission.resolve(handle)
        await starting
        await turn()
        const record = supervisor.get(child)!
        expect(readOutcome(record.outcome)?.status).toBe(137)
        expect(record.revoked).toBe(true)
        expect(record.result).toBeNull()
        expect(record.image.handle).toBe(handle)
        expect(errors).toEqual([error])
        expect(stops).toBe(0)
        supervisor.dispose()
        expect(stops).toBe(0)
        expect(record.image.handle).toBe(handle)
      } finally {
        admission.resolve(handle)
        await starting
        owned.dispose()
      }
    })

test("a revoke after a reap keeps the abandoned section released", async () => {
  const identity = createFilesystemIdentity()
  new FilesystemSection(identity).enter()
  reapVfsIdentity(identity)
  revokeFilesystem(identity)
  await waitForFilesystemQuiescence(identity)
  expect(Atomics.load(new Int32Array(identity.sections), 0)).toBe(1)
  expect(Atomics.load(new Int32Array(identity.revocations.at(-1)!), 0)).toBe(2)
})

test("safe logical exit never waits for the custom handle's physical stop promise", async () => {
  const stopping = deferred<void>()
  const fence = deferred<void>()
  let child = 0,
    stops = 0
  const owned = trackedOwner({
    registry: registry(),
    launch: () => ({
      terminate() {
        stops++
        return stopping.promise
      },
    }),
    quiesce: (pid) => (pid === child ? fence.promise : undefined),
  })
  const { supervisor, root } = owned
  child = await owned.spawn(request)
  try {
    await supervisor.start(child)
    supervisor.kill(child, 9)
    expect(stops).toBe(0)
    fence.resolve()
    expect((await supervisor.waitForExit(root, child)).status).toBe(137)
    expect(stops).toBe(1)
  } finally {
    fence.resolve()
    stopping.resolve()
    owned.dispose()
  }
})

for (const selected of ["host-failure", "guest-exit", "signal"] as const)
  test(`${selected} racing context.fail preserves outcome ownership and the filesystem fence`, async () => {
    const fence = deferred<void>()
    let child = 0,
      stops = 0,
      fences = 0,
      acknowledged = false
    let context!: ProcessContext
    const owned = trackedOwner({
      registry: registry(),
      launch(value) {
        context = value
        context.started()
        return {
          terminate: () => {
            stops++
          },
        }
      },
      canConfirmExit: () => acknowledged,
      quiesce(pid) {
        if (pid !== child) return
        fences++
        return fence.promise
      },
    })
    const { supervisor, root } = owned
    child = await owned.spawn(request)
    try {
      await supervisor.start(child)
      const record = supervisor.get(child)!
      if (selected === "guest-exit") claimOutcome(record.outcome, { kind: "exited", code: 42 })
      if (selected === "signal") claimOutcome(record.outcome, { kind: "signaled", code: 9 })
      context.fail(new TypeError("host callback rejected request"))
      expect(record.result).toBeNull()
      expect(stops).toBe(0)
      expect(fences).toBe(selected === "guest-exit" ? 0 : 1)
      expect(record.revoked).toBe(selected !== "guest-exit")
      // A real guest exit still owns its queued output, even if host failure follows it.
      if (selected === "guest-exit") {
        acknowledged = true
        context.exit(42)
      }
      fence.resolve()
      const result = await supervisor.waitForExit(root, child)
      expect(result.status).toBe({ "host-failure": 126, signal: 137, "guest-exit": 42 }[selected])
      expect(fences).toBe(1)
      expect(stops).toBe(1)
    } finally {
      fence.resolve()
      owned.dispose()
    }
  })

// Page shutdown stops a process physically while its quiescence fence is still pending, so its
// record completes and leaves its job's consumer set first. A later fence rejection must still
// fail the job's retirement, as it did when completed records were kept until the job ended.
test("page shutdown: a fence rejecting after the physical stop completed still fails the job", async () => {
  const registry = new ExecutableRegistry()
  registry.register("custom", { module, adapter: "custom" })
  const fence = Promise.withResolvers<void>()
  const never = new Promise<void>(() => {})
  const errors: unknown[] = []
  let first = 0
  let second = 0
  const owned = trackedOwner({
    registry,
    launch: (context) => ({ terminate: () => (context.pid === second ? never : undefined) }),
    quiesce: (pid) => (pid === first ? fence.promise : undefined),
    onError: (error) => errors.push(error),
  })
  const { supervisor } = owned
  try {
    first = await owned.spawn(request)
    const job = supervisor.get(first)!.job
    second = await owned.spawn({ ...request, job })
    await supervisor.start(first)
    await supervisor.start(second)
    const record = supervisor.get(first)!
    supervisor.dispose()
    void supervisor.retireFencedProcesses()
    await turn()
    await turn()
    expect(record.retirement).toEqual({ kind: "complete" })
    expect(supervisor.jobRetired(job)).toBe(false)
    const failure = new Error("late fence")
    fence.reject(failure)
    await turn()
    expect(record.retirement).toMatchObject({ kind: "failed" })
    let retired: unknown
    try {
      supervisor.jobRetired(job)
    } catch (error) {
      retired = error
    }
    expect(retired).toBeInstanceOf(Error)
    expect((retired as Error).message).toBe("process physical retirement failed")
    // The report names what failed, not only that something did.
    expect((retired as Error).cause).toBe(failure)
    expect(errors).toContain(failure)
  } finally {
    owned.dispose()
  }
})

/** Retires a started child whose owned-job cleanups begin `earlier`, then throw `thrown`. */
async function retireThroughThrowingCleanup(options: {
  earlier: Promise<void>
  thrown: Error
  imageFailure?: Error
}) {
  const errors: unknown[] = []
  // A command tree admits only guest programs, so the fixture's adapter child starts outside one;
  // the tree's rule is switched on for its retirement, which is the path this checks.
  let commandTree = false
  const owned = trackedOwner({
    registry: registry(),
    launch: () => ({ terminate() {} }),
    onError: (error) => errors.push(error),
    commandPrograms: () => (commandTree ? CommandPrograms.GUEST : undefined),
  })
  const { supervisor } = owned
  const child = await owned.spawn(request)
  await supervisor.start(child)
  const record = supervisor.get(child)!
  if (options.imageFailure) {
    const imageFailure = options.imageFailure
    record.image.descriptors.open({ kind: "directory", handle: 1 }, 1n, 1n, () => {
      throw imageFailure
    })
  }
  supervisor.registerOwnedJobCleanup((pid) => (pid === child ? options.earlier : undefined))
  supervisor.registerOwnedJobCleanup((pid) => {
    if (pid === child) throw options.thrown
  })
  commandTree = options.imageFailure !== undefined
  supervisor.kill(child, 9)
  await turn()
  return { errors, record }
}

// An owned-job cleanup that throws fails the retirement with its throw, and a cleanup begun
// before it stays joined: its later rejection is observed, never unhandled.
test("an owned cleanup that throws synchronously fails retirement and joins the cleanup begun before it", async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  try {
    const earlier = deferred<void>()
    const thrown = new Error("owned cleanup threw")
    const { errors, record } = await retireThroughThrowingCleanup({
      earlier: earlier.promise,
      thrown,
    })
    expect(record.retirement).toEqual({ kind: "failed", error: thrown })
    expect(record.result).toBeNull()
    earlier.reject(new Error("begun cleanup failed"))
    await turn()
    expect(unhandled).toEqual([])
    expect(errors.filter((error) => error === thrown)).toHaveLength(1)
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
})

// When releasing the image has already failed the retirement, a different later failure of its
// fence is still reported, once, and the recorded failure is not reported again.
test("a fence failure after an image release failure is reported once beside it", async () => {
  const imageFailure = new Error("descriptor release failed")
  const thrown = new Error("owned cleanup threw")
  const { errors, record } = await retireThroughThrowingCleanup({
    earlier: Promise.resolve(),
    thrown,
    imageFailure,
  })
  expect(record.retirement).toMatchObject({ kind: "failed" })
  expect(record.result).toBeNull()
  const flattened = errors.flatMap((error) =>
    error instanceof AggregateError ? error.errors : [error],
  )
  expect(flattened.filter((error) => error === imageFailure)).toHaveLength(1)
  expect(flattened.filter((error) => error === thrown)).toHaveLength(1)
})

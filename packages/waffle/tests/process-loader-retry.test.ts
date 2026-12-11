import { afterEach, expect, test } from "bun:test"
import { ExecutableRegistry, type Executable } from "../proc/registry.js"
import { Signal, type ProcessContext, type SpawnRequest } from "../proc/types.js"
import { ownedSupervisor } from "./support/owned-supervisor.js"

const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
const request: SpawnRequest = {
  executable: "fixture",
  argv: [],
  env: {},
  cwd: "/",
  job: 0,
  fds: [],
}
const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function fixture(loader: Executable["module"]) {
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module: loader, adapter: "fixture" })
  const launched: ProcessContext[] = []
  const owned = ownedSupervisor({
    registry,
    launch(context) {
      launched.push(context)
      context.started()
      context.exit(0)
      return { terminate() {} }
    },
  })
  cleanups.push(() => owned.dispose())
  const { supervisor, root } = owned
  /** Spawn through the owner; the page admits the child and starts it. */
  const spawn = () => owned.spawn(request)
  /** The child's settled result, collected: exits publish on the broker pump after start. */
  const settled = async (pid: number) => {
    await supervisor.start(pid)
    await supervisor.waitForExit(root, pid)
    return supervisor.wait(root, pid)
  }
  return { registry, supervisor, launched, root, spawn, settled }
}

test.each(["synchronous", "asynchronous"])(
  "an explicit spawn retries after %s loader failure and caches success",
  async (failure) => {
    const unavailable = new Error("temporary module source unavailable")
    let available = false,
      loads = 0
    const { launched, spawn, settled } = fixture(() => {
      loads++
      if (available) return module
      if (failure === "asynchronous") return Promise.reject(unavailable)
      throw unavailable
    })
    const first = await spawn()
    expect(await settled(first)).toEqual({
      kind: "start-failed",
      error: "EIO",
      code: 5,
      status: null,
    })
    expect(loads).toBe(1)
    expect(launched).toHaveLength(0)

    available = true
    const retry = await spawn()
    expect(await settled(retry)).toEqual({ kind: "exited", code: 0, status: 0 })
    const cached = await spawn()
    expect(await settled(cached)).toEqual({ kind: "exited", code: 0, status: 0 })
    expect(loads).toBe(2)
    expect(launched.map((context) => context.module)).toEqual([module, module])
  },
)

test("concurrent names share each failed and retried attempt without changing rejection identity", async () => {
  const firstAttempt = Promise.withResolvers<WebAssembly.Module>()
  const retryAttempt = Promise.withResolvers<WebAssembly.Module>()
  const unavailable = { reason: "temporary module source unavailable" }
  let loads = 0
  const load = () => {
    loads++
    return loads === 1 ? firstAttempt.promise : retryAttempt.promise
  }
  const { registry } = fixture(load)
  registry.register("alias", { adapter: "alias", module: load, interruptible: true })
  const first = registry.resolve("fixture"),
    shared = registry.resolve("alias")
  firstAttempt.reject(unavailable)
  expect(await Promise.allSettled([first, shared])).toEqual([
    { status: "rejected", reason: unavailable },
    { status: "rejected", reason: unavailable },
  ])
  await expect(first).rejects.toBe(unavailable)
  await expect(shared).rejects.toBe(unavailable)
  expect(loads).toBe(1)

  const retry = registry.resolve("fixture"),
    retryShared = registry.resolve("alias")
  retryAttempt.resolve(module)
  expect(await retry).toEqual({ kind: "module", module, adapter: "fixture", interruptible: false })
  expect(await retryShared).toEqual({
    kind: "module",
    module,
    adapter: "alias",
    interruptible: true,
  })
  expect((await registry.resolve("fixture")).module).toBe(module)
  expect(loads).toBe(2)
})

test("cancelling a retrying process preserves its peer's compilation and successful cache", async () => {
  const compilation = Promise.withResolvers<WebAssembly.Module>()
  const entered = Promise.withResolvers<void>()
  let loads = 0
  const { supervisor, launched, spawn, settled } = fixture(() => {
    loads++
    if (loads === 1) throw new Error("temporary module source unavailable")
    entered.resolve()
    return compilation.promise
  })
  const failed = await spawn()
  expect((await settled(failed))?.kind).toBe("start-failed")

  const cancelled = await spawn(),
    peer = await spawn()
  await entered.promise
  supervisor.kill(cancelled, Signal.SIGKILL)
  compilation.resolve(module)
  expect(await settled(cancelled)).toEqual({ kind: "signaled", code: 9, status: 137 })
  expect(await settled(peer)).toEqual({ kind: "exited", code: 0, status: 0 })
  const cached = await spawn()
  expect(await settled(cached)).toEqual({ kind: "exited", code: 0, status: 0 })
  expect(loads).toBe(2)
  expect(launched.map((context) => context.pid)).toEqual([peer, cached])
})

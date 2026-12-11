import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { collectGarbage } from "./collect-garbage.ts"
import { posix } from "node:path"
import { createRuntime, type Runtime, type RuntimeOptions } from "../index.js"
import { type RuntimeConsumer } from "../adapter/host.js"
import { ProcessSupervisor } from "../proc/supervisor.js"
import { supervisedHost } from "./support/process-host.ts"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import { ExecutableFormatError } from "../proc/start-errno.js"
import {
  moduleMemoryDeclarations,
  parseModuleMemory,
  UnsupportedThreadImportError,
} from "../memory/declarations.js"
import { guestModule as threadedModule } from "./threads-guest-module.js"
import { FilesystemSection } from "../core/filesystem-section.js"
import { VFS_LANE_BYTES } from "../vfs/runtime-bridge.js"
import type { ProcessContext, SpawnRequest } from "../proc/types.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"
import { pageRootClient } from "./fixtures/page-root-client.js"
import { inProcessOwner } from "./owner-page-helpers.ts"
import { kernelWorkerClass, type KernelWorkerFake } from "./fixtures/runtime-kernel-worker.js"
import { runtimeStopControlPath } from "./fixtures/runtime-stop-control.js"
import { onAbandonedTest, swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)
useGlobalWorkerRestore(afterEach)

const emptyModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
let runtimes: Runtime[]
let events: string[]
let kernels: KernelWorkerFake[]

beforeEach(() => {
  runtimes = []
  events = []
  kernels = []
  const KernelWorker = kernelWorkerClass({
    seed: ["/app", "/first", "/later", "/snapshot"],
    onStart: () => events.push("filesystem:start"),
    onStop: () => events.push("filesystem:stop"),
  })
  swapGlobalWorker(
    class extends KernelWorker {
      constructor() {
        super()
        kernels.push(this)
      }
    },
  )
})
afterEach(async () => {
  for (const runtime of runtimes) await runtime.dispose().catch(() => {})
})
function create(options: RuntimeOptions = {}): Runtime {
  const runtime = createRuntime({
    workers: { fs: "https://example.test/filesystem.js" },
    filesystem: { storage: "memory" },
    ...options,
  })
  runtimes.push(runtime)
  return runtime
}
function processHost(dispose?: () => Promise<void>): NonNullable<RuntimeOptions["processHost"]> {
  return (options) => {
    events.push("process:start")
    const supervisor = new ProcessSupervisor({
      registry: options.registry,
      table: options.table,
      launch: options.launch,
    })
    let suspended = false
    return {
      ready: async () => supervisor,
      suspend: () => {
        if (!suspended) {
          suspended = true
          supervisor.dispose()
          events.push("process:outcomes")
        }
      },
      quiesce: async () => {},
      dispose: async () => {
        await dispose?.()
        events.push("process:stop")
      },
    } as Awaited<ReturnType<NonNullable<RuntimeOptions["processHost"]>>>
  }
}
/** Outcomes, not durations: the cap only turns a hang into a failure. */
async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + CHILD_LIMIT_MS
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`hang cap: ${label}`)
    await Bun.sleep(1)
  }
}
/** Workers for a runtime whose test spawns: the fake filesystem and an in-process owner. */
function ownerWorkers(): NonNullable<RuntimeOptions["workers"]> {
  return { fs: "https://example.test/filesystem.js", processOwner: inProcessOwner().source }
}
/** The default broker, collecting its host diagnostics (an admitted child's start failure). */
function reportingHost(reports: unknown[]) {
  return supervisedHost(
    (options) => new BrowserProcessBroker({ ...options, onError: (error) => reports.push(error) }),
  )
}
/** A page runtime root whose children spawn through the process owner, as an embedder's do. */
async function ownerRoot(runtime: Runtime) {
  const service = await runtime.processes()
  const page = pageRootClient(runtime)
  await service.adoptRuntimeRoot(page.root, { memory: [] })
  const client = page.connect(service)
  const pid = page.root.pid
  return {
    pid,
    /** The child's pid once the page admits it; its launch has begun by then. */
    async spawn(request: Pick<SpawnRequest, "executable"> & Partial<SpawnRequest>) {
      const child = await publishHostSpawn(client, pid, {
        argv: [],
        env: {},
        cwd: "/",
        job: 0,
        fds: [],
        ...request,
      })
      await service.admitted(child)
      return child
    },
  }
}

test("page guard uses the global stable symbol and remains held until disposal completes", async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const runtime = create({ processHost: processHost(() => gate) })
  const platform = runtime.sharedMemory.snapshot().platform
  const { declareSharedMemoryPlatform, bytes } = await import("../memory/index.js")
  expect(() =>
    createRuntime({
      sharedMemory: declareSharedMemoryPlatform({
        kind: "bounded",
        budgetBytes: bytes(1),
        counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
      }),
    }),
  ).toThrow(/live|owner|runtime/i)
  expect(runtime.sharedMemory.snapshot().platform).toEqual(platform)
  expect(Reflect.get(globalThis, Symbol.for("waffle.runtime.owner"))).toBeDefined()
  expect(() => create()).toThrow(/live|owner|runtime/i)
  await runtime.processes()
  const pending = runtime.dispose()
  try {
    expect(runtime.disposed).toBe(true)
    expect(runtime.dispose()).toBe(pending)
    expect(() => create()).toThrow(/live|owner|runtime/i)
    expect(events).not.toContain("filesystem:stop")
  } finally {
    release()
  }
  await pending
  expect(events.slice(-3)).toEqual(["process:outcomes", "process:stop", "filesystem:stop"])
  const next = create()
  expect(next.disposed).toBe(false)
})

test("runtime ownership is held while host option getters run", () => {
  const runtime = createRuntime({
    workers: { fs: "fixture" },
    filesystem: { storage: "memory" },
    get hostIdentity() {
      expect(() => create()).toThrow(/live page runtime/)
      return undefined
    },
  })
  runtimes.push(runtime)
  expect(events.filter((event) => event === "filesystem:start")).toHaveLength(1)
})

test("constructor failure releases the owner guard", () => {
  const restoreWorker = swapGlobalWorker(
    class {
      constructor() {
        throw new Error("worker unavailable")
      }
    },
  )
  try {
    expect(() => create()).toThrow("worker unavailable")
  } finally {
    restoreWorker()
  }
  // The guard itself, not an available browser Worker, is what must be reset.
  expect(Object.prototype.hasOwnProperty.call(globalThis, Symbol.for("waffle.runtime.owner"))).toBe(
    false,
  )
})

/** Runs `script` as an isolated Bun page, asserts a clean exit, and parses its stdout JSON report. */
async function evalPageReport(script: string): Promise<unknown> {
  const page = Bun.spawn([process.execPath, "--eval", script], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: CHILD_LIMIT_MS,
    killSignal: "SIGKILL",
  })
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      page.exited,
      new Response(page.stdout).text(),
      new Response(page.stderr).text(),
    ])
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
    return JSON.parse(stdout)
  } finally {
    page.kill()
    await page.exited
  }
}

function trackClosedPorts() {
  // The filesystem intentionally captures its native MessageChannel constructor. Observe the
  // native ports instead of replacing the guest-facing global constructor it must not use.
  const original = MessagePort.prototype.close
  const closed = new Set<MessagePort>()
  MessagePort.prototype.close = function () {
    closed.add(this)
    original.call(this)
  }
  return {
    closed,
    restore: () => {
      MessagePort.prototype.close = original
    },
  }
}

test("filesystem connection setup failure never leaves an unowned worker", () => {
  const original = globalThis.SharedArrayBuffer
  try {
    globalThis.SharedArrayBuffer = new Proxy(original, {
      construct(target, args) {
        if (args[0] === VFS_LANE_BYTES) throw new Error("connection allocation failed")
        return Reflect.construct(target, args)
      },
    })
    expect(() => create()).toThrow("connection allocation failed")
    expect(events).toEqual([])
  } finally {
    globalThis.SharedArrayBuffer = original
  }
  expect(create().disposed).toBe(false)
})

test("kernel Worker constructor failure stops the OPFS I/O Worker and closes its untransferred ports", () => {
  const tracked = trackClosedPorts()
  const disarmPorts = onAbandonedTest(() => tracked.restore())
  const transferred: MessagePort[] = []
  let constructed = 0
  const restoreWorker = swapGlobalWorker(
    class extends EventTarget {
      constructor() {
        super()
        // The OPFS I/O Worker starts first; the kernel Worker that would own its port fails.
        if (++constructed > 1) throw new Error("worker unavailable")
      }
      postMessage(message: { port?: MessagePort }) {
        if (message.port) transferred.push(message.port)
      }
      terminate() {
        events.push("opfs-io:stop")
      }
    },
  )
  try {
    expect(() => create({ filesystem: { storage: "opfs" } })).toThrow("worker unavailable")
    expect(constructed).toBe(2)
    expect(events).toEqual(["opfs-io:stop"])
    expect(transferred).toHaveLength(1)
    // The I/O channel's page end and both ends of the failure channel close; the I/O Worker
    // received the other I/O end.
    expect(tracked.closed.size).toBe(3)
    expect(tracked.closed.has(transferred[0]!)).toBe(false)
  } finally {
    tracked.restore()
    restoreWorker()
    disarmPorts()
  }
  expect(create().disposed).toBe(false)
})

test("kernel postMessage startup failure fails the filesystem and terminates its worker", async () => {
  let runtime: Runtime
  const restoreWorker = swapGlobalWorker(
    class {
      postMessage() {
        throw new Error("transfer failed")
      }
      terminate() {
        events.push("filesystem:stop")
      }
    },
  )
  try {
    runtime = create()
  } finally {
    restoreWorker()
  }
  await expect(runtime.filesystem.ready()).rejects.toThrow("transfer failed")
  expect(runtime.filesystem.state).toMatchObject({ status: "failed" })
  expect(events).toEqual(["filesystem:stop"])
  // ready() already reported the startup failure; disposal releases every owner and resolves.
  await runtime.dispose()
  expect(runtime.disposed).toBe(true)
  expect(create().disposed).toBe(false)
})

test("shared runtime reports its browser capability requirement and releases failed ownership", () => {
  const previous = globalThis.SharedArrayBuffer
  try {
    globalThis.SharedArrayBuffer = undefined as unknown as typeof SharedArrayBuffer
    expect(() => create()).toThrow(/SharedArrayBuffer.*isolation/i)
  } finally {
    globalThis.SharedArrayBuffer = previous
  }
  expect(create().disposed).toBe(false)
})

test("process activation is lazy, shared, and adopts the runtime identity allocator", async () => {
  let calls = 0
  const factory = processHost()
  const runtime = create({
    processHost: (options) => {
      calls++
      expect(options.table.identities).toBe(runtime.identities)
      return factory(options)
    },
  })
  runtime.registerAdapter("test", () => ({ terminate() {} }))
  runtime.registerProgram("/before", { adapter: "test", module: emptyModule, cooperative: true })
  expect(calls).toBe(0)
  const first = runtime.processes()
  expect(runtime.processes()).toBe(first)
  const service = await first
  expect(calls).toBe(1)
  expect(await runtime.processes()).toBe(service)
  const supervisor = await service.ready()
  expect(supervisor.createRoot()).toBe(1)
  expect(supervisor.createRoot()).toBe(2)
  expect(runtime.identities.pid()).toBe(3)
  expect("dispose" in service).toBe(false)
  expect("dispose" in supervisor).toBe(false)
  expect("client" in runtime.filesystem).toBe(false)
  expect("dispose" in runtime.filesystem).toBe(false)
})

test("page filesystem writeFile supports atomic exclusive creation without duplicate errors", async () => {
  const runtime = create()
  await runtime.filesystem.writeFile("/exclusive", "winner", { exclusive: true })
  try {
    await runtime.filesystem.writeFile("/exclusive", "clobber", { exclusive: true })
    throw new Error("exclusive file create unexpectedly succeeded")
  } catch (error) {
    expect(error).toMatchObject({ errno: 20 })
  }
  // A failed exclusive write reports EEXIST once; subsequent reads, flush, and drain succeed.
  expect(new TextDecoder().decode(await runtime.filesystem.readFile("/exclusive"))).toBe("winner")
  await runtime.filesystem.drain()
  await runtime.filesystem.flush()

  await runtime.filesystem.mkdirp("/directory")
  try {
    await runtime.filesystem.writeFile("/directory", "not a directory", { exclusive: true })
    throw new Error("exclusive directory create unexpectedly succeeded")
  } catch (error) {
    expect(error).toMatchObject({ errno: 20 })
  }
  await runtime.filesystem.drain()

  const outcomes = await Promise.allSettled([
    runtime.filesystem.writeFile("/race", "first", { exclusive: true }),
    runtime.filesystem.writeFile("/race", "second", { exclusive: true }),
  ])
  expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1)
  expect(outcomes.filter((result) => result.status === "rejected")).toHaveLength(1)
  expect(outcomes.find((result) => result.status === "rejected")).toMatchObject({
    reason: { errno: 20 },
  })
  expect(new TextDecoder().decode(await runtime.filesystem.readFile("/race"))).toMatch(
    /^(first|second)$/,
  )

  await runtime.filesystem.writeFile("/exclusive", "updated")
  expect(new TextDecoder().decode(await runtime.filesystem.readFile("/exclusive"))).toBe("updated")
})

test("page filesystem stat reports metadata and live sizes without reading file bytes", async () => {
  const runtime = create()
  expect(await runtime.filesystem.stat("/missing")).toBeUndefined()
  await runtime.filesystem.mkdirp("/sub")
  await runtime.filesystem.writeFile("/sub/data.bin", new Uint8Array([1, 2, 3, 4, 5]))
  const fileStat = await runtime.filesystem.stat("/sub/data.bin")
  expect(fileStat).toBeDefined()
  expect(fileStat!.kind).toBe("file")
  expect(fileStat!.size).toBe(5)
  expect(fileStat!.ino).toBeGreaterThan(0)
  expect(fileStat!.nlink).toBe(1)
  expect(typeof fileStat!.mtime).toBe("number")
  expect(typeof fileStat!.ctime).toBe("number")
  expect(typeof fileStat!.atime).toBe("number")
  expect(typeof fileStat!.mode).toBe("number")

  const dirStat = await runtime.filesystem.stat("/sub")
  expect(dirStat).toBeDefined()
  expect(dirStat!.kind).toBe("dir")
  expect(dirStat!.size).toBe(0)

  // Symlink: follow=true (default) resolves target; follow=false reports the symlink itself.
  // The page API has no symlink creation; make the links in the kernel the page talks to.
  await kernels[0]!.request({ type: "symlink", target: "data.bin", path: "/sub/link.bin" })
  await kernels[0]!.request({ type: "symlink", target: "nope", path: "/sub/dangling" })
  const followed = await runtime.filesystem.stat("/sub/link.bin")
  expect(followed).toMatchObject({ kind: "file", size: 5, ino: fileStat!.ino })
  const unfollowed = await runtime.filesystem.stat("/sub/link.bin", { follow: false })
  expect(unfollowed).toMatchObject({ kind: "symlink", target: "data.bin" })
  expect(await runtime.filesystem.stat("/sub/dangling")).toBeUndefined()
  expect(await runtime.filesystem.stat("/sub/dangling", { follow: false })).toMatchObject({
    kind: "symlink",
    target: "nope",
  })
})

test("the public admission observer reaches the lazily activated process host unchanged", async () => {
  const onProcessAdmission: NonNullable<RuntimeOptions["onProcessAdmission"]> = () => {}
  const factory = processHost()
  let calls = 0
  const runtime = create({
    onProcessAdmission,
    processHost: (options) => {
      calls++
      expect(options.onProcessAdmission).toBe(onProcessAdmission)
      return factory(options)
    },
  })
  expect(calls).toBe(0)
  await runtime.processes()
  expect(calls).toBe(1)
})

test.each(["filesystem", "process", "supervisor"] as const)(
  "borrowed %s projection exposes no owner fields, descriptors, or prototype",
  async (name) => {
    const runtime = create()
    const service = await runtime.processes()
    const supervisor = await service.ready()
    const surfaces = {
      filesystem: {
        value: runtime.filesystem,
        hidden: [
          "worker",
          "client",
          "writes",
          "failure",
          "fatal",
          "fail",
          "assertLive",
          "request",
          "mutate",
          "dispose",
          "host",
          "rootIdentity",
          "kernelWorker",
          "attachSocketScope",
          "beginRuntimeDispose",
        ],
      },
      process: {
        value: service,
        hidden: [
          "options",
          "supervisor",
          "transport",
          "pipes",
          "controllers",
          "roots",
          "children",
          "activation",
          "suspend",
          "quiesce",
          "dispose",
        ],
      },
      supervisor: {
        value: supervisor,
        hidden: [
          "options",
          "listeners",
          "jobListeners",
          "finishing",
          "disposed",
          "launch",
          "finish",
          "terminate",
          "dispose",
          // Embedders spawn only through the process owner.
          "spawn",
          "reserveSpawn",
          "reserveAdmittedSpawn",
        ],
      },
    }
    const { value, hidden } = surfaces[name]
    for (const key of hidden) {
      expect(Reflect.get(value, key) === undefined).toBe(true)
      expect(Reflect.has(value, key)).toBe(false)
      expect(Reflect.ownKeys(value).includes(key)).toBe(false)
      expect(Object.getOwnPropertyDescriptor(value, key)).toBeUndefined()
    }
    expect(Object.getPrototypeOf(value)).toBeNull()
    expect(Reflect.has(value, "constructor")).toBe(false)
    expect(Object.isFrozen(value)).toBe(true)
  },
)

test("positive projections keep bound public methods, stable identity, and disposal admission checks", async () => {
  const runtime = create()
  const filesystem = runtime.filesystem
  const createIdentity = Object.getOwnPropertyDescriptor(filesystem, "createIdentity")!
    .value as typeof filesystem.createIdentity
  const identity = createIdentity.call(null)
  const sibling = filesystem.createIdentity()
  expect(identity.ownerStates).toBe(sibling.ownerStates)
  expect(identity.owner).not.toBe(sibling.owner)
  const service = await runtime.processes()
  const ready = Object.getOwnPropertyDescriptor(service, "ready")!.value as typeof service.ready
  const supervisor = await ready.call(null)
  expect(await service.ready()).toBe(supervisor)
  expect(service.ready).toBe(ready)
  const reserved = service.reserveRoot({})
  const retainRoot = Object.getOwnPropertyDescriptor(service, "retainRoot")!
    .value as typeof service.retainRoot
  const releaseRoot = retainRoot.call(null, reserved)
  expect(typeof releaseRoot).toBe("function")
  releaseRoot()
  releaseRoot()
  const createRoot = Object.getOwnPropertyDescriptor(supervisor, "createRoot")!
    .value as typeof supervisor.createRoot
  const pid = createRoot.call(null)
  expect(supervisor.get(pid)?.pid).toBe(pid)
  expect(supervisor.table.identities).toBe(runtime.identities)
  // Each write the facades refuse throws in strict mode.
  const writable = filesystem as unknown as { worker: unknown }
  expect(() => {
    writable.worker = {}
  }).toThrow(TypeError)
  // The sealed service refuses a new `options` property.
  const extensible = service as unknown as { options?: unknown }
  expect(() => {
    extensible.options = {}
  }).toThrow(TypeError)
  expect(Object.getOwnPropertyDescriptor(service, "options")).toBeUndefined()
  const deletable: { createRoot?: unknown } = supervisor
  expect(() => {
    delete deletable.createRoot
  }).toThrow(TypeError)
  await filesystem.drain()
  await runtime.dispose()
  expect(() => createIdentity()).toThrow(/disposed/i)
  expect(() => createRoot()).toThrow(/disposed/i)
  expect(() => retainRoot(reserved)).toThrow(/disposed/i)
  await expect(ready()).rejects.toThrow(/disposed/i)
  await expect(filesystem.drain()).rejects.toThrow(/disposed/i)
})

test("program registration stays lazy and accepts new programs after activation", async () => {
  let loads = 0
  const contexts: ProcessContext[] = []
  const host = supervisedHost()
  const runtime = create({ processHost: host.processHost, workers: ownerWorkers() })
  runtime.registerAdapter("test", (context) => {
    contexts.push(context)
    return { terminate() {} }
  })
  runtime.registerProgram("/first", {
    adapter: "test",
    source: () => {
      loads++
      return bytes
    },
  })
  expect(loads).toBe(0)
  await runtime.processes()
  runtime.registerProgram("/later", { adapter: "test", module: emptyModule, cooperative: true })
  const supervisor = await host.supervisor(runtime)
  const root = await ownerRoot(runtime)
  await supervisor.start(await root.spawn({ executable: "/later" }))
  expect(contexts[0]?.module).toBe(emptyModule)
  await supervisor.start(await root.spawn({ executable: "/first" }))
  expect(loads).toBe(1)
  expect(contexts[1]?.module).toBeInstanceOf(WebAssembly.Module)
})

test.each(["source", "cooperative"] as const)(
  "program admission preserves %s interruption metadata in adapter context",
  async (admission) => {
    const contexts: ProcessContext[] = []
    const host = supervisedHost()
    const runtime = create({ processHost: host.processHost, workers: ownerWorkers() })
    runtime.registerAdapter("test", (context) => {
      contexts.push(context)
      return { terminate() {} }
    })
    // The same executable name in successive runtimes must not carry another admission's policy.
    runtime.registerProgram(
      "/app",
      admission === "source"
        ? { adapter: "test", source: bytes }
        : { adapter: "test", module: emptyModule, cooperative: true },
    )
    const supervisor = await host.supervisor(runtime)
    const root = await ownerRoot(runtime)
    await supervisor.start(await root.spawn({ executable: "/app" }))
    expect(contexts).toHaveLength(1)
    expect(contexts[0]!.interruptible).toBe(admission === "source")
  },
)

test("duplicate program and adapter names and unknown adapters reject", () => {
  const runtime = create()
  runtime.registerAdapter("test", () => ({ terminate() {} }))
  expect(() => runtime.registerAdapter("test", () => ({ terminate() {} }))).toThrow(
    /duplicate|already/i,
  )
  runtime.registerProgram("/app", { adapter: "test", source: bytes })
  expect(() => runtime.registerProgram("/app", { adapter: "test", source: bytes })).toThrow(
    /duplicate|already/i,
  )
  expect(() => runtime.registerProgram("/missing", { adapter: "missing", source: bytes })).toThrow(
    /adapter/i,
  )
})

test("compiled modules require explicit cooperative trust and ambiguous admission rejects", () => {
  const runtime = create()
  runtime.registerAdapter("test", () => ({ terminate() {} }))
  const register = runtime.registerProgram as (name: string, program: unknown) => void
  expect(() => register("/unsafe", { adapter: "test", module: emptyModule })).toThrow(
    /cooperative/i,
  )
  expect(() =>
    register("/false", { adapter: "test", module: emptyModule, cooperative: false }),
  ).toThrow(/cooperative/i)
  for (const cooperative of [1, "true"]) {
    expect(() =>
      register("/truthy", { adapter: "test", module: emptyModule, cooperative }),
    ).toThrow("Compiled modules require cooperative: true")
  }
  expect(() =>
    register("/both", { adapter: "test", module: emptyModule, source: bytes, cooperative: true }),
  ).toThrow(/source|module|ambiguous/i)
})

async function resolveSource(source: Uint8Array | (() => Uint8Array | Promise<Uint8Array>)) {
  let registry: Parameters<NonNullable<RuntimeOptions["processHost"]>>[0]["registry"] | undefined
  const factory = processHost()
  const runtime = create({
    processHost: (options) => {
      registry = options.registry
      return factory(options)
    },
  })
  runtime.registerAdapter("test", () => ({ terminate() {} }))
  runtime.registerProgram("/snapshot", { adapter: "test", source })
  await runtime.processes()
  if (!registry) throw new Error("Process host did not receive the executable registry")
  return { registry }
}

test("source timing measures the original await without observing then twice", async () => {
  let thenReads = 0
  // Still a real Uint8Array; the await's `then` lookup reaches the inherited getter.
  class ThenCountingBytes extends Uint8Array {
    // oxlint-disable-next-line unicorn/no-thenable -- Count the original source await's lookup.
    get then(): undefined {
      thenReads++
      return undefined
    }
  }
  const source = new ThenCountingBytes(bytes)
  const { registry } = await resolveSource(() => source)
  performance.clearMeasures("waffle:program:source")
  const before = performance.now()
  expect((await registry.resolve("/snapshot")).module).toBeInstanceOf(WebAssembly.Module)
  const after = performance.now()
  const measures = performance.getEntriesByName("waffle:program:source")
  expect(measures).toHaveLength(1)
  expect(measures[0]!.startTime).toBeGreaterThanOrEqual(before)
  expect(measures[0]!.startTime + measures[0]!.duration).toBeLessThanOrEqual(after)
  expect(thenReads).toBe(1)
})

test("source timing leaves original rejection identity and accessors untouched", async () => {
  let accessorReads = 0
  const failure: object = Object.create(null)
  Object.defineProperties(
    failure,
    Object.fromEntries(
      ["then", "message", "stack"].map((name) => [
        name,
        {
          get() {
            accessorReads++
            throw new Error("Source error accessors must not be read")
          },
        },
      ]),
    ),
  )
  const { registry } = await resolveSource(async () => {
    throw failure
  })
  performance.clearMeasures("waffle:program:source")
  let rejection: unknown
  try {
    await registry.resolve("/snapshot")
  } catch (error) {
    rejection = error
  }
  expect(rejection).toBe(failure)
  expect(accessorReads).toBe(0)
  expect(performance.getEntriesByName("waffle:program:source")).toHaveLength(0)
})

test("failed source clocks cannot replace a successful module", async () => {
  const { registry } = await resolveSource(() => bytes)
  const now = performance.now.bind(performance)
  let reads = 0
  const clock = spyOn(performance, "now").mockImplementation(() => {
    if (++reads <= 2) throw new Error("Unavailable diagnostic clock")
    return now()
  })
  try {
    expect((await registry.resolve("/snapshot")).module).toBeInstanceOf(WebAssembly.Module)
  } finally {
    clock.mockRestore()
  }
})

test("source admission snapshots borrowed bytes before the lazy loader starts", async () => {
  let registry: Parameters<NonNullable<RuntimeOptions["processHost"]>>[0]["registry"] | undefined
  const factory = processHost()
  const runtime = create({
    processHost: (options) => {
      registry = options.registry
      return factory(options)
    },
  })
  runtime.registerAdapter("test", () => ({ terminate() {} }))
  const source = bytes.slice()
  runtime.registerProgram("/snapshot", { adapter: "test", source })
  source.fill(255)
  await runtime.processes()
  expect((await registry!.resolve("/snapshot")).module).toBeInstanceOf(WebAssembly.Module)
})

test("runtime-owned source admission declares the guest's memory maxima", async () => {
  const source = new Uint8Array(Array.from(bytes).concat([5, 5, 1, 1, 1, 128, 2]))
  const { registry } = await resolveSource(source)
  const { module } = await registry.resolve("/snapshot")
  if (!module) throw new Error("Program source did not resolve to a module")
  expect(moduleMemoryDeclarations(module)).toEqual(parseModuleMemory(source))
  expect(parseModuleMemory(source)).toHaveLength(1)
})

test("runtime-owned source admission avoids a second byte snapshot", async () => {
  const publicLoader = await import("../interrupt/loader.js")
  expect("compileInterruptibleOwned" in publicLoader).toBe(false)
  const source = bytes.slice()
  const loaderSource = new Uint8Array(Array.from(bytes).concat([0, 2, 1, 102]))
  const Bytes = Uint8Array
  let copies = 0
  let directOwned: Uint8Array | undefined
  let directSourceCopies = 0
  let loaderSourceCopies = 0
  let releaseLoader!: () => void
  let enterLoader!: () => void
  const loaderEntered = new Promise<void>((resolve) => {
    enterLoader = resolve
  })
  const loaderReady = new Promise<Uint8Array>((resolve) => {
    releaseLoader = () => {
      resolve(loaderSource)
      queueMicrotask(() => loaderSource.fill(255))
    }
  })
  const previous = globalThis.Uint8Array
  globalThis.Uint8Array = new Proxy(Bytes, {
    construct(target, args) {
      const result = Reflect.construct(target, args, target)
      if (args[0] instanceof Bytes) copies++
      if (args[0] === source) {
        directSourceCopies++
        directOwned = result
      }
      if (args[0] === directOwned) directSourceCopies++
      if (args[0] === loaderSource) loaderSourceCopies++
      return result
    },
  })
  try {
    let registry: Parameters<NonNullable<RuntimeOptions["processHost"]>>[0]["registry"] | undefined
    const factory = processHost()
    const runtime = create({
      processHost: (options) => {
        registry = options.registry
        return factory(options)
      },
    })
    runtime.registerAdapter("test", () => ({ terminate() {} }))
    const removeSnapshot = runtime.registerProgram("/snapshot", { adapter: "test", source })
    const registrationCopies = copies
    await runtime.processes()
    await registry!.resolve("/snapshot")
    const directCopies = directSourceCopies
    removeSnapshot()
    runtime.registerProgram("/snapshot", {
      adapter: "test",
      source: () => {
        enterLoader()
        return loaderReady
      },
    })
    const first = registry!.resolve("/snapshot")
    const second = registry!.resolve("/snapshot")
    await loaderEntered
    releaseLoader()
    const [firstResolved, secondResolved] = await Promise.all([first, second])
    expect(firstResolved.module).toBe(secondResolved.module)
    expect(registrationCopies).toBe(1)
    expect(directCopies).toBe(1)
    expect(loaderSourceCopies).toBe(1)
  } finally {
    globalThis.Uint8Array = previous
  }
})

test("compiled program loaders release their owned source while registration stays live", async () => {
  if (!process.env.WAFFLE_OWNED_SOURCE_GC_CHILD) {
    // Concurrent JIT plans can root a parser Reader and its source after compilation returns.
    // Keep this ownership assertion independent of that engine worklist, as in root release.
    const child = Bun.spawn(
      [process.execPath, "test", import.meta.path, "-t", "^compiled program loaders release"],
      {
        env: {
          ...process.env,
          WAFFLE_OWNED_SOURCE_GC_CHILD: "1",
          BUN_JSC_useConcurrentJIT: "0",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: CHILD_LIMIT_MS,
        killSignal: "SIGKILL",
      },
    )
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect({ code, signal: child.signalCode, stdout, stderr }).toMatchObject({
        code: 0,
        signal: null,
      })
    } finally {
      child.kill("SIGKILL")
      await child.exited
    }
    return
  }
  const source = new Uint8Array(1024 * 1024 + 13)
  source.set(bytes)
  source.set([0, 0x81, 0x80, 0x40, 0], bytes.length)
  const Bytes = globalThis.Uint8Array
  let owned: WeakRef<ArrayBuffer> | undefined
  globalThis.Uint8Array = new Proxy(Bytes, {
    construct(target, args) {
      const result = Reflect.construct(target, args, target)
      if (args[0] === source) owned = new WeakRef(result.buffer)
      return result
    },
  })
  let registry: Parameters<NonNullable<RuntimeOptions["processHost"]>>[0]["registry"] | undefined
  const factory = processHost()
  const runtime = create({
    processHost: (options) => {
      registry = options.registry
      return factory(options)
    },
  })
  runtime.registerAdapter("test", () => ({ terminate() {} }))
  try {
    runtime.registerProgram("/snapshot", { adapter: "test", source })
  } finally {
    globalThis.Uint8Array = Bytes
  }
  expect(owned!.deref()?.byteLength).toBe(source.byteLength)
  await runtime.processes()
  const first = await registry!.resolve("/snapshot")
  first.lease?.release()
  expect(await collectGarbage(() => owned!.deref() === undefined)).toBe(true)
  const second = await registry!.resolve("/snapshot")
  second.lease?.release()
  expect(second.module).toBe(first.module)
  const prepared = await registry!.prepare("/snapshot")
  expect(prepared.kind).toBe("module")
  expect(prepared.module).toBe(first.module)
}, 30_000)

// The thread route serves Preview 1 and wasi.thread-spawn only; the libc profile is not on it yet.
for (const [module, name, params] of [
  ["runtime_fs", "umask", [0x7f, 0x7f]],
  ["runtime_fs", "fd_filestat_ext", [0x7f, 0x7f, 0x7f]],
  ["runtime_proc", "cwd", [0x7f, 0x7f]],
] as const) {
  test(`ordinary admission refuses a threaded program importing ${module}.${name}`, async () => {
    let registry: Parameters<NonNullable<RuntimeOptions["processHost"]>>[0]["registry"] | undefined
    const factory = processHost()
    const runtime = create({
      processHost: (options) => {
        registry = options.registry
        return factory(options)
      },
    })
    runtime.registerAdapter("test", () => ({ terminate() {} }))
    const source = threadedModule({
      imports: [
        { module: "wasi", name: "thread-spawn", params: [0x7f] },
        { module, name, params: Array.from(params) },
      ],
    })
    runtime.registerProgram("/threaded", { adapter: "test", source })
    await runtime.filesystem.writeFile("/threaded", "", { mode: 0o755 })
    await runtime.processes()
    const error = await registry!.resolve("/threaded").then(
      () => undefined,
      (reason: unknown) => reason,
    )
    // Spawning reports ENOEXEC, naming the import, with the admission error as its cause.
    expect(error).toBeInstanceOf(ExecutableFormatError)
    expect(error).toMatchObject({ code: "ENOEXEC" })
    expect((error as Error).message).toContain(`${module}.${name}`)
    const cause = (error as Error).cause
    expect(cause).toBeInstanceOf(UnsupportedThreadImportError)
    expect(cause).toMatchObject({ module, field: name })
  })
}

test("disposal blocks previously borrowed capabilities and never activates unused processes", async () => {
  const runtime = create({
    processHost: () => {
      throw new Error("must stay lazy")
    },
  })
  const filesystem = runtime.filesystem
  await runtime.dispose()
  expect(events).toEqual(["filesystem:start", "filesystem:stop"])
  expect(() => runtime.registerAdapter("late", () => ({ terminate() {} }))).toThrow(/disposed/i)
  expect(() => runtime.registerProgram("/late", { adapter: "test", source: bytes })).toThrow(
    /disposed/i,
  )
  await expect(runtime.processes()).rejects.toThrow(/disposed/i)
  expect(() => filesystem.fork()).toThrow(/disposed/i)
  await expect(filesystem.writeFile("/late", "no")).rejects.toThrow(/disposed/i)
})

test("borrowed filesystem forwards its allowlisted state callback to the projection", async () => {
  const runtime = create()
  const states: string[] = []
  let receiver: unknown
  const callback = function (this: unknown, state: { status: string }) {
    states.push(state.status)
    /* oxlint-disable typescript/no-this-alias -- Record the actual state callback receiver. */
    receiver = this
    /* oxlint-enable typescript/no-this-alias */
  }
  runtime.filesystem.onStateChange = callback
  expect(runtime.filesystem.onStateChange).toBe(callback)
  await runtime.filesystem.ready()
  expect(states).toEqual(["ready"])
  // A method-style callback must receive the borrowed projection, never the private owner.
  expect(receiver === runtime.filesystem).toBe(true)
  expect(runtime.filesystem.state).toEqual({ status: "ready" })
  const forged: { state: unknown; ownershipLost: boolean } = runtime.filesystem
  expect(() => {
    forged.state = { status: "failed" }
  }).toThrow(TypeError)
  expect(() => {
    forged.ownershipLost = true
  }).toThrow(TypeError)
  await runtime.dispose()
  expect(states).toEqual(["ready", "disposed"])
  expect(receiver === runtime.filesystem).toBe(true)
  expect(() => {
    runtime.filesystem.onStateChange = undefined
  }).toThrow(/disposed/i)
  expect(create().disposed).toBe(false)
})

test("an activation racing disposal is awaited and cleaned before filesystem ownership closes", async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const factory = processHost()
  const runtime = create({
    processHost: async (options) => {
      await gate
      return factory(options)
    },
  })
  const activating = runtime.processes()
  const rejected = activating.catch((error) => error)
  const disposal = runtime.dispose()
  release()
  expect(await rejected).toBeInstanceOf(Error)
  expect((await rejected).message).toMatch(/disposed/i)
  await disposal
  expect(events.slice(-3)).toEqual(["process:outcomes", "process:stop", "filesystem:stop"])
})

test("disposal owns late adapter launch completion and asynchronous handle termination", async () => {
  let releaseLaunch!: () => void
  let releaseStop!: () => void
  let entered!: () => void
  let enteredStop!: () => void
  const stopStarted = new Promise<void>((resolve) => {
    enteredStop = resolve
  })
  const launching = new Promise<void>((resolve) => {
    entered = resolve
  })
  const launchGate = new Promise<void>((resolve) => {
    releaseLaunch = resolve
  })
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve
  })
  let stops = 0
  const host = supervisedHost()
  const runtime = create({ processHost: host.processHost, workers: ownerWorkers() })
  runtime.registerAdapter("delayed", async () => {
    entered()
    await launchGate
    return {
      terminate: async () => {
        stops++
        enteredStop()
        await stopGate
      },
    }
  })
  runtime.registerProgram("/app", { adapter: "delayed", module: emptyModule, cooperative: true })
  const supervisor = await host.supervisor(runtime)
  const starting = supervisor.start(await (await ownerRoot(runtime)).spawn({ executable: "/app" }))
  await launching
  const disposal = runtime.dispose()
  let finished = false
  void disposal.then(() => {
    finished = true
  })
  try {
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(finished).toBe(false)
    expect(() => create()).toThrow(/live|owner|runtime/i)
    releaseLaunch()
    await starting
    await stopStarted
    expect(stops).toBe(1)
    expect(finished).toBe(false)
  } finally {
    releaseLaunch()
    releaseStop()
  }
  await disposal
  expect(stops).toBe(1)
  expect(events.at(-1)).toBe("filesystem:stop")
})

test.each(["running", "late"] as const)(
  "disposal fences browser-broker filesystem sections before stopping a %s custom adapter",
  async (timing) => {
    const host = supervisedHost()
    const runtime = create({ processHost: host.processHost, workers: ownerWorkers() })
    const identity = runtime.filesystem.createIdentity()
    let entered!: () => void
    let releaseLaunch!: () => void
    const admitted = new Promise<void>((resolve) => {
      entered = resolve
    })
    const launchGate = new Promise<void>((resolve) => {
      releaseLaunch = resolve
    })
    let stops = 0
    let active = false
    let stoppedDuringSection = false
    runtime.registerAdapter("test", async (context, service) => {
      service.registerController(context.pid, { filesystem: identity })
      entered()
      if (timing === "late") await launchGate
      return {
        terminate() {
          stops++
          stoppedDuringSection ||= active
        },
      }
    })
    runtime.registerProgram("/app", { adapter: "test", module: emptyModule, cooperative: true })
    const supervisor = await host.supervisor(runtime)
    const child = await (await ownerRoot(runtime)).spawn({ executable: "/app" })
    const starting = supervisor.start(child)
    await admitted
    if (timing === "running") await starting
    // Simulate another worker still inside an admitted storage critical section.
    const section = new FilesystemSection(identity)
    section.enter()
    active = true
    const disposal = runtime.dispose()
    try {
      releaseLaunch()
      await starting
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(stops).toBe(0)
      expect(events).not.toContain("filesystem:stop")
      expect(() => create()).toThrow(/live|owner|runtime/i)
    } finally {
      releaseLaunch()
      active = false
      section.exit()
    }
    await disposal
    expect(stops).toBe(1)
    expect(stoppedDuringSection).toBe(false)
    expect(events.at(-1)).toBe("filesystem:stop")
  },
)

test("a custom adapter can stop normally before page disposal without a disposal fence", async () => {
  let stops = 0
  const host = supervisedHost()
  const runtime = create({ processHost: host.processHost, workers: ownerWorkers() })
  runtime.registerAdapter("test", () => ({
    terminate() {
      stops++
    },
  }))
  runtime.registerProgram("/app", { adapter: "test", module: emptyModule, cooperative: true })
  const supervisor = await host.supervisor(runtime)
  const child = await (await ownerRoot(runtime)).spawn({ executable: "/app" })
  await supervisor.start(child)
  supervisor.exit(child, 0)
  await until(() => stops === 1, "the adapter stops")
  await runtime.dispose()
  expect(stops).toBe(1)
})

test("synchronous suspension callbacks observe the same already-published disposal promise", async () => {
  let nested: Promise<void> | undefined
  const runtime = create()
  const service = await runtime.processes()
  service.reserveRoot(
    {},
    {
      revoke() {
        nested = runtime.dispose()
      },
    },
  )
  const disposal = runtime.dispose()
  expect(nested).toBe(disposal)
  await disposal
  expect(events.filter((event) => event === "filesystem:stop")).toHaveLength(1)
})

test("a rejected disposal fence retains consumers, relays, filesystem ownership, and the page guard", async () => {
  // Fence failure intentionally retains ownership until the page is destroyed. Use an isolated
  // process as that page, then destroy it in finally rather than deleting a live owner's guard.
  const script = `
    import { createRing } from ${JSON.stringify(new URL("../browser/net/ring.ts", import.meta.url).href)};
    import { createRuntime } from ${JSON.stringify(new URL("../index.ts", import.meta.url).href)};
    import { BrowserProcessBroker } from ${JSON.stringify(new URL("../browser/process-broker.ts", import.meta.url).href)};
    import { publishHostSpawn } from ${JSON.stringify(new URL("../proc/owner/host-spawn.ts", import.meta.url).href)};
    import { kernelWorkerClass } from ${JSON.stringify(new URL("./fixtures/runtime-kernel-worker.ts", import.meta.url).href)};
    import { pageRootClient } from ${JSON.stringify(new URL("./fixtures/page-root-client.ts", import.meta.url).href)};
    import { inProcessOwner } from ${JSON.stringify(new URL("./owner-page-helpers.ts", import.meta.url).href)};
    let filesystemStops = 0, consumerStops = 0, relayStops = 0, networkStops = 0;
    globalThis.Worker = kernelWorkerClass({ seed: ["/app"], onStop: () => filesystemStops++ });
    class FailedFence extends BrowserProcessBroker {
      async quiesce() { throw new Error("fence failed"); }
      dispose() { relayStops++; return super.dispose(); }
    }
    const runtime = createRuntime({ workers: { fs: "https://example.test/fs.js", processOwner: inProcessOwner().source },
      processHost: options => new FailedFence(options) });
    const network = await runtime.network();
    const helper = network.createHelper({ ring: createRing(), fetch: async () => { throw Error("Unexpected external fetch"); }, hooks: { stopped() { networkStops++; } } });
    helper.handle({ type: "tcp-listen", id: 1, port: 32146, host: "localhost", reply: new SharedArrayBuffer(12) });
    runtime.registerAdapter("test", () => ({ terminate() { consumerStops++; } }));
    runtime.registerProgram("/app", { adapter: "test", module: new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0])), cooperative: true });
    const service = await runtime.processes();
    const page = pageRootClient(runtime);
    await service.adoptRuntimeRoot(page.root, { memory: [] });
    const child = await publishHostSpawn(page.connect(service), page.root.pid, { executable: "/app", argv: [], env: {}, cwd: "/", job: 0, fds: [] });
    await service.admitted(child);
    await (await service.ready()).start(child);
    const disposal = runtime.dispose();
    let error;
    try { await disposal; } catch (failure) { error = failure.message; }
    let guardHeld = false;
    try { createRuntime(); } catch (failure) { guardHeld = /live|owner|runtime/i.test(failure.message); }
    console.log(JSON.stringify({ error, filesystemStops, consumerStops, relayStops, networkStops, guardHeld, sameDisposal: runtime.dispose() === disposal }));
    process.exit(0);
  `
  expect(await evalPageReport(script)).toEqual({
    error: "fence failed",
    filesystemStops: 0,
    consumerStops: 0,
    relayStops: 0,
    networkStops: 0,
    guardHeld: true,
    sameDisposal: true,
  })
})

test("adapter retention owns synchronous pre-service acceptance through the filesystem fence and async stop", async () => {
  let hostStarts = 0,
    cancels = 0,
    stops = 0
  let releaseStop!: () => void
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve
  })
  const runtime = create({
    processHost: (options) => {
      hostStarts++
      return processHost()(options)
    },
  })
  const identity = runtime.filesystem.createIdentity()
  const section = new FilesystemSection(identity)
  let active = false,
    stoppedActive = false,
    settled = false
  const consumer: RuntimeConsumer = {
    filesystem: identity,
    revoke() {
      cancels++
    },
    async stop() {
      stops++
      stoppedActive ||= active
      await stopGate
    },
  }
  const release = runtime.retainConsumer(consumer)
  section.enter()
  active = true
  const disposal = runtime.dispose()
  void disposal.then(() => {
    settled = true
  })
  try {
    expect(cancels).toBe(1)
    expect(hostStarts).toBe(0)
    release()
    release() // A late handoff cannot erase an already-owned fence.
    await Bun.sleep(0)
    expect(stops).toBe(0)
    expect(events).not.toContain("filesystem:stop")
    expect(() => create()).toThrow(/live|owner|runtime/i)
    expect(() => runtime.retainConsumer(consumer)).toThrow(/disposed/i)
    active = false
    section.exit()
    await Bun.sleep(0)
    expect(stops).toBe(1)
    expect(settled).toBe(false)
    expect(events).not.toContain("filesystem:stop")
  } finally {
    if (active) {
      active = false
      section.exit()
    }
    releaseStop()
    await disposal
  }
  expect(stoppedActive).toBe(false)
  expect(events.at(-1)).toBe("filesystem:stop")
})

test("retained adapter cancellation is reentrant and cannot release another disposal-owned consumer", async () => {
  const runtime = create()
  const first = runtime.filesystem.createIdentity(),
    second = runtime.filesystem.createIdentity()
  let nested: Promise<void> | undefined
  const stopped: string[] = []
  runtime.retainConsumer({
    filesystem: first,
    revoke() {
      nested = runtime.dispose()
      releaseSecond()
    },
    stop() {
      stopped.push("first")
    },
  })
  const releaseSecond = runtime.retainConsumer({
    filesystem: second,
    revoke() {
      events.push("second:cancel")
    },
    stop() {
      stopped.push("second")
    },
  })
  const section = new FilesystemSection(second)
  section.enter()
  const disposal = runtime.dispose()
  try {
    expect(nested).toBe(disposal)
    expect(events).toContain("second:cancel")
    await Bun.sleep(0)
    expect(stopped).toEqual([])
    expect(events).not.toContain("filesystem:stop")
  } finally {
    section.exit()
  }
  await disposal
  expect(stopped).toEqual(["first", "second"])
})

test("adapter retention snapshots its identity and callbacks", async () => {
  const runtime = create()
  const identity = runtime.filesystem.createIdentity()
  const consumer: RuntimeConsumer = {
    filesystem: { ...identity },
    revoke() {
      events.push("original:cancel")
    },
    stop() {
      events.push("original:stop")
    },
  }
  runtime.retainConsumer(consumer)
  consumer.revoke = () => {
    throw new Error("replacement cancellation")
  }
  consumer.stop = () => {
    throw new Error("replacement stop")
  }
  Object.assign(consumer.filesystem, { sections: new SharedArrayBuffer(0) })
  const section = new FilesystemSection(identity)
  section.enter()
  const disposal = runtime.dispose()
  try {
    await Bun.sleep(0)
    expect(events).toContain("original:cancel")
    expect(events).not.toContain("original:stop")
    expect(events).not.toContain("filesystem:stop")
  } finally {
    section.exit()
  }
  await disposal
  expect(events.slice(-2)).toEqual(["original:stop", "filesystem:stop"])
})

test("a successful synchronous broker handoff releases only the temporary adapter retention", async () => {
  const runtime = create()
  const identity = runtime.filesystem.createIdentity()
  let cancels = 0,
    stops = 0
  const consumer: RuntimeConsumer = {
    filesystem: identity,
    revoke() {
      cancels++
    },
    stop() {
      stops++
    },
  }
  const release = runtime.retainConsumer(consumer)
  const service = await runtime.processes()
  service.registerController(runtime.identities.pid(), consumer)
  release()
  release() // Ownership has transferred only after the broker accepted the controller.
  const section = new FilesystemSection(identity)
  section.enter()
  const disposal = runtime.dispose()
  try {
    expect(cancels).toBe(1)
    await Bun.sleep(0)
    expect(stops).toBe(0)
    expect(events).not.toContain("filesystem:stop")
  } finally {
    section.exit()
  }
  await disposal
  expect(stops).toBe(1)
})

test("failed lazy host activation cannot lose an accepted adapter consumer", async () => {
  const runtime = create({
    processHost: () => {
      throw new Error("host activation failed")
    },
  })
  const identity = runtime.filesystem.createIdentity()
  let cancels = 0,
    stops = 0
  runtime.retainConsumer({
    filesystem: identity,
    revoke() {
      cancels++
    },
    stop() {
      stops++
    },
  })
  await expect(runtime.processes()).rejects.toThrow("host activation failed")
  const section = new FilesystemSection(identity)
  section.enter()
  const disposal = runtime.dispose()
  const result = disposal.catch((error) => error)
  try {
    expect(cancels).toBe(1)
    await Bun.sleep(0)
    expect(stops).toBe(0)
    expect(events).not.toContain("filesystem:stop")
  } finally {
    section.exit()
  }
  expect((await result).message).toBe("host activation failed")
  expect(stops).toBe(1)
  expect(events.at(-1)).toBe("filesystem:stop")
  expect(create().disposed).toBe(false)
})

test.each(["filesystem", "revoke", "stop"] as const)(
  "an adapter retention %s getter cannot admit a consumer behind reentrant disposal",
  async (field) => {
    const runtime = create()
    const identity = runtime.filesystem.createIdentity()
    let disposal: Promise<void> | undefined
    const consumer: RuntimeConsumer = {
      filesystem: identity,
      revoke() {
        throw new Error("unadmitted revoke")
      },
      stop() {
        throw new Error("unadmitted stop")
      },
    }
    const value = consumer[field]
    Object.defineProperty(consumer, field, {
      get() {
        disposal = runtime.dispose()
        return value
      },
    })
    expect(() => runtime.retainConsumer(consumer)).toThrow(/disposed/i)
    expect(disposal).toBe(runtime.dispose())
    await disposal
    expect(events.at(-1)).toBe("filesystem:stop")
  },
)

test("a rejected retained-consumer fence fails closed even without process activation", async () => {
  const script = `
    import { createRuntime } from ${JSON.stringify(new URL("../index.ts", import.meta.url).href)};
    import { kernelWorkerClass } from ${JSON.stringify(new URL("./fixtures/runtime-kernel-worker.ts", import.meta.url).href)};
    let filesystemStops = 0, consumerStops = 0, cancels = 0;
    globalThis.Worker = kernelWorkerClass({ onStop: () => filesystemStops++ });
    const runtime = createRuntime({ workers: { fs: "https://example.test/fs.js" } });
    const release = runtime.retainConsumer({ filesystem: { ...runtime.filesystem.createIdentity(), sections: new SharedArrayBuffer(0) },
      revoke() { cancels++; }, stop() { consumerStops++; } });
    const disposal = runtime.dispose();
    let fenceFailed = false;
    try { await disposal; } catch { fenceFailed = true; }
    release();
    let guardHeld = false;
    try { createRuntime(); } catch (failure) { guardHeld = /live|owner|runtime/i.test(failure.message); }
    console.log(JSON.stringify({ fenceFailed, filesystemStops, consumerStops, cancels, guardHeld, sameDisposal: runtime.dispose() === disposal }));
    process.exit(0);
  `
  expect(await evalPageReport(script)).toEqual({
    fenceFailed: true,
    filesystemStops: 0,
    consumerStops: 0,
    cancels: 1,
    guardHeld: true,
    sameDisposal: true,
  })
})

test("facade initial browser graph keeps process services and interrupt compilation lazy", async () => {
  const result = await Bun.build({
    entrypoints: [fileURLToPath(new URL("../index.ts", import.meta.url))],
    target: "browser",
    splitting: true,
    metafile: true,
  })
  expect(result.success).toBe(true)
  const outputs = new Map(
    Object.entries(result.metafile!.outputs).map(([path, output]) => [
      posix.normalize(path),
      output,
    ]),
  )
  const root = Array.from(outputs).find(
    ([, output]) =>
      output.entryPoint !== undefined && posix.basename(output.entryPoint) === "index.ts",
  )?.[0]
  expect(root).toBeDefined()
  const initial = new Set<string>()
  function visit(path: string): void {
    if (initial.has(path)) return
    initial.add(path)
    const output = outputs.get(path)!
    for (const imported of output.imports) {
      if (imported.kind === "dynamic-import" || ("external" in imported && imported.external))
        continue
      visit(posix.normalize(posix.join(posix.dirname(path), imported.path)))
    }
  }
  visit(root!)
  const inputs = Array.from(initial).flatMap((path) => Object.keys(outputs.get(path)!.inputs))
  const processInputs = inputs.filter(
    (path) =>
      /(?:^|\/)proc\//.test(path) &&
      !/(?:^|\/)proc\/(?:bindings|errors|command|command-options|intrinsics\/(?:core|host|channels))\.ts$/.test(
        path,
      ) &&
      !/(?:^|\/)(identity|stub|outcome|signals|control|types|intrinsics)\.ts$/.test(path),
  )
  expect(processInputs).toEqual([])
  expect(
    inputs.filter((path) =>
      /browser\/(?:(?:run-command|command-input|process-broker)\.ts$|process-broker\/)/.test(path),
    ),
  ).toEqual([])
  expect(inputs.filter((path) => /(?:^|\/)(?:network|native)\//.test(path))).toEqual([])
  expect(
    inputs.filter((path) => /browser\/net\/(?:module|namespace|runtime)\.ts$/.test(path)),
  ).toEqual([])
  const modules = Object.keys(result.metafile!.inputs)
  expect(modules.some((path) => /network\.wasm|native\/|socket2/.test(path))).toBe(false)
  expect(inputs.filter((path) => /(?:^|\/)interrupt\//.test(path))).toEqual([])
  expect(
    Array.from(outputs.values()).some((output) =>
      Object.keys(output.inputs).some((path) => path.endsWith("proc/supervisor.ts")),
    ),
  ).toBe(true)
  expect(
    Array.from(outputs.values()).some((output) =>
      Object.keys(output.inputs).some((path) => path.endsWith("interrupt/rewriter-internal.ts")),
    ),
  ).toBe(true)
})

test.each([
  ["consumer", "error"],
  ["inactive", "error"],
  ["consumer", "undefined"],
  ["consumer", "null"],
  ["consumer", "false"],
  ["consumer", "zero"],
  ["consumer", "empty"],
  ["consumer", "object"],
  ["sync", "undefined"],
  ["multiple", "undefined"],
  ["adapter", "error"],
  ["late", "error"],
  ["host", "error"],
  ["success", "error"],
])("physical stop ownership survives %s with %s rejection", async (mode, reason) => {
  const page = Bun.spawn([process.execPath, runtimeStopControlPath, mode, reason], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: CHILD_LIMIT_MS,
    killSignal: "SIGKILL",
  })
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      page.exited,
      new Response(page.stdout).text(),
      new Response(page.stderr).text(),
    ])
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
    const success = mode === "success"
    const consumer =
      mode === "consumer" ||
      mode === "inactive" ||
      mode === "sync" ||
      mode === "multiple" ||
      success
    expect(JSON.parse(stdout)).toEqual({
      rejected: !success,
      sameFailure: !success,
      sameRejection: !success,
      sameDisposal: true,
      retainedWhilePending: true,
      guardHeld: !success,
      sameToken: !success,
      events: (consumer ? ["consumer:revoke"] : []).concat(
        ["sibling:revoke"],
        consumer ? ["consumer:stop"] : [],
        ["sibling:stop"],
        mode === "adapter" || mode === "late" ? ["adapter:stop"] : [],
        mode === "inactive" ? [] : ["host:stop"],
        success ? ["filesystem:stop", "filesystem:stop"] : [],
      ),
      reports: mode === "adapter" || mode === "late" ? ["failure", "cleanup"] : [],
    })
  } finally {
    page.kill()
    await page.exited
  }
})

test("registration leases remove unused programs and adapters without activating process services or loaders", async () => {
  let activations = 0,
    loads = 0
  const factory = processHost()
  let registry: Parameters<NonNullable<RuntimeOptions["processHost"]>>[0]["registry"] | undefined
  const runtime = create({
    processHost: (options) => {
      activations++
      registry = options.registry
      return factory(options)
    },
  })
  const unregisterAdapter = runtime.registerAdapter("test", () => ({ terminate() {} }))
  const unregisterProgram = runtime.registerProgram("/app", {
    adapter: "test",
    source: () => {
      loads++
      return bytes
    },
  })
  expect(typeof unregisterAdapter).toBe("function")
  expect(typeof unregisterProgram).toBe("function")
  unregisterProgram()
  unregisterProgram()
  unregisterAdapter()
  unregisterAdapter()
  expect(activations).toBe(0)
  expect(loads).toBe(0)
  expect(events).toEqual(["filesystem:start"])
  expect(() =>
    runtime.registerProgram("/unknown", {
      adapter: "test",
      module: emptyModule,
      cooperative: true,
    }),
  ).toThrow(/adapter/i)
  await runtime.processes()
  expect(registry!.has("/app")).toBe(false)
  expect(loads).toBe(0)
})

for (const reuseDefinition of [false, true])
  test(`old leases never remove replacements using the same launcher (same program object=${reuseDefinition})`, async () => {
    let launches = 0
    const launcher = () => {
      launches++
      return { terminate() {} }
    }
    let registry: Parameters<NonNullable<RuntimeOptions["processHost"]>>[0]["registry"] | undefined
    const host = supervisedHost()
    const runtime = create({
      processHost: (options) => {
        registry = options.registry
        return host.processHost(options)
      },
      workers: ownerWorkers(),
    })
    const removeAdapter = runtime.registerAdapter("test", launcher)
    const definition = { adapter: "test", module: emptyModule, cooperative: true } as const
    const removeProgram = runtime.registerProgram("/app", definition)
    await runtime.processes()
    removeProgram()
    removeAdapter()
    expect(registry!.has("/app")).toBe(false)
    const replacement = reuseDefinition ? emptyModule : new WebAssembly.Module(bytes)
    const removeNewAdapter = runtime.registerAdapter("test", launcher)
    const removeNewProgram = runtime.registerProgram(
      "/app",
      reuseDefinition ? definition : { ...definition, module: replacement },
    )
    removeAdapter()
    removeProgram()
    expect((await registry!.resolve("/app")).module).toBe(replacement)
    const supervisor = await host.supervisor(runtime)
    await supervisor.start(await (await ownerRoot(runtime)).spawn({ executable: "/app" }))
    expect(launches).toBe(1)
    removeNewProgram()
    removeNewAdapter()
    expect(registry!.has("/app")).toBe(false)
    expect(() =>
      runtime.registerProgram("/unknown", {
        adapter: "test",
        module: emptyModule,
        cooperative: true,
      }),
    ).toThrow(/adapter/i)
  })

test("unregistering programs and adapters leaves running and accepted launch handles with their original launcher", async () => {
  let entered!: () => void, release!: () => void
  const launched = new Promise<void>((resolve) => {
    entered = resolve
  })
  const admission = new Promise<void>((resolve) => {
    release = resolve
  })
  const contexts: ProcessContext[] = []
  const stops: string[] = []
  const host = supervisedHost()
  const runtime = create({ processHost: host.processHost, workers: ownerWorkers() })
  const removeAdapter = runtime.registerAdapter("test", async (context) => {
    contexts.push(context)
    entered()
    await admission
    return {
      terminate() {
        stops.push("original")
      },
    }
  })
  const removeProgram = runtime.registerProgram("/app", {
    adapter: "test",
    module: emptyModule,
    cooperative: true,
  })
  const supervisor = await host.supervisor(runtime)
  const root = await ownerRoot(runtime)
  const original = await root.spawn({ executable: "/app" })
  const starting = supervisor.start(original)
  try {
    await launched
    removeProgram()
    removeAdapter()
    const removeReplacementAdapter = runtime.registerAdapter("test", (context) => {
      contexts.push(context)
      return {
        terminate() {
          stops.push("replacement")
        },
      }
    })
    const removeReplacementProgram = runtime.registerProgram("/app", {
      adapter: "test",
      module: emptyModule,
      cooperative: true,
    })
    const replacement = await root.spawn({ executable: "/app" })
    await supervisor.start(replacement)
    removeProgram()
    removeAdapter()
    removeReplacementProgram()
    removeReplacementAdapter()
    expect(stops).toEqual([])
    release()
    await starting
    expect(supervisor.get(original)?.result).toBeNull()
    expect(supervisor.get(replacement)?.result).toBeNull()
    contexts[0]!.exit(7)
    contexts[1]!.exit(8)
    expect((await supervisor.waitForExit(root.pid, original)).status).toBe(7)
    expect((await supervisor.waitForExit(root.pid, replacement)).status).toBe(8)
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(stops).toEqual(["original", "replacement"])
  } finally {
    release()
    await starting
  }
})

test("registration lease release is harmless after disposal, including leases not released earlier", async () => {
  const runtime = create()
  const unregisterAdapter = runtime.registerAdapter("test", () => ({ terminate() {} }))
  const unregisterProgram = runtime.registerProgram("/app", {
    adapter: "test",
    module: emptyModule,
    cooperative: true,
  })
  await runtime.dispose()
  const before = events.slice()
  expect(() => {
    unregisterProgram()
    unregisterAdapter()
    unregisterProgram()
    unregisterAdapter()
  }).not.toThrow()
  expect(events).toEqual(before)
})

test.each(["bun", "bin/bun", "/", "/bin/../bun", "/bin/./bun", "/bin//bun", "/bin/bun/"])(
  "program registration rejects noncanonical path %s clearly",
  (name) => {
    const runtime = create()
    runtime.registerAdapter("test", () => ({ terminate() {} }))
    expect(() =>
      runtime.registerProgram(name, { adapter: "test", module: emptyModule, cooperative: true }),
    ).toThrow(/absolute canonical file path/)
  },
)

test("runtime spawn and PATH metadata agree on live canonical executable files", async () => {
  const reports: unknown[] = []
  const host = reportingHost(reports)
  const runtime = create({ processHost: host.processHost, workers: ownerWorkers() })
  let launches = 0,
    loads = 0
  runtime.registerAdapter("test", (context) => {
    launches++
    context.exit(17)
    return { terminate() {} }
  })
  await runtime.filesystem.writeFile("/bin/test-guest", "registered guest", { mode: 0o755 })
  runtime.registerProgram("/bin/test-guest", {
    adapter: "test",
    module: () => {
      loads++
      return emptyModule
    },
    cooperative: true,
  })
  const supervisor = await host.supervisor(runtime)
  const root = await ownerRoot(runtime)
  async function spawn(executable: string, cwd = "/") {
    const child = await root.spawn({ executable, cwd })
    await supervisor.start(child)
    return supervisor.waitForExit(root.pid, child)
  }
  const bin = await runtime.filesystem.lookup("/bin")
  if (bin?.kind !== "dir") throw new Error("expected /bin directory")
  expect(bin.children.get("test-guest")?.kind).toBe("file")
  expect(await spawn("./test-guest", "/bin")).toEqual({ kind: "exited", code: 17, status: 17 })
  expect(await spawn("/bin/../bin/./test-guest")).toEqual({ kind: "exited", code: 17, status: 17 })
  // An intermediate symlink resolves to the canonical registered name.
  await kernels[0]!.request({ type: "symlink", target: "/bin", path: "/linked-bin" })
  expect(await spawn("/linked-bin/test-guest")).toEqual({ kind: "exited", code: 17, status: 17 })
  await runtime.filesystem.remove("/bin/test-guest")
  expect(await spawn("/bin/test-guest")).toEqual({
    kind: "start-failed",
    code: 2,
    error: "ENOENT",
    status: null,
  })
  await runtime.filesystem.mkdirp("/bin/test-guest")
  expect(await spawn("/bin/test-guest")).toEqual({
    kind: "start-failed",
    code: 13,
    error: "EACCES",
    status: null,
  })
  await runtime.filesystem.writeFile("/bin/unregistered-0644", "not executable")
  expect(await spawn("/bin/unregistered-0644")).toEqual({
    kind: "start-failed",
    code: 13,
    error: "EACCES",
    status: null,
  })
  await runtime.filesystem.writeFile("/bin/unregistered", "not executable", { mode: 0o755 })
  expect(await spawn("/bin/unregistered")).toEqual({
    kind: "start-failed",
    code: 8,
    error: "ENOEXEC",
    status: null,
  })
  expect(launches).toBe(3)
  expect(loads).toBe(1)
  // Each start failure of an admitted child keeps its full diagnostic on the host.
  expect(reports).toMatchObject([
    { code: "ENOENT" },
    { code: "EACCES" },
    { code: "EACCES" },
    { code: "ENOEXEC" },
  ])
})

test("runtime launch executes a shebang file through its registered interpreter", async () => {
  const host = supervisedHost()
  const runtime = create({ processHost: host.processHost, workers: ownerWorkers() })
  let argv: string[] | undefined
  runtime.registerAdapter("interpreter", (context) => {
    argv = context.request.argv
    context.exit(19)
    return { terminate() {} }
  })
  await runtime.filesystem.writeFile("/bin/interpreter", "registered interpreter", {
    mode: 0o755,
  })
  await runtime.filesystem.writeFile("/bin/script", "#!/bin/interpreter -x y\nscript body", {
    mode: 0o755,
  })
  runtime.registerProgram("/bin/interpreter", {
    adapter: "interpreter",
    module: emptyModule,
    cooperative: true,
  })
  const supervisor = await host.supervisor(runtime)
  const root = await ownerRoot(runtime)
  const pid = await root.spawn({
    executable: "./script",
    argv: ["./script", "argument"],
    env: { TEST: "yes" },
    cwd: "/bin",
  })
  await supervisor.start(pid)
  expect(await supervisor.waitForExit(root.pid, pid)).toEqual({
    kind: "exited",
    code: 19,
    status: 19,
  })
  expect(argv).toEqual(["/bin/interpreter", "-x y", "./script", "argument"])
})

for (const [executable, error, code] of [
  ["/bin/test-guest/", "ENOTDIR", 20],
  ["/missing/../bin/test-guest", "ENOENT", 2],
  ["/bin/test-guest/../test-guest", "ENOTDIR", 20],
] as const)
  test(`runtime preserves real filesystem traversal constraints for ${executable}`, async () => {
    const reports: unknown[] = []
    const host = reportingHost(reports)
    const runtime = create({ processHost: host.processHost, workers: ownerWorkers() })
    let loads = 0,
      launches = 0
    runtime.registerAdapter("test", (context) => {
      launches++
      context.exit(0)
      return { terminate() {} }
    })
    await runtime.filesystem.writeFile("/bin/test-guest", "registered guest", { mode: 0o755 })
    runtime.registerProgram("/bin/test-guest", {
      adapter: "test",
      module: () => {
        loads++
        return emptyModule
      },
      cooperative: true,
    })
    const supervisor = await host.supervisor(runtime)
    const root = await ownerRoot(runtime)
    const pid = await root.spawn({ executable })
    await supervisor.start(pid)
    expect(await supervisor.waitForExit(root.pid, pid)).toEqual({
      kind: "start-failed",
      code,
      error,
      status: null,
    })
    expect(loads).toBe(0)
    expect(launches).toBe(0)
    expect(reports).toMatchObject([{ code: error }])
  })

test("an unrelated failed mutation cannot reject a later valid executable admission", async () => {
  const host = supervisedHost()
  const runtime = create({ processHost: host.processHost, workers: ownerWorkers() })
  let loads = 0
  runtime.registerAdapter("test", (context) => {
    context.exit(23)
    return { terminate() {} }
  })
  await runtime.filesystem.writeFile("/bin/test-guest", "registered guest", { mode: 0o755 })
  runtime.registerProgram("/bin/test-guest", {
    adapter: "test",
    module: () => {
      loads++
      return emptyModule
    },
    cooperative: true,
  })
  // Explicit catch avoids an unexplained Bun matcher hang in this full-runtime context.
  let failure: unknown
  try {
    await runtime.filesystem.writeFile("/bin", "cannot replace directory")
  } catch (error) {
    failure = error
  }
  expect(failure).toBeDefined()
  const supervisor = await host.supervisor(runtime)
  const root = await ownerRoot(runtime)
  const pid = await root.spawn({ executable: "/bin/test-guest" })
  await supervisor.start(pid)
  expect(await supervisor.waitForExit(root.pid, pid)).toEqual({
    kind: "exited",
    code: 23,
    status: 23,
  })
  expect(loads).toBe(1)
  // Failed writes report their error once to their caller; drain orders writes cleanly.
  await runtime.filesystem.drain()
})

test("source registrations compile once across concurrent spawns and replace by lease", async () => {
  const modules: WebAssembly.Module[] = []
  let loads = 0
  const host = supervisedHost()
  const runtime = create({ processHost: host.processHost, workers: ownerWorkers() })
  runtime.registerAdapter("test", (context) => {
    modules.push(context.module)
    new WebAssembly.Instance(context.module, { runtime_proc: { __waffle_fatal: () => 0 } })
    context.started()
    context.exit(0)
    return { terminate() {} }
  })
  const register = (source: Uint8Array) =>
    runtime.registerProgram("/app", {
      adapter: "test",
      source: () => {
        loads++
        return source
      },
    })
  const remove = register(bytes)
  const supervisor = await host.supervisor(runtime)
  const root = await ownerRoot(runtime)
  const spawn = async () => {
    const pid = await root.spawn({ executable: "/app", job: -1 })
    await supervisor.start(pid)
    expect(await supervisor.waitForExit(root.pid, pid)).toMatchObject({
      kind: "exited",
      code: 0,
    })
  }
  await Promise.all([spawn(), spawn()])
  await spawn()
  expect(loads).toBe(1)
  expect(modules[1]).toBe(modules[0])
  expect(modules[2]).toBe(modules[0])
  remove()
  register(new Uint8Array(Array.from(bytes).concat([0, 2, 1, 120])))
  await spawn()
  expect(loads).toBe(2)
  expect(modules[3]).not.toBe(modules[0])
  remove()
  await spawn()
  expect(loads).toBe(2)
  expect(modules[4]).toBe(modules[3])
})

test("the borrowed process service creates demand-only workers without exposing the pool", async () => {
  const BaseWorker = globalThis.Worker
  const observed: Worker[] = []
  const restoreWorker = swapGlobalWorker(
    class extends BaseWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        observed.push(this)
      }
    },
  )
  const runtime = create()
  const service = await runtime.processes()
  const first = service.takeWorker("https://example.test/process.js")
  let leased: Worker | undefined
  try {
    expect(service.isIdleWorker(first)).toBe(false)
    await Bun.sleep(10)
    expect(observed).toHaveLength(2)
    expect(Reflect.get(service, "workers")).toBeUndefined()
    leased = service.takeWorker("https://example.test/process.js")
    expect(leased).not.toBe(first)
    expect(observed).toHaveLength(3)
    expect(service.isIdleWorker(leased)).toBe(false)
    await Bun.sleep(10)
    expect(observed).toHaveLength(3)
    await runtime.dispose()
    expect(() => service.isIdleWorker(first)).toThrow("disposed")
    expect(() => service.takeWorker("https://example.test/process.js")).toThrow("disposed")
    await Bun.sleep(10)
    expect(observed).toHaveLength(3)
  } finally {
    first.terminate()
    leased?.terminate()
    restoreWorker()
  }
})

test("display activation is lazy, cached and owned without process or GPU workers", async () => {
  const runtime = create()
  const first = runtime.display()
  expect(runtime.display()).toBe(first)
  const display = await first
  expect(typeof display.createSurface).toBe("function")
  expect(events).toEqual(["filesystem:start"])
  await runtime.dispose()
  await expect(runtime.display()).rejects.toThrow("disposed")
})

test("disposal wins an unstarted lazy display activation without leaking its owner", async () => {
  const runtime = create()
  const pending = runtime.display()
  const disposal = runtime.dispose()
  await expect(pending).rejects.toThrow("disposed")
  await disposal
  expect(events).toEqual(["filesystem:start", "filesystem:stop"])
})

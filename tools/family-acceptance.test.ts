import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import type { FamilyAcceptanceSession } from "./family-acceptance.ts"

const root = resolve(import.meta.dirname, "..")

// Program-tools CI runs before Node export preparation; bind the real source modules.
const { mock } = await import("bun:test")
const sourceRuntime = await import("../packages/waffle/index.ts")
const sourceHost = await import("../packages/waffle/adapter/host.ts")
const sourceWorker = await import("../packages/waffle/adapter/worker.ts")
mock.module("@waffle-os/runtime", () => sourceRuntime)
mock.module("@waffle-os/runtime/adapter/host", () => sourceHost)
mock.module("@waffle-os/runtime/adapter/worker", () => sourceWorker)

const fixtures = [
  {
    path: "packages/coreutils/fixtures/cut-tr.json",
    sha256: "570bc21ba9b602cff273a164b6077521da0418d81703a2c74a404e1de3da4129",
  },
  {
    path: "packages/findutils/provenance/bash/tests/helpers/find-cases.ts",
    sha256: "787803c753613f3f4cef8a4aae8af76162144757a4327defbec343aa61003a50",
  },
  {
    path: "packages/grep/tests/fixtures/grep-usage-cases.json",
    sha256: "95c18028d52a067a263e1a716568f8e1c5be3243f4c3da2120be9157a20d36a8",
  },
  {
    path: "packages/ripgrep/tests/helpers/rg-fixtures.ts",
    sha256: "925892683d735764e9aaf27df44ac4eada77db130ebf8e183ac44f2502aef419",
  },
  {
    path: "packages/sed/provenance/bash/tests/sed-installed-app.ts",
    sha256: "2b4add220ea037db030ecd02154efdc2f5b3909aa7df1433926ee8fd2fe4b0ba",
  },
] as const

test("frozen family fixture inputs retain their exact bytes at final paths", () => {
  for (const fixture of fixtures) {
    const bytes = readFileSync(resolve(root, fixture.path))
    assert.equal(createHash("sha256").update(bytes).digest("hex"), fixture.sha256, fixture.path)
  }
})

test("runner binds real packages and the generic worker without a product substitute", () => {
  const source = readFileSync(resolve(root, "tools/family-acceptance.ts"), "utf8")
  for (const binding of [
    "installPrograms(runtime, packages, { launcher })",
    "service.launchWorker(context",
    "readonly runtime: Runtime",
    "assets.coreutils",
    "assets.findutils",
    "assets.grep",
    "assets.sed",
    "assets.ripgrep",
    "session.dispose()",
    "installation.dispose()",
  ]) {
    assert.ok(source.includes(binding), `Missing real runner binding: ${binding}`)
  }
  for (const forbidden of [
    "bash-web",
    "createRuntime(",
    "new Worker(",
    "new WebAssembly.Module",
    "registerAdapter(",
    "registerProgram(",
    "runtime_proc.",
  ]) {
    assert.ok(!source.includes(forbidden), `Unexpected runner dependency: ${forbidden}`)
  }
})

test("representative case set covers every family, descriptors and interruption", () => {
  const source = readFileSync(resolve(root, "tools/family-acceptance.ts"), "utf8")
  for (const name of [
    "coreutils cut cwd and shared filesystem",
    "find exact byte size",
    "xargs internal echo",
    "grep numbered inverted bytes",
    "sed unterminated output",
    "ripgrep explicit stdin",
    "env forwards descriptors and unbound fd fails",
    "cat interrupted on an open pipe",
  ]) {
    assert.ok(source.includes(`name: "${name}"`), `Missing acceptance case: ${name}`)
  }
  for (const fixture of fixtures.slice(0, 4)) {
    assert.ok(source.includes(`../${fixture.path}`), `Fixture is not imported: ${fixture.path}`)
  }
})

// These exercise the maintained root, not a parallel process/pipe fixture.
type TestRegistry = import("@waffle-os/runtime/adapter/host").PipePublicationRegistry
type TestController = import("@waffle-os/runtime/adapter/host").PipeController

async function rootLifecycleFixture() {
  const { spyOn } = await import("bun:test")
  const { createRuntime } = await import("@waffle-os/runtime")
  const { PipePublicationRegistry, PipeController } =
    await import("@waffle-os/runtime/adapter/host")
  const { createProgramTestRoot } = await import("./program-test-root.ts")
  const registrations: { registry: InstanceType<typeof PipePublicationRegistry>; pid: number }[] =
    []
  const cursors: BigInt64Array[] = []
  const controllers = new Set<InstanceType<typeof PipeController>>()
  const relays = new Set<InstanceType<typeof PipeController>>()
  const disposed = new Set<InstanceType<typeof PipeController>>()
  const register = PipePublicationRegistry.prototype.registerProcess
  const retain = PipeController.prototype.retain
  const relay = PipeController.prototype.startRelay
  const dispose = PipeController.prototype.dispose
  const spies: Array<{ mockRestore(): void }> = [
    spyOn(PipePublicationRegistry.prototype, "registerProcess").mockImplementation(function (
      this: TestRegistry,
      pid,
    ) {
      register.call(this, pid)
      registrations.push({ registry: this, pid })
      if (pid !== registrations[0]?.pid) cursors.push(this.canonical(this.allocate(pid)))
    }),
    spyOn(PipeController.prototype, "retain").mockImplementation(function (
      this: TestController,
      pid,
      mode,
    ) {
      controllers.add(this)
      return retain.call(this, pid, mode)
    }),
    spyOn(PipeController.prototype, "startRelay").mockImplementation(function (
      this: TestController,
    ) {
      relays.add(this)
      return relay.call(this)
    }),
    spyOn(PipeController.prototype, "dispose").mockImplementation(function (this: TestController) {
      disposed.add(this)
      return dispose.call(this)
    }),
  ]
  const restore = () => {
    for (const spy of spies) spy.mockRestore()
  }
  const runtime = createRuntime({
    workers: { fs: new URL("../packages/waffle/browser/fs-worker.ts", import.meta.url) },
    filesystem: {
      storage: "memory",
    },
  })
  let owner: Awaited<ReturnType<typeof createProgramTestRoot>> | undefined
  return {
    runtime,
    async start() {
      owner = await createProgramTestRoot(runtime)
      return owner
    },
    duplicate(input: import("@waffle-os/runtime/adapter/host").PipeEndpoint) {
      const controller = controllers.values().next().value
      assert.ok(controller, "input controller was not observed")
      return controller.duplicate(input)
    },
    async idle() {
      const registry = registrations[0]?.registry
      assert.ok(registry, "service registry was not observed")
      for (const entry of registrations)
        assert.equal(entry.registry.processCount, 1, "only the adopted root may remain enrolled")
      const buffers = new Set(registrations.map((entry) => entry.registry.handle().buffer))
      assert.equal(buffers.size, 1, "root, host and service must share one registry")
      for (const cursor of cursors)
        assert.equal(Atomics.load(cursor, 0) & (1n << 32n), 1n << 32n, "child cursor not frozen")
      const deadline = Date.now() + 2000
      while (Array.from(relays).some((controller) => !disposed.has(controller))) {
        assert.ok(Date.now() < deadline, "service retained a pipe controller after child cleanup")
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
      for (const controller of controllers)
        assert.equal(controller.closed, true, "pipe remains live")
    },
    async dispose() {
      const rootStops = await Promise.allSettled([Promise.resolve().then(() => owner?.dispose())])
      const runtimeStops = await Promise.allSettled([
        Promise.resolve().then(() => runtime.dispose()),
      ])
      restore()
      const failed = rootStops.concat(runtimeStops).find((result) => result.status === "rejected")
      if (failed?.status === "rejected") throw failed.reason
    },
  }
}

const pipeRequest = {
  executable: "/lifecycle",
  argv: ["lifecycle"],
  cwd: "/",
  env: {},
  input: "input ending at EOF ✓",
}

function failedEndpointExport(
  transfer: import("@waffle-os/runtime/adapter/host").PipeEndpoint["forProcess"],
  retained: import("@waffle-os/runtime/adapter/host").PipeEndpoint[],
) {
  return function (this: import("@waffle-os/runtime/adapter/host").PipeEndpoint, pid: number) {
    retained.push(transfer.call(this, pid))
    throw new Error("endpoint export failed after allocation")
  }
}

test("maintained root cancels pipe enrollment after preparation, export and snapshot failures", async () => {
  const { spyOn } = await import("bun:test")
  const { PipeEndpoint, PipeErrno } = await import("@waffle-os/runtime/adapter/host")
  const { SharedFilesystem } = await import("@waffle-os/runtime/adapter/host")
  const fixture = await rootLifecycleFixture()
  const restoreMocks: Array<() => void> = []
  try {
    const owner = await fixture.start()
    const identity = spyOn(SharedFilesystem.prototype, "attachSpawned")
    restoreMocks.push(() => identity.mockRestore())
    identity.mockImplementationOnce(async function (
      this: InstanceType<typeof SharedFilesystem>,
      _template,
      child,
    ) {
      await this.exitSpawned(child.contextKey)
      throw new Error("identity preparation failed")
    })
    // The page mints the child's identity at receipt, after spawn returned: a failure there is
    // the child's start failure, and the owner's pipe enrollment must still be cancelled.
    const prepared = await owner.exec(pipeRequest)
    assert.equal(prepared.status, 127)
    assert.match(prepared.stderr, /^start-failed /)
    assert.equal(identity.mock.calls.length, 1, "the receipt did not prepare an identity")
    identity.mockRestore()
    await fixture.idle()
    const transfer = PipeEndpoint.prototype.forProcess
    const exporting = spyOn(PipeEndpoint.prototype, "forProcess")
    restoreMocks.push(() => exporting.mockRestore())
    const retained: InstanceType<typeof PipeEndpoint>[] = []
    for (let attempt = 0; attempt < 8; attempt++) {
      exporting.mockImplementationOnce(failedEndpointExport(transfer, retained))
      await assert.rejects(owner.exec(pipeRequest), /endpoint export failed/)
      await fixture.idle()
    }
    exporting.mockRestore()
    for (const endpoint of retained)
      assert.equal(
        endpoint.tryRead([new Uint8Array(1)]),
        -PipeErrno.BADF,
        "failed export retained a live endpoint",
      )
    const argv = ["lifecycle"]
    Object.defineProperty(argv, "slice", {
      value() {
        throw new Error("request snapshot failed")
      },
    })
    await assert.rejects(owner.exec({ ...pipeRequest, argv }), /request snapshot failed/)
    await fixture.idle()
  } finally {
    for (const restore of restoreMocks) restore()
    await fixture.dispose()
  }
})

type LifecycleOutcome = "kill" | "start-failure" | "EOF"

async function readLifecycleInput(input: import("@waffle-os/runtime/adapter/host").PipeEndpoint) {
  const { PipeErrno } = await import("@waffle-os/runtime/adapter/host")
  const bytes = new Uint8Array(128),
    decoder = new TextDecoder()
  const deadline = Date.now() + 2000
  let text = ""
  for (;;) {
    const count = input.tryRead([bytes])
    if (count === 0) return text + decoder.decode()
    if (count === -PipeErrno.AGAIN) {
      assert.ok(Date.now() < deadline, "input did not reach EOF")
      await new Promise((resolve) => setTimeout(resolve, 1))
      continue
    }
    assert.ok(count > 0, `input read failed: ${count}`)
    text += decoder.decode(bytes.subarray(0, count), { stream: true })
  }
}

function lifecycleLaunch(
  outcome: LifecycleOutcome,
  launched: (pid: number) => void,
  capture: (input: import("@waffle-os/runtime/adapter/host").PipeEndpoint) => void,
): import("@waffle-os/runtime/programs").GuestLauncher {
  return async (context) => {
    const { PipeEndpoint } = await import("@waffle-os/runtime/adapter/host")
    const resource = context.descriptors.get(0)?.resource
    assert.ok(resource instanceof PipeEndpoint)
    capture(resource)
    launched(context.pid)
    if (outcome === "start-failure") {
      context.startFailed(new Error("controlled launcher failure"))
      return { terminate() {} }
    }
    assert.equal(context.started(), true)
    if (outcome === "EOF") {
      assert.equal(await readLifecycleInput(resource), pipeRequest.input)
      context.exit(0)
    }
    return { terminate() {} }
  }
}

for (const outcome of ["kill", "start-failure", "EOF"] as const) {
  test(`maintained root uses service revocation and retires input pipes on ${outcome}`, async () => {
    const { PipeEndpoint, PipeErrno } = await import("@waffle-os/runtime/adapter/host")
    const fixture = await rootLifecycleFixture()
    let input: InstanceType<typeof PipeEndpoint> | undefined
    try {
      const owner = await fixture.start()
      const service = await fixture.runtime.processes()
      const entry = Promise.withResolvers<number>()
      fixture.runtime.registerAdapter(
        "lifecycle",
        lifecycleLaunch(
          outcome,
          entry.resolve,
          (resource) => (input = fixture.duplicate(resource)),
        ),
      )
      await fixture.runtime.filesystem.writeFile("/lifecycle", "fixture", { mode: 0o755 })
      fixture.runtime.registerProgram("/lifecycle", {
        adapter: "lifecycle",
        module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
        cooperative: true,
      })
      const pending = owner.exec(pipeRequest)
      const pid = await entry.promise
      if (outcome === "kill") await service.kill(pid, 9)
      const actual = await pending
      assert.equal(actual.status, outcome === "kill" ? 137 : outcome === "start-failure" ? 127 : 0)
      assert.ok(input)
      assert.equal(
        input.tryRead([new Uint8Array(1)]),
        -PipeErrno.BADF,
        "retired endpoint still usable",
      )
      await fixture.idle()
    } finally {
      input?.close()
      await fixture.dispose()
    }
  })
}

test("canceled executions retire their input pipes and never hold up a later spawn", async () => {
  const fixture = await rootLifecycleFixture()
  try {
    const owner = await fixture.start()
    const argv = ["missing"]
    Object.defineProperty(argv, "slice", {
      value() {
        throw new Error("canceled snapshot")
      },
    })
    for (let attempt = 0; attempt < 4; attempt++) {
      await assert.rejects(owner.exec({ ...pipeRequest, argv }), /canceled snapshot/)
      await fixture.idle()
    }
    const result = await owner.exec({
      executable: "/missing",
      argv: ["missing"],
      cwd: "/",
      env: {},
    })
    assert.equal(result.status, 127)
    await fixture.idle()
  } finally {
    await fixture.dispose()
  }
})

test("a callback that throws before returning a promise still disposes its session", async () => {
  const { createRuntime } = await import("@waffle-os/runtime")
  const { withProgramAcceptance } = await import("./family-acceptance.ts")
  const runtime = createRuntime({
    workers: { fs: new URL("../packages/waffle/browser/fs-worker.ts", import.meta.url) },
    filesystem: { storage: "memory" },
  })
  const thrown = new Error("synchronous callback failure")
  let session: FamilyAcceptanceSession | undefined
  let open: readonly number[] = []
  try {
    await assert.rejects(
      withProgramAcceptance(
        {
          runtime,
          packages: [],
          workerUrl: new URL("../packages/waffle/browser/preview1-worker.ts", import.meta.url),
        },
        (started) => {
          session = started
          started.filledPipe("held\n")
          open = started.descriptors.inheritable()
          throw thrown
        },
      ),
      (error) => error === thrown,
    )
    // The callback held stdio and a pipe; cleanup released every one of them.
    assert.equal(open.length, 4)
    assert.deepEqual(session?.descriptors.inheritable(), [])
  } finally {
    await runtime.dispose()
  }
})

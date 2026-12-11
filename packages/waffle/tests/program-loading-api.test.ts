import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { createRuntime, type Runtime, type RuntimeOptions } from "../index.js"
import {
  defineProgramPackage,
  ProgramConflictError,
  ProgramRollbackError,
  type GuestLauncher,
  type ProgramPackage,
} from "../programs/index.js"
import { DescriptorTable } from "../core/descriptors.js"
import { createProgramShell } from "./fixtures/program-shell.js"
import { readOutcome, waitStatus } from "../proc/outcome.js"
import { wasiCat } from "./fixtures/wasi-cat.js"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"
import { supervisedHost } from "./support/process-host.ts"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"
import { findDirectoryProcess } from "../proc/directory/state.js"
import { pageRootClient } from "./fixtures/page-root-client.js"
import { inProcessOwner } from "./owner-page-helpers.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

let runtime: Runtime | undefined
let tables: DescriptorTable[] = []
let releases: Array<() => void> = []
function create(options: RuntimeOptions = {}): Runtime {
  runtime = createRuntime({
    workers: { fs: new URL("../browser/fs-worker.ts", import.meta.url) },
    filesystem: { storage: "memory" },
    ...options,
  })
  return runtime
}
afterEach(async () => {
  for (const release of releases) release()
  releases = []
  await runtime?.dispose()
  runtime = undefined
  for (const table of tables) table.dispose()
  tables = []
})
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((yes) => {
    resolve = yes
  })
  releases.push(resolve)
  return { promise, resolve }
}
async function rejects(pending: Promise<unknown>): Promise<unknown> {
  return pending.then(
    () => {
      throw new Error("expected failure")
    },
    (error: unknown) => error,
  )
}
/** Workers with an in-process owner whose page deliveries the test can hold. */
function ownerWorkers(owner: ReturnType<typeof inProcessOwner>): RuntimeOptions["workers"] {
  return { fs: new URL("../browser/fs-worker.ts", import.meta.url), processOwner: owner.source }
}
/** The default broker, collecting its host diagnostics instead of printing them. */
function reportingHost(reports: unknown[]) {
  return supervisedHost(
    (options) => new BrowserProcessBroker({ ...options, onError: (error) => reports.push(error) }),
  )
}
/** A page runtime root whose children spawn through the process owner. */
async function pageRoot(target: Runtime) {
  const service = await target.processes()
  const page = pageRootClient(target)
  await service.adoptRuntimeRoot(page.root, { memory: [] })
  const client = page.connect(service)
  return {
    pid: page.root.pid,
    /** The child's pid once the owner commits it; the page admits it separately. */
    publish: (executable: string) =>
      publishHostSpawn(client, page.root.pid, {
        executable,
        argv: [executable],
        env: {},
        cwd: "/",
        job: 0,
        fds: [],
      }),
    outcome: (pid: number) => {
      const state = findDirectoryProcess(page.root, pid)
      return state ? readOutcome(state.signals.outcome) : undefined
    },
  }
}
function fixture(options: { gate?: Promise<void>; fail?: number } = {}) {
  let attempts = 0
  let disposals = 0
  let failures = options.fail ?? 0
  const pkg = defineProgramPackage({
    name: "cat",
    programs: [
      {
        path: "/usr/bin/cat",
        aliases: ["/bin/cat"],
        source: async () => {
          attempts++
          await options.gate
          if (failures-- > 0) throw new Error("source unavailable")
          return wasiCat()
        },
      },
    ],
    dispose: async () => {
      disposals++
    },
  })
  return { pkg, attempts: () => attempts, disposals: () => disposals }
}

test("unlisted programs are absent, fail 127, and never invoke sources", async () => {
  const program = fixture()
  const owner = create()
  await owner.programs.ready
  expect(owner.programs.status()).toEqual([])
  expect(await rejects(owner.programs.preload("cat"))).toBeInstanceOf(Error)
  const shell = await createProgramShell(owner, tables)
  const exit = await shell.exec("/usr/bin/cat", ["cat"])
  expect(exit).toMatchObject({ kind: "start-failed", code: 2, error: "ENOENT" })
  expect(waitStatus(exit)).toBe(127)
  expect(program.attempts()).toBe(0)
  expect(await owner.filesystem.lookup("/bin/cat")).toBeUndefined()
})

test("startup onDemand installs metadata, exec loads once, and handles separate desired from actual state", async () => {
  const program = fixture()
  const owner = create({ programs: { onDemand: [program.pkg] } })
  await owner.programs.ready
  const handle = owner.programs.get("cat")!
  expect(handle.mode).toBe("onDemand")
  expect(handle.state).toEqual({ kind: "registered" })
  expect(Array.from(owner.programs)).toEqual([handle])
  const seen: string[] = []
  owner.programs.forEach((entry) => seen.push(entry.name))
  expect(seen).toEqual(["cat"])
  expect(owner.programs.get("/bin/cat")).toBe(handle)
  const shell = await createProgramShell(owner, tables)
  expect(await shell.access("/bin/cat")).toBe(0)
  expect(program.attempts()).toBe(0)
  expect(await shell.exec("/bin/cat", ["cat"])).toMatchObject({ kind: "exited" })
  expect(handle.state).toEqual({ kind: "loaded" })
  expect(handle.mode).toBe("onDemand")
  await handle.preload()
  expect(handle.mode).toBe("preload")
  await owner.programs.onDemand(program.pkg)
  expect(handle.mode).toBe("onDemand")
  expect(handle.state.kind).toBe("loaded")
  expect(program.attempts()).toBe(1)
})

test("explicit preloads are awaitable and share in-flight fetch and compilation without activating processes", async () => {
  const gate = deferred()
  const program = fixture({ gate: gate.promise })
  let activations = 0
  const owner = create({
    programs: { preload: [program.pkg] },
    processHost: () => {
      activations++
      throw new Error("must not activate")
    },
  })
  let ready = false
  void owner.programs.ready.then(() => {
    ready = true
  })
  while (!program.attempts()) await Bun.sleep(1)
  const handle = owner.programs.get("cat")!
  expect(handle.state.kind).toBe("preparing")
  const concurrent = Promise.all([
    owner.programs.preload("cat"),
    owner.programs.preload("/bin/cat"),
    handle.preload(),
  ])
  expect(ready).toBe(false)
  gate.resolve()
  await concurrent
  await owner.programs.ready
  expect(handle.state.kind).toBe("loaded")
  expect(program.attempts()).toBe(1)
  expect(activations).toBe(0)
})

test("a package can be added and loaded after initialization; failed sources remain retryable", async () => {
  const program = fixture({ fail: 1 })
  const owner = create()
  await owner.programs.ready
  expect(await rejects(owner.programs.preload(program.pkg))).toBeInstanceOf(Error)
  expect(owner.programs.get("cat")?.state.kind).toBe("error")
  await owner.programs.preload(program.pkg, "cat")
  expect(owner.programs.get("cat")?.state.kind).toBe("loaded")
  expect(program.attempts()).toBe(2)
  expect(owner.programs.status()).toHaveLength(1)
})

test("picks and aggregates preserve family identity, are idempotent, and dispose shared payload last", async () => {
  let disposed = 0
  const family = defineProgramPackage({
    name: "family",
    programs: [
      { path: "/bin/one", source: async () => wasiCat() },
      { path: "/bin/two", source: async () => wasiCat() },
    ],
    dispose: async () => {
      disposed++
    },
  })
  const aggregate = defineProgramPackage({
    name: "aggregate",
    programs: family.programs,
    packages: [family],
  })
  const owner = create()
  await owner.programs.onDemand(family.pick("one"), family.pick("one"))
  expect(owner.programs.status()).toHaveLength(1)
  await owner.programs.onDemand(aggregate)
  expect(owner.programs.status()).toHaveLength(2)
  expect(() => family.pick("missing")).toThrow("Unknown program")
  await owner.programs.get("one")!.remove()
  expect(disposed).toBe(0)
  await owner.programs.get("two")!.remove()
  expect(disposed).toBe(1)
})

test("conflicting paths and identities reject atomically before any new markers", async () => {
  const program = fixture()
  const owner = create()
  await owner.programs.onDemand(program.pkg)
  const conflict: ProgramPackage = {
    name: "other",
    programs: [{ path: "/bin/cat", source: async () => wasiCat() }],
  }
  const unrelated: ProgramPackage = {
    name: "new",
    programs: [{ path: "/bin/new", source: async () => wasiCat() }],
  }
  expect(await rejects(owner.programs.onDemand(unrelated, conflict))).toBeInstanceOf(
    ProgramConflictError,
  )
  expect(await owner.filesystem.lookup("/bin/new")).toBeUndefined()
  const changed: ProgramPackage = {
    ...program.pkg,
    programs: program.pkg.programs.map((entry) => ({ ...entry })),
  }
  expect(await rejects(owner.programs.onDemand(changed))).toBeInstanceOf(ProgramConflictError)
  expect(program.attempts()).toBe(0)
})

test("removing during loading fences preparation, prevents resurrection, and old handles cannot act on readds", async () => {
  const gate = deferred()
  const program = fixture({ gate: gate.promise })
  const owner = create()
  await owner.programs.onDemand(program.pkg)
  const old = owner.programs.get("cat")!
  const loading = rejects(old.preload())
  while (!program.attempts()) await Bun.sleep(1)
  let removed = false
  const removal = old.remove().then(() => {
    removed = true
  })
  await Bun.sleep(10)
  expect(removed).toBe(false)
  expect(old.state.kind).toBe("removed")
  expect(await rejects(owner.programs.onDemand(program.pkg))).toBeInstanceOf(ProgramConflictError)
  gate.resolve()
  expect(await loading).toBeInstanceOf(Error)
  await removal
  expect(program.disposals()).toBe(1)
  expect(await owner.filesystem.lookup("/bin/cat")).toBeUndefined()
  await owner.programs.onDemand(program.pkg)
  expect(owner.programs.get("cat")).not.toBe(old)
  expect(await rejects(old.preload())).toBeInstanceOf(Error)
  await old.remove()
  expect(await owner.filesystem.lookup("/bin/cat")).toBeDefined()
})

test("removal does not kill active consumers or release payload before physical stop", async () => {
  const program = fixture()
  const stopped = deferred()
  let context: Parameters<GuestLauncher>[0] | undefined
  let terminations = 0
  const owner = create({
    programs: {
      onDemand: [program.pkg],
      launcher: (guest) => {
        context = guest
        guest.started()
        return {
          terminate: async () => {
            terminations++
            await stopped.promise
          },
        }
      },
    },
  })
  await owner.programs.ready
  const shell = await createProgramShell(owner, tables)
  const running = await shell.spawn("/bin/cat", ["cat"])
  let removed = false
  const removal = owner.programs
    .get("cat")!
    .remove()
    .then(() => {
      removed = true
    })
  await Bun.sleep(10)
  expect(terminations).toBe(0)
  expect(program.disposals()).toBe(0)
  expect(removed).toBe(false)
  context!.exit(0)
  while (!terminations) await Bun.sleep(1)
  expect(program.disposals()).toBe(0)
  stopped.resolve()
  expect(await running.exit).toMatchObject({ kind: "exited", code: 0 })
  await removal
  expect(program.disposals()).toBe(1)
})

test("runtime disposal owns configured installations and a new runtime can reinstall", async () => {
  const program = fixture()
  const owner = create({ programs: { onDemand: [program.pkg] } })
  await owner.programs.ready
  const old = owner.programs.get("cat")!
  await owner.dispose()
  expect(old.state.kind).toBe("removed")
  expect(program.disposals()).toBe(1)
  expect(await rejects(old.preload())).toBeInstanceOf(Error)
  runtime = undefined
  const next = create()
  await next.programs.preload(program.pkg)
  expect(next.programs.get("cat")?.state.kind).toBe("loaded")
})

test("a compile spy is a positive control for explicit preload", async () => {
  const compile = spyOn(WebAssembly, "compile")
  const unique = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 0, 4, 3, 97, 112, 105])
  const pkg: ProgramPackage = {
    name: "control",
    programs: [{ path: "/bin/control", source: async () => unique }],
  }
  try {
    const owner = create()
    await owner.programs.preload(pkg)
    expect(compile.mock.calls.length).toBeGreaterThan(0)
  } finally {
    compile.mockRestore()
  }
})

test("a failed configured preload can be retried without poisoning process activation", async () => {
  const program = fixture({ fail: 1 })
  const owner = create({ programs: { preload: [program.pkg] } })
  expect(await rejects(owner.programs.ready)).toBeInstanceOf(Error)
  await owner.programs.preload("cat")
  const shell = await createProgramShell(owner, tables)
  expect(await shell.exec("/bin/cat", ["cat"])).toMatchObject({ kind: "exited" })
  expect(program.attempts()).toBe(2)
})

test("package identities conflict even when their program paths do not overlap", async () => {
  const first = defineProgramPackage({
    name: "same",
    programs: [{ path: "/bin/first", source: async () => wasiCat() }],
  })
  const second = defineProgramPackage({
    name: "same",
    programs: [{ path: "/bin/second", source: async () => wasiCat() }],
  })
  const owner = create()
  expect(await rejects(owner.programs.onDemand(first, second))).toBeInstanceOf(ProgramConflictError)
  expect(owner.programs.status()).toEqual([])
  expect(await owner.filesystem.lookup("/bin/first")).toBeUndefined()
})

test("a package disposing its last payload keeps its identity reserved", async () => {
  const gate = deferred()
  let disposing = false
  const pkg = defineProgramPackage({
    name: "shared",
    programs: [
      { path: "/bin/first", source: async () => wasiCat() },
      { path: "/bin/second", source: async () => wasiCat() },
    ],
    dispose: async () => {
      disposing = true
      await gate.promise
    },
  })
  const owner = create()
  await owner.programs.onDemand(pkg.pick("first"))
  const removal = owner.programs.get("first")!.remove()
  while (!disposing) await Bun.sleep(1)
  expect(await rejects(owner.programs.onDemand(pkg.pick("second")))).toBeInstanceOf(
    ProgramConflictError,
  )
  gate.resolve()
  await removal
  await owner.programs.onDemand(pkg.pick("second"))
})

test("URL package payloads are fetched once across preload and first execution", async () => {
  const fetching = spyOn(globalThis, "fetch").mockResolvedValue(new Response(wasiCat()))
  try {
    const pkg = defineProgramPackage({
      name: "fetched",
      programs: [
        {
          path: "/bin/fetched",
          aliases: ["/usr/bin/fetched"],
          wasm: new URL("https://example.test/cat.wasm"),
        },
      ],
    })
    const owner = create()
    await owner.programs.onDemand(pkg)
    const shell = await createProgramShell(owner, tables)
    await Promise.all([owner.programs.preload("fetched"), shell.exec("/usr/bin/fetched", ["cat"])])
    expect(fetching.mock.calls).toHaveLength(1)
  } finally {
    fetching.mockRestore()
  }
})

test("runtime disposal during preparation cannot publish a loaded handle or resurrect an installation", async () => {
  const gate = deferred()
  const program = fixture({ gate: gate.promise })
  const owner = create({ programs: { preload: [program.pkg] } })
  const ready = rejects(owner.programs.ready)
  while (!program.attempts()) await Bun.sleep(1)
  const handle = owner.programs.get("cat")!
  const disposal = owner.dispose()
  gate.resolve()
  expect(await ready).toBeInstanceOf(Error)
  await disposal
  expect(handle.state.kind).toBe("removed")
  expect(program.disposals()).toBe(1)
})

test("catalog ownership survives copied metadata between source and prepared entrypoints", async () => {
  const original = fixture()
  const copied = defineProgramPackage({ ...original.pkg })
  const owner = create()
  await owner.programs.onDemand(original.pkg.pick("cat"))
  await owner.programs.onDemand(copied.pick("cat"))
  expect(owner.programs.status()).toHaveLength(1)
  expect(original.attempts()).toBe(0)
  await owner.programs.get("cat")!.remove()
  expect(original.disposals()).toBe(1)
})

test("the actual prepared runtime executes through its default prepared preview1 worker", () => {
  // A prepared runtime owns its own fresh page graph, not this source suite's page ledger.
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./fixtures/prepared-program-loading-control.ts", import.meta.url))],
    { encoding: "utf8", timeout: CHILD_LIMIT_MS },
  )
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
})

test("removal closes executable admission while an alias marker is still installing", async () => {
  const aliasStarted = deferred()
  const aliasWrite = deferred()
  const program = fixture()
  let launches = 0
  const owner = create({
    programs: {
      launcher(context) {
        launches++
        context.started()
        context.exit(0)
        return { terminate() {} }
      },
    },
  })
  const shell = await createProgramShell(owner, tables)
  const original = SharedFilesystem.prototype.writeFileExclusiveReceipt
  const writing = spyOn(SharedFilesystem.prototype, "writeFileExclusiveReceipt").mockImplementation(
    async function (this: SharedFilesystem, path, bytes, mode) {
      if (path === "/bin/cat") {
        aliasStarted.resolve()
        await aliasWrite.promise
      }
      return original.call(this, path, bytes, mode)
    },
  )
  const addition = owner.programs.onDemand(program.pkg)
  let removal: Promise<void> | undefined
  try {
    await aliasStarted.promise
    const handle = owner.programs.get("cat")!
    removal = handle.remove()
    expect(handle.state.kind).toBe("removed")
    expect((await shell.exec("/usr/bin/cat", ["cat"])).kind).toBe("start-failed")
    expect(program.attempts()).toBe(0)
    expect(launches).toBe(0)
  } finally {
    aliasWrite.resolve()
    await addition
    await removal
    writing.mockRestore()
  }
  expect(await owner.filesystem.lookup("/usr/bin/cat")).toBeUndefined()
  expect(await owner.filesystem.lookup("/bin/cat")).toBeUndefined()
  expect(program.disposals()).toBe(1)
})

test("S8: startup foreign file conflict rolls back cleanly without poisoning process activation", async () => {
  const cat = fixture()
  const echoPkg = defineProgramPackage({
    name: "echo-tool",
    programs: [{ path: "/usr/bin/echo-tool", source: async () => wasiCat() }],
  })
  const conflictGate = deferred()
  const owner = create({
    programs: {
      onDemand: [
        defineProgramPackage({
          name: "startup-pair",
          programs: [
            { path: "/usr/bin/pre-conflict", source: async () => wasiCat() },
            { path: "/usr/bin/cat", aliases: ["/bin/cat"], source: async () => wasiCat() },
          ],
        }),
      ],
    },
  })
  // Write a foreign file at /bin/cat before startup registration reaches the second member.
  const originalWrite = SharedFilesystem.prototype.writeFile
  const originalExclusive = SharedFilesystem.prototype.writeFileExclusiveReceipt
  const writing = spyOn(SharedFilesystem.prototype, "writeFileExclusiveReceipt").mockImplementation(
    async function (this: SharedFilesystem, path, bytes, mode) {
      if (path === "/usr/bin/pre-conflict") {
        await originalWrite.call(this, "/bin/cat", new TextEncoder().encode("foreign"))
        conflictGate.resolve()
      }
      return originalExclusive.call(this, path, bytes, mode)
    },
  )
  try {
    expect(await rejects(owner.programs.ready)).toBeInstanceOf(ProgramConflictError)
    await conflictGate.promise
  } finally {
    writing.mockRestore()
  }
  expect(await owner.filesystem.lookup("/usr/bin/pre-conflict")).toBeUndefined()
  // Clean startup rollback leaves process activation healthy.
  const shell = await createProgramShell(owner, tables)
  await owner.programs.onDemand(echoPkg)
  expect(await shell.exec("/usr/bin/echo-tool", ["echo-tool"])).toMatchObject({ kind: "exited" })
  expect(await owner.filesystem.remove("/bin/cat")).toBe(true)
  await owner.programs.onDemand(cat.pkg)
  expect(await shell.exec("/bin/cat", ["cat"])).toMatchObject({ kind: "exited" })
})

test("S8: direct handle removal failure latches dirty state, blocks new spawns, and settles pre-latch reservations", async () => {
  const disposeFailure = new Error("package cleanup failed")
  const broken = defineProgramPackage({
    name: "broken-remove",
    programs: [{ path: "/usr/bin/broken", source: async () => wasiCat() }],
    dispose: async () => {
      throw disposeFailure
    },
  })
  const live = fixture()
  let liveContext: Parameters<GuestLauncher>[0] | undefined
  const reports: unknown[] = []
  const host = reportingHost(reports)
  const processOwner = inProcessOwner()
  const owner = create({
    processHost: host.processHost,
    workers: ownerWorkers(processOwner),
    programs: {
      onDemand: [broken, live.pkg],
      launcher: (guest) => {
        liveContext = guest
        guest.started()
        return { terminate() {} }
      },
    },
  })
  await owner.programs.ready
  const service = await owner.processes()
  const supervisor = await host.supervisor(owner)
  const root = await pageRoot(owner)
  const livePid = await root.publish("/bin/cat")
  await service.admitted(livePid)
  while (!liveContext) await Bun.sleep(1)
  // The owner reserves a child BEFORE the dirty latch trips; the page admits it only after.
  processOwner.hold()
  const reservedPid = await root.publish("/bin/cat")
  // Direct ProgramHandle.remove() outside add() fails in package dispose().
  expect(await rejects(owner.programs.get("broken")!.remove())).toBe(disposeFailure)
  // New roots through the borrowed service reject synchronously.
  expect(() => service.reserveRoot({})).toThrow(ProgramRollbackError)
  // The page refuses the pre-latch reservation at admission: it settles to start-failed.
  await processOwner.deliver()
  await service.admitted(reservedPid)
  expect(root.outcome(reservedPid)).toMatchObject({ kind: "start-failed" })
  // A spawn after the latch is refused the same way.
  const latePid = await root.publish("/bin/cat")
  await service.admitted(latePid)
  expect(root.outcome(latePid)).toMatchObject({ kind: "start-failed" })
  expect(reports).toEqual([expect.any(ProgramRollbackError), expect.any(ProgramRollbackError)])
  // Already-running work can still be killed, waited, and disposed.
  supervisor.kill(livePid, 9)
  expect(await supervisor.waitForExit(root.pid, livePid)).toMatchObject({
    kind: "signaled",
    code: 9,
  })
  expect(await rejects(owner.dispose())).toBeInstanceOf(AggregateError)
  runtime = undefined
})

test("S8: multi-member add rollback failure throws ProgramRollbackError and fences supervisor", async () => {
  const cleanupError = new Error("member 1 dispose failed")
  const pkg1 = defineProgramPackage({
    name: "first-member",
    programs: [{ path: "/usr/bin/first-member", source: async () => wasiCat() }],
    dispose: async () => {
      throw cleanupError
    },
  })
  const pkg2 = defineProgramPackage({
    name: "second-member",
    programs: [{ path: "/usr/bin/second-member", source: async () => wasiCat() }],
  })
  const reports: unknown[] = []
  const host = reportingHost(reports)
  const processOwner = inProcessOwner()
  const owner = create({ processHost: host.processHost, workers: ownerWorkers(processOwner) })
  await owner.filesystem.writeFile("/usr/bin/second-member", "foreign")
  const service = await owner.processes()
  const root = await pageRoot(owner)
  // The owner reserves a child before the rollback latches; the page admits it only after.
  processOwner.hold()
  const reservedPid = await root.publish("/usr/bin/first-member")
  const failure = await rejects(owner.programs.onDemand(pkg1, pkg2))
  expect(failure).toBeInstanceOf(ProgramRollbackError)
  await processOwner.deliver()
  await service.admitted(reservedPid)
  expect(root.outcome(reservedPid)).toMatchObject({ kind: "start-failed" })
  const latePid = await root.publish("/usr/bin/first-member")
  await service.admitted(latePid)
  expect(root.outcome(latePid)).toMatchObject({ kind: "start-failed" })
  expect(reports).toEqual([expect.any(ProgramRollbackError), expect.any(ProgramRollbackError)])
  expect(await rejects(owner.dispose())).toBeInstanceOf(AggregateError)
  runtime = undefined
})

test("S8: failed activity.fence preserves installed leases and skips package dispose", () => {
  // Failed physical stop intentionally retains page ownership; isolate in a fresh child process.
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./fixtures/program-fence-failure-control.ts", import.meta.url))],
    { encoding: "utf8", timeout: CHILD_LIMIT_MS },
  )
  expect(result.status).toBe(0)
})

test("S8: prepareOperationDiagnostics failure joins broker cleanup and leaves activation retryable", async () => {
  const diagError = new Error("diagnostics unavailable")
  let attempts = 0
  let disposedBrokers = 0
  const owner = create({
    observeOperations: true,
    processHost: async (hostOptions) => {
      const { BrowserProcessBroker } = await import("../browser/process-broker.js")
      const broker = new BrowserProcessBroker(hostOptions)
      const originalDispose = broker.dispose.bind(broker)
      broker.dispose = () => {
        disposedBrokers++
        return originalDispose()
      }
      if (++attempts === 1) {
        broker.prepareOperationDiagnostics = async () => {
          throw diagError
        }
      }
      return broker
    },
  })
  expect(await rejects(owner.processes())).toBe(diagError)
  expect(disposedBrokers).toBe(1)
  // Clearing activation on clean broker disposal lets a subsequent activation succeed.
  const service = await owner.processes()
  expect(service).toBeDefined()
  expect(attempts).toBe(2)
})

test("SC9: linear O(N) families, aggregates, bare-name precedence, conflicts, and single owner dispose", async () => {
  const familyDisposals: Record<string, number> = {}
  const makeFamily = (name: string, count: number, prefix: string) => {
    familyDisposals[name] = 0
    const programs = Array.from({ length: count }, (_, index) => ({
      path: `${prefix}/${name}-${index}`,
      aliases: index === 0 ? [`/sbin/${name}-alias`] : undefined,
      source: async () => wasiCat(),
    }))
    return defineProgramPackage({
      name,
      programs,
      dispose: async () => {
        familyDisposals[name]!++
      },
    })
  }
  const owner = create()
  const fam10 = makeFamily("fam10", 10, "/opt/f10")
  const fam100 = makeFamily("fam100", 100, "/opt/f100")
  const fam500 = makeFamily("fam500", 500, "/opt/f500")
  const aggregate = defineProgramPackage({
    name: "all-families",
    programs: fam10.programs.concat(fam100.programs, fam500.programs),
    packages: [fam10, fam100, fam500],
  })
  await owner.programs.onDemand(fam10.pick("fam10-0"), fam10.pick("fam10-0"))
  expect(owner.programs.status()).toHaveLength(1)
  await owner.programs.onDemand(aggregate)
  expect(owner.programs.status()).toHaveLength(610)
  // Idempotent re-picks do not duplicate members or call dispose.
  await owner.programs.onDemand(fam500.pick("fam500-0", "fam500-499"))
  expect(owner.programs.status()).toHaveLength(610)
  // Bare-name registration-order precedence across distinct canonical paths sharing a bare name.
  let fooDisposals = 0
  const localFoo = defineProgramPackage({
    name: "local-foo",
    programs: [
      { path: "/usr/local/bin/foo", aliases: ["/sbin/foo-alt"], source: async () => wasiCat() },
    ],
    dispose: async () => {
      fooDisposals++
    },
  })
  const usrFoo = defineProgramPackage({
    name: "usr-foo",
    programs: [{ path: "/usr/bin/foo", source: async () => wasiCat() }],
  })
  await owner.programs.onDemand(localFoo)
  await owner.programs.onDemand(usrFoo)
  expect(owner.programs.get("/usr/bin/foo")?.path).toBe("/usr/bin/foo")
  expect(owner.programs.get("foo")?.path).toBe("/usr/local/bin/foo")
  expect(owner.programs.get("/sbin/foo-alt")?.path).toBe("/usr/local/bin/foo")
  // Staged and installed alias conflicts reject cleanly.
  const aliasConflict = defineProgramPackage({
    name: "alias-conflict",
    programs: [
      { path: "/usr/bin/unique-a", aliases: ["/sbin/foo-alt"], source: async () => wasiCat() },
    ],
  })
  expect(await rejects(owner.programs.onDemand(aliasConflict))).toBeInstanceOf(ProgramConflictError)
  // Removing first-registered /usr/local/bin/foo disposes its owner once and promotes /usr/bin/foo.
  await owner.programs.get("/usr/local/bin/foo")!.remove()
  expect(fooDisposals).toBe(1)
  expect(owner.programs.get("foo")?.path).toBe("/usr/bin/foo")
  // Removing all members of fam10 calls fam10.dispose() exactly once after the last member.
  for (let i = 0; i < 9; i++) {
    await owner.programs.get(`fam10-${i}`)!.remove()
    expect(familyDisposals.fam10).toBe(0)
  }
  await owner.programs.get("fam10-9")!.remove()
  expect(familyDisposals.fam10).toBe(1)
})

test("S8: pre-latch reserved root survives lazy supervisor activation for kill and wait while new admissions fail", async () => {
  const disposeError = new Error("late disposer failure")
  const owner = create()
  const pkg = defineProgramPackage({
    name: "lazy-root-pkg",
    programs: [{ path: "/bin/lazy-app", source: async () => wasiCat() }],
    dispose: async () => {
      throw disposeError
    },
  })
  await owner.programs.onDemand(pkg)

  // Activate the broker and reserve roots BEFORE lazy supervisor activation (ready()).
  const service = await owner.processes()
  const waitPid = service.reserveRoot({})
  const reapPid = service.reserveRoot({})

  // Trip the dirty latch with a failing package disposer.
  expect(await rejects(owner.programs.get("/bin/lazy-app")!.remove())).toBe(disposeError)

  // Lazy supervisor activation still attaches already-admitted roots cleanly.
  const supervisor = await service.ready()
  expect(supervisor.get(waitPid)).toBeDefined()
  expect(supervisor.get(reapPid)).toBeDefined()

  // Existing pre-latch roots support kill, waitForExit, wait, and reap after the dirty latch.
  const waiting = supervisor.waitForExit(0, waitPid)
  supervisor.kill(waitPid, 9)
  expect(await waiting).toMatchObject({ kind: "signaled", code: 9 })
  expect(supervisor.wait(0, waitPid)).toMatchObject({ kind: "signaled", code: 9 })
  supervisor.kill(reapPid, 9)
  expect(supervisor.reap(0, reapPid)).toMatchObject({ kind: "signaled", code: 9 })

  // New root reservations and direct supervisor roots fail closed with ProgramRollbackError.
  expect(() => service.reserveRoot({})).toThrow(ProgramRollbackError)
  expect(() => supervisor.createRoot({})).toThrow(ProgramRollbackError)

  expect(await rejects(owner.dispose())).toBeInstanceOf(AggregateError)
  runtime = undefined
})

test("S8: public runtime.spawn throws synchronously after dirty rollback on an active broker", async () => {
  const disposeError = new Error("spawn sync latch failure")
  const owner = create()
  const pkg = defineProgramPackage({
    name: "sync-spawn-pkg",
    programs: [{ path: "/bin/sync-app", source: async () => wasiCat() }],
    dispose: async () => {
      throw disposeError
    },
  })
  await owner.programs.onDemand(pkg)
  const service = await owner.processes()
  await service.ready()

  expect(await rejects(owner.programs.get("/bin/sync-app")!.remove())).toBe(disposeError)

  // Must throw synchronously at entry without returning a handle.
  expect(() => owner.spawn("/bin/sync-app")).toThrow(ProgramRollbackError)

  expect(await rejects(owner.dispose())).toBeInstanceOf(AggregateError)
  runtime = undefined
})

test("SC9: shared bare names register and retire in linear O(1)-bucket work while preserving order", async () => {
  const originalIncludes = Array.prototype.includes
  const originalIndexOf = Array.prototype.indexOf
  const originalSetValues = Set.prototype.values
  for (const count of [10, 100, 500]) {
    const owner = create()
    const programs = Array.from({ length: count }, (_, index) => ({
      path: `/opt/tool-${index}/bin/tool`,
      source: async () => wasiCat(),
    }))
    const pkg = defineProgramPackage({ name: `shared-bare-${count}`, programs })

    let linearScans = 0
    Array.prototype.includes = function (...args: Parameters<typeof originalIncludes>) {
      if (this.length > 8) linearScans++
      return originalIncludes.apply(this, args)
    }
    Array.prototype.indexOf = function (...args: Parameters<typeof originalIndexOf>) {
      if (this.length > 8) linearScans++
      return originalIndexOf.apply(this, args)
    }
    Set.prototype.values = function () {
      if (this.size > 8) linearScans++
      return originalSetValues.call(this)
    }
    try {
      await owner.programs.onDemand(pkg)
      expect(owner.programs.status()).toHaveLength(count)
      expect(owner.programs.get("tool")?.path).toBe("/opt/tool-0/bin/tool")
      expect(owner.programs.get(`/opt/tool-${count - 1}/bin/tool`)?.path).toBe(
        `/opt/tool-${count - 1}/bin/tool`,
      )
      // Remove middle and tail entries, then repeatedly remove head and look up bare name.
      const middle = Math.floor(count / 2)
      await owner.programs.get(`/opt/tool-${middle}/bin/tool`)!.remove()
      await owner.programs.get(`/opt/tool-${count - 1}/bin/tool`)!.remove()
      const headRemovals = Math.min(4, middle)
      for (let i = 0; i < headRemovals; i++) {
        expect(owner.programs.get("tool")?.path).toBe(`/opt/tool-${i}/bin/tool`)
        await owner.programs.get(`/opt/tool-${i}/bin/tool`)!.remove()
      }
      expect(owner.programs.get("tool")?.path).toBe(`/opt/tool-${headRemovals}/bin/tool`)
    } finally {
      Array.prototype.includes = originalIncludes
      Array.prototype.indexOf = originalIndexOf
      Set.prototype.values = originalSetValues
    }
    expect(linearScans).toBe(0)
    await owner.dispose()
  }
})

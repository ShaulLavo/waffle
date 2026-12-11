import { standaloneRuntimeProcess } from "./fixtures/standalone-runtime-process.js"
import { readOutcome, claimOutcome, outcomeWord, serializeOutcome } from "../proc/outcome.js"
import { afterEach, expect, test } from "bun:test"
import { ProcessABI } from "../proc/abi.js"
import { createMockVfsExecutableRegistry } from "./fixtures/vfs-executable-registry.js"
import { ExecutableRegistry } from "../proc/registry.js"

import { TestVfs, createTestVfsPair } from "./vfs-test-fs.js"
import { ProcessError } from "../proc/types.js"
import { ownedSupervisor } from "./support/owned-supervisor.js"
import { FilesystemError } from "../core/filesystem.js"

/** WASI ENOENT, which a loader reports as the explicit ENOENT start failure. */
const FILESYSTEM_ENOENT = 44

const filesystems: TestVfs[] = []
afterEach(() => {
  for (const fs of filesystems.splice(0)) fs.close()
})
function testFilesystem(): TestVfs {
  const fs = new TestVfs()
  filesystems.push(fs)
  return fs
}

const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
const failures = [
  ["ENOENT", 2, 44],
  ["EACCES", 13, 2],
  ["ENOTDIR", 20, 54],
  ["ENOEXEC", 8, 45],
  ["ENOMEM", 12, 48],
  ["EAGAIN", 11, 6],
  ["EIO", 5, 29],
] as const
for (const [error, code, wasi] of failures) {
  test(`${error} stays typed through consuming process and job ABI waits`, async () => {
    const fs = testFilesystem()
    fs.writeFile("/bin/fixture", "")
    const reg = createMockVfsExecutableRegistry({
      lookup: (path) => {
        const result = fs.resolveAbsolute(path)
        if (result.node === undefined) return undefined
        const kind = fs.stat(result.node).kind
        if (kind === "directory") return { kind: "dir" }
        if (kind === "file") return { kind: "file", executable: true }
        return { kind: "other" }
      },
    })
    const registry = reg.registry
    reg.register("/bin/fixture", {
      adapter: "preview1",
      module: () => {
        if (error === "ENOEXEC") return new WebAssembly.Module(new Uint8Array([1, 2, 3]))
        if (error === "ENOMEM") throw new RangeError("allocation failed")
        if (error === "EAGAIN") throw new ProcessError(6, "capacity exhausted")
        throw new Error("loader or host failed")
      },
    })
    let executable = "/bin/fixture"
    if (error === "ENOENT") executable = "/bin/missing"
    else if (error === "ENOTDIR") executable = "/bin/fixture/child"
    else if (error === "EACCES") executable = "/bin"
    const owned = ownedSupervisor({
      registry,
      launch() {
        throw new Error("must not launch")
      },
    })
    const { supervisor, root: shell } = owned
    const memory = new WebAssembly.Memory({ initial: 1 })
    const abi = new ProcessABI({
      processIdentity: supervisor.get(shell)!.processIdentity,
      memory,
      descriptors: supervisor.get(shell)!.image.descriptors,
      fs,
      pid: shell,
      service: supervisor,
      signals: supervisor.get(shell)!,
    })
    try {
      const pid = await owned.spawn({
        executable,
        argv: [],
        env: {},
        cwd: "/",
        job: 0,
        fds: [],
      })
      const job = supervisor.jobOf(pid)
      const expected = { kind: "start-failed", error, code, status: null } as const
      expect(await supervisor.waitForExit(shell, pid)).toEqual(expected)
      // Partial out-of-bounds spans must fault without consuming.
      expect(abi.imports.waitid!(1, pid, 5, 65520)).toBe(-21)
      expect(abi.imports.wait_job!(job, 1, 65532)).toBe(-21)
      expect(abi.imports.start_status!(pid)).toBe(wasi)
      expect(abi.imports.waitid!(1, pid, 5, 64)).toBe(0)
      const view = new DataView(memory.buffer)
      expect([view.getInt32(64, true), view.getInt32(68, true), view.getInt32(72, true)]).toEqual([
        pid,
        1,
        error === "ENOENT" ? 127 : 126,
      ])
      expect(abi.imports.waitid!(1, pid, 5, 64)).toBe(-12)
      expect(abi.imports.wait_job!(job, 0, 96)).toBe(0)
      expect([view.getUint32(96, true), view.getInt32(100, true)]).toEqual([2, wasi])
      expect(abi.imports.wait_job!(job, 1, 96)).toBe(-12)
    } finally {
      owned.dispose()
    }
  })
}

for (const status of [126, 127])
  test(`a program exiting ${status} remains an ordinary exit`, async () => {
    const registry = new ExecutableRegistry()
    registry.register("fixture", { module, adapter: "preview1" })
    const owned = ownedSupervisor({
      registry,
      launch(context) {
        context.exit(status)
        return { terminate() {} }
      },
    })
    const { supervisor, root: shell } = owned
    try {
      const pid = await owned.spawn({
        executable: "fixture",
        argv: [],
        env: {},
        cwd: "/",
        job: 0,
        fds: [],
      })
      expect(await supervisor.waitForExit(shell, pid)).toEqual({
        kind: "exited",
        code: status,
        status,
      })
      const memory = new WebAssembly.Memory({ initial: 1 })
      const abi = new ProcessABI({
        processIdentity: supervisor.get(shell)!.processIdentity,
        memory,
        descriptors: supervisor.get(shell)!.image.descriptors,
        fs: testFilesystem(),
        pid: shell,
        service: supervisor,
        signals: supervisor.get(shell)!,
      })
      const job = supervisor.jobOf(pid)
      expect(abi.imports.waitid!(1, pid, 5, 64)).toBe(0)
      expect(abi.imports.wait_job!(job, 0, 96)).toBe(0)
      const view = new DataView(memory.buffer)
      expect([view.getInt32(68, true), view.getInt32(72, true)]).toEqual([1, status])
      expect([view.getUint32(96, true), view.getInt32(100, true)]).toEqual([0, status])
    } finally {
      owned.dispose()
    }
  })

test("start-failed tag is 3 and rejects unsupported errno values", () => {
  const word = outcomeWord()
  expect(() => claimOutcome(word, { kind: "start-failed", code: 126 })).toThrow(RangeError)
  expect(readOutcome(word)).toBeNull()
  claimOutcome(word, { kind: "start-failed", code: 13 })
  if (!(word instanceof BigInt64Array)) throw new Error("expected a standalone outcome word")
  expect(Atomics.load(word, 0)).toBe((13n << 3n) | 3n)
  expect(readOutcome(word)).toEqual({
    kind: "start-failed",
    code: 13,
    error: "EACCES",
    status: null,
  })
})

test("typed startup failure becomes observable only after descriptor release and the filesystem fence", async () => {
  let release!: () => void
  const fence = new Promise<void>((resolve) => {
    release = resolve
  })
  const events: string[] = []
  // The loader holds the admitted child before its failure, so the test can give its image a
  // descriptor first, as a reservation left unstarted did.
  const loading = Promise.withResolvers<void>()
  const registry = new ExecutableRegistry()
  registry.register("missing", {
    adapter: "fixture",
    module: async () => {
      await loading.promise
      throw new FilesystemError(FILESYSTEM_ENOENT)
    },
  })
  const owned = ownedSupervisor({
    registry,
    launch() {
      throw new Error("must not launch")
    },
    quiesce() {
      events.push("fence")
      return fence
    },
  })
  const { supervisor, root: shell } = owned
  try {
    const pid = await owned.spawn({
      executable: "missing",
      argv: [],
      env: {},
      cwd: "/",
      job: 0,
      fds: [],
    })
    supervisor
      .get(pid)!
      .image.descriptors.open({ kind: "directory", handle: 1 }, 0n, 0n, () =>
        events.push("release"),
      )
    loading.resolve()
    await supervisor.start(pid)
    expect(readOutcome(supervisor.get(pid)!.outcome)).toMatchObject({
      kind: "start-failed",
      error: "ENOENT",
      status: null,
    })
    expect(supervisor.wait(shell, pid)).toBeNull()
    expect(supervisor.jobEmpty(shell, supervisor.jobOf(pid))).toBe(false)
    expect(events).toEqual(["release", "fence"])
    const finished = supervisor.waitForExit(shell, pid)
    release()
    expect(await finished).toEqual({
      kind: "start-failed",
      code: 2,
      error: "ENOENT",
      status: null,
    })
  } finally {
    loading.resolve()
    release()
    await fence
    owned.dispose()
  }
})

test("a generic root retains typed EIO when its first process import fails", async () => {
  const { createWorkerProcessTransport, workerProcessState } =
    await import("../proc/worker-client.js")
  const { failFirstWorkerImport } = await import("./first-worker-import.js")
  const transport = createWorkerProcessTransport()
  const connection = createTestVfsPair()
  const state = workerProcessState(transport)
  try {
    const messages: unknown[] = []
    await failFirstWorkerImport(
      {
        controlGrant: { kind: "unbounded" },
        module,
        args: [],
        env: {},
        filesystem: connection.client,
        runtimeProcess: standaloneRuntimeProcess(transport),
        outcome: serializeOutcome(state.signals.outcome),
      },
      (message) => messages.push(message),
    )
    expect(readOutcome(state.signals.outcome)).toEqual({
      kind: "start-failed",
      code: 5,
      error: "EIO",
      status: null,
    })
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "error",
        code: 126,
        message: expect.stringContaining("first worker-client import rejected"),
      }),
    )
  } finally {
    connection.client.port.close()
    connection.server.port.close()
  }
})

test("signals use a tagged signal number rather than a shell status in both waits", async () => {
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module, adapter: "fixture" })
  // The child keeps running until the kill.
  const owned = ownedSupervisor({ registry, launch: () => ({ terminate() {} }) })
  const { supervisor, root: shell } = owned,
    memory = new WebAssembly.Memory({ initial: 1 })
  const abi = new ProcessABI({
    processIdentity: supervisor.get(shell)!.processIdentity,
    memory,
    descriptors: supervisor.get(shell)!.image.descriptors,
    fs: testFilesystem(),
    pid: shell,
    service: supervisor,
    signals: supervisor.get(shell)!,
  })
  try {
    const pid = await owned.spawn({
      executable: "fixture",
      argv: [],
      env: {},
      cwd: "/",
      job: 0,
      fds: [],
    })
    const job = supervisor.jobOf(pid)
    supervisor.kill(pid, 9)
    // The kill's result publishes once the child's physical stop settles.
    await supervisor.waitForExit(shell, pid)
    expect(abi.imports.waitid!(1, pid, 5, 64)).toBe(0)
    expect(abi.imports.wait_job!(job, 0, 96)).toBe(0)
    const view = new DataView(memory.buffer)
    expect([view.getInt32(68, true), view.getInt32(72, true)]).toEqual([2, 9])
    expect([view.getUint32(96, true), view.getInt32(100, true)]).toEqual([1, 9])
  } finally {
    owned.dispose()
  }
})

for (const [errno, name, code] of [
  [44, "ENOENT", 2],
  [2, "EACCES", 13],
  [54, "ENOTDIR", 20],
] as const) {
  test(`loader filesystem errno ${errno} retains explicit ${name}`, async () => {
    const { FilesystemError } = await import("../core/filesystem.js")
    const registry = new ExecutableRegistry()
    registry.register("fixture", {
      adapter: "fixture",
      module() {
        throw new FilesystemError(errno)
      },
    })
    const owned = ownedSupervisor({
      registry,
      launch() {
        throw new Error("must not launch")
      },
    })
    const { supervisor, root: shell } = owned
    try {
      const pid = await owned.spawn({
        executable: "fixture",
        argv: [],
        env: {},
        cwd: "/",
        job: 0,
        fds: [],
      })
      expect(await supervisor.waitForExit(shell, pid)).toEqual({
        kind: "start-failed",
        error: name,
        code,
        status: null,
      })
    } finally {
      owned.dispose()
    }
  })
}

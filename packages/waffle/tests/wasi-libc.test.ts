import { detachKernelDescriptors } from "./fixtures/kernel-less-filesystem.js"
import { standaloneRuntimeProcess } from "./fixtures/standalone-runtime-process.js"
import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { createRuntime } from "../runtime.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { Wasi } from "../core/wasi.ts"
import { installLibcProfile } from "../core/wasi/libc-profile.ts"
import { RIGHTS_SET_MODE } from "../core/rights.ts"
import { DescriptorTable, type Stream } from "../core/descriptors.ts"
import {
  connectTestVfsIdentity,
  createTestVfsIdentity,
  createTestVfsPair as createFilesystemConnection,
  TestVfs as MemFS,
} from "./vfs-test-fs.js"
import { bootstrap, type RuntimeWorkerMessage } from "../browser/worker.ts"
import { revokeVfsIdentity, VfsRuntimeClient } from "../vfs/runtime-bridge.js"
import { createWorkerProcessTransport } from "../proc/worker-client.ts"
import { ProcessABI } from "../proc/abi.ts"
import { ProcessSupervisor } from "../proc/supervisor.ts"
import { ExecutableRegistry } from "../proc/registry.ts"
import { pipeWriteRights } from "./fixtures/pipe-filestat-guest.ts"
import { runCommandCwdIntegration } from "./fixtures/command-cwd-integration.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { MAX_OPEN_FDS_PER_PROCESS } from "../vfs/kernel/slot-table.js"

useGlobalWorkerRestore(afterEach)

const VFS_BACKEND_KINDS = ["tmpfs", "diskfs"] as const

const fixtures = process.env.WAFFLE_LIBC_FIXTURES
const all = (1n << 29n) - 1n
const decoder = new TextDecoder()
/** The highest number a process can hold: one numbering puts a guest fd in the kernel's own table. */
const HIGHEST_FD = MAX_OPEN_FDS_PER_PROCESS - 1
const layouts = [[], [3], [3, 4, 5, 6, 7, 8, 9], [5], [3, 10, 11, 12], [3, HIGHEST_FD]]
async function guest(flavor: "patched" | "stock", start = false): Promise<WebAssembly.Module> {
  return new WebAssembly.Module(
    await Bun.file(join(fixtures!, `${flavor}${start ? "-start" : ""}.wasm`)).arrayBuffer(),
  )
}
/** The libc fixture preopens /tmp; the shared test root starts empty, so seed it per case. */
function createTmpDirectory(fs: VfsRuntimeClient): void {
  const root = fs.preopen("/")
  const resolved = fs.resolve(root, "tmp", false)
  if (typeof resolved === "number") throw new Error(`resolve /tmp failed: ${resolved}`)
  const created = fs.create(resolved, "directory", false)
  if (typeof created !== "number") throw new Error(`mkdir /tmp failed: ${created.error}`)
  fs.release(created)
}
function sink(output: string[]): Stream {
  return {
    kind: "pipe",
    read: () => 0,
    write(chunks) {
      for (const chunk of chunks) output.push(decoder.decode(chunk))
      return chunks.reduce((n, chunk) => n + chunk.length, 0)
    },
    readiness: () => ({ readable: true, writable: true, hangup: false }),
  }
}

function readPipeToEnd(stream: Stream): string {
  const output = new Uint8Array(32)
  let text = ""
  for (;;) {
    const length = stream.read([output])
    if (length === 0) return text
    text += decoder.decode(output.subarray(0, length))
  }
}

describe.skipIf(!fixtures)("real wasi-sdk 34 libc preopen discovery (bun run test:libc)", () => {
  for (const start of [false, true])
    for (const reserved of layouts)
      test(`patched libc layout ${reserved.join(",") || "ordinary"}, start=${start}`, async () => {
        const fs = new MemFS()
        fs.writeFile("/fixture", "fixture")
        const output: string[] = [],
          probes: number[] = []
        let retained = 0,
          created = 0,
          released = 0
        const origRetain = fs.retain.bind(fs)
        const origRelease = fs.release.bind(fs)
        fs.retain = (handle, intent) => {
          const owned = origRetain(handle, intent)
          retained++
          return owned
        }
        fs.release = (handle) => {
          origRelease(handle)
          released++
        }
        // Stdio and inherited streams get endpoint slots, installed fresh or duplicated from a
        // sibling binding of the same description. Each owns a handle only its close releases,
        // like a handle path_open creates.
        const control = fs.descriptorControl!
        const installEndpoint = control.installEndpoint.bind(control)
        const dupHandle = control.dupHandle.bind(control)
        control.installEndpoint = (...args) => {
          const binding = installEndpoint(...args)
          if (typeof binding !== "number") created++
          return binding
        }
        control.dupHandle = (handle, cloexec, options) => {
          const binding = dupHandle(handle, cloexec, options)
          if (typeof binding !== "number") created++
          return binding
        }
        // A copy placed at an inherited stream's exact number is a duplicate too; a move is not.
        const placeHandle = control.placeHandle.bind(control)
        control.placeHandle = (handle, target, options) => {
          const binding = placeHandle(handle, target, options)
          if (typeof binding !== "number" && !options.move) created++
          return binding
        }
        // Bulk closes (dispose, the exec sweep) release their handles in one batch.
        const releaseHandles = control.releaseHandles.bind(control)
        control.releaseHandles = (handles) => {
          releaseHandles(handles)
          released += handles.length
        }
        const memory = new WebAssembly.Memory({ initial: 4, maximum: 256 })
        const wasi = new Wasi({
          args: ["fixture"],
          env: {},
          fs,
          preopens: { "/": "/", "/tmp": "/tmp" },
          reservedFds: reserved,
          namespaces: { env: { memory } },
          stdout() {},
          stderr() {},
          sleep() {},
          trace(line) {
            const match = /^fd_prestat_get\((\d+),/.exec(line)
            if (match) probes.push(Number(match[1]))
          },
        })
        const parents = new DescriptorTable()
        try {
          const fd = parents.open(sink(output), all, 123n)
          for (const target of reserved) wasi.descriptors.inherit(target, parents.get(fd)!)
          parents.close(fd) // The child must own its pin before the parent closes.
          let root = 3
          while (reserved.includes(root)) root++
          const rootEntry = wasi.descriptors.get(root)!
          expect(rootEntry.preopen).toBe("/")
          expect(rootEntry.rightsBase).toBe(all | RIGHTS_SET_MODE)
          expect(rootEntry.rightsInheriting).toBe(all | RIGHTS_SET_MODE)
          expect(released).toBe(0)
          const module = await guest("patched", start)
          const instance = new WebAssembly.Instance(module, wasi.imports(module))
          expect(wasi.start(instance)).toBe(0)
          expect(output.join("")).toBe(reserved.includes(3) ? "early\nmain\n" : "")
          expect(Math.max(...probes)).toBeLessThanOrEqual(12)
          expect(probes).not.toContain(HIGHEST_FD)
          expect(rootEntry.description.references).toBe(1)
          expect(wasi.descriptors.get(root)).toBe(rootEntry)
          expect(created).toBe(3 + reserved.length) // Stdio, then each inherited stream.
          // Only the two preopen retains remain; every stream handle is still open.
          expect(retained - released).toBe(2)
        } finally {
          parents.dispose()
          wasi.descriptors.dispose()
        }
        expect(retained + created).toBe(released)
      })

  for (const start of [false, true])
    test(`libc fstat accepts an ABI-created inherited pipe, start=${start}`, async () => {
      const fs = new MemFS()
      fs.writeFile("/fixture", "fixture")
      const parents = new DescriptorTable()
      const supervisor = new ProcessSupervisor({
        registry: new ExecutableRegistry(),
        launch() {
          throw new Error("not started")
        },
      })
      const wasi = new Wasi({
        args: ["fixture"],
        env: {},
        fs,
        preopens: { "/": "/" },
        reservedFds: [3],
        namespaces: { env: { memory: new WebAssembly.Memory({ initial: 4, maximum: 256 }) } },
        stdout() {},
        stderr() {},
        sleep() {},
      })
      try {
        const memory = new WebAssembly.Memory({ initial: 1 })
        const pid = supervisor.createRoot({ descriptors: parents })
        const abi = new ProcessABI({
          processIdentity: supervisor.get(pid)!.processIdentity,
          memory,
          descriptors: parents,
          fs,
          pid,
          service: supervisor,
          signals: supervisor.get(pid)!,
        })
        expect(abi.imports.pipe!(32)).toBe(0)
        const view = new DataView(memory.buffer)
        const reader = view.getUint32(32, true),
          writer = view.getUint32(36, true)
        wasi.descriptors.inherit(3, parents.get(writer)!)
        parents.close(writer)
        const module = await guest("patched", start)
        const instance = new WebAssembly.Instance(module, wasi.imports(module))
        expect(wasi.start(instance)).toBe(0)
        expect(wasi.descriptors.get(3)!.rightsBase).toBe(pipeWriteRights)
        expect(wasi.descriptors.get(3)!.rightsInheriting).toBe(0n)
        wasi.descriptors.close(3)
        expect(readPipeToEnd(parents.get(reader)!.resource as Stream)).toBe("early\nmain\n")
      } finally {
        wasi.descriptors.dispose()
        supervisor.dispose()
        parents.dispose()
      }
    })

  test("unchanged third-party libc works ordinarily but cannot discover root behind inherited fd3", async () => {
    for (const reserved of [[], [3]]) {
      const fs = new MemFS()
      fs.writeFile("/fixture", "fixture")
      const wasi = new Wasi({
        args: ["fixture"],
        env: {},
        fs,
        preopens: { "/": "/" },
        reservedFds: reserved,
        stdout() {},
        stderr() {},
        sleep() {},
      })
      try {
        if (reserved.length) wasi.descriptors.openAt(3, sink([]), all, all)
        const module = await guest("stock")
        const instance = new WebAssembly.Instance(module, wasi.imports(module))
        expect(wasi.start(instance)).toBe(reserved.length ? 41 : 0)
      } finally {
        wasi.descriptors.dispose()
      }
    }
  })

  test("libc propagates real fdstat errors instead of treating them as gaps", async () => {
    const wasi = new Wasi({
      args: ["fixture"],
      env: {},
      fs: new MemFS(),
      preopens: { "/": "/" },
      reservedFds: [3],
      stdout() {},
      stderr() {},
      sleep() {},
    })
    try {
      const module = await guest("patched")
      const imports = wasi.imports(module)
      imports.wasi_snapshot_preview1!.fd_fdstat_get = () => 29 // EIO, not BADF.
      expect(wasi.start(new WebAssembly.Instance(module, imports))).toBe(71)
    } finally {
      wasi.descriptors.dispose()
    }
  })

  test("generic worker installs exact inherited fd3 and preserves root before a real Wasm start section", async () => {
    const fs = new MemFS()
    fs.writeFile("/fixture", "fixture")
    const connection = createFilesystemConnection(),
      runtimeProcess = createWorkerProcessTransport()
    runtimeProcess.resources.push({ kind: "web-terminal", target: 1 })
    runtimeProcess.bindings.push({ fd: 3, reference: 0, rightsBase: all, rightsInheriting: 123n })
    const messages: RuntimeWorkerMessage[] = [],
      output: string[] = []
    let retained = 0,
      released = 0
    try {
      await bootstrap(
        {
          controlGrant: { kind: "unbounded" },
          module: await guest("patched", true),
          args: ["fixture"],
          env: {},
          filesystem: connection.client,
          runtimeProcess: standaloneRuntimeProcess(runtimeProcess),
        },
        {
          setup({ fs: client }) {
            // The grafted calls run on this MemFS; no kernel serves the connection's own lane.
            detachKernelDescriptors(client)
            for (const name of ["preopen", "resolve", "stat", "read", "write", "resize"] as const)
              Object.assign(client, { [name]: fs[name].bind(fs) })
            const origRetain = fs.retain.bind(fs)
            const origRelease = fs.release.bind(fs)
            client.retain = (handle, intent) => {
              const owned = origRetain(handle, intent)
              retained++
              return owned
            }
            client.release = (handle) => {
              origRelease(handle)
              released++
            }
          },
          namespaces: () => ({
            env: { memory: new WebAssembly.Memory({ initial: 4, maximum: 256 }) },
          }),
          beforeBindings({ wasi }) {
            expect(wasi.descriptors.get(4)?.preopen).toBe("/")
            expect(released).toBe(0)
          },
          instantiated({ wasi }) {
            expect(output.join("")).toBe("early\n")
            expect(wasi.descriptors.get(3)?.rightsInheriting).toBe(123n)
            expect(wasi.descriptors.get(3)?.preopen).toBeUndefined()
            expect(wasi.descriptors.get(4)?.preopen).toBe("/")
            expect(retained - released).toBe(1)
          },
          run: (_context, exited) => exited ?? 0,
        },
        {
          crossOriginIsolated: true,
          postMessage(message) {
            messages.push(message)
            if (message.type === "stdout") output.push(new TextDecoder().decode(message.data))
          },
        },
      )
      expect(
        messages.filter((message) => message.type === "exit" || message.type === "error"),
      ).toMatchObject([{ type: "exit", code: 0 }])
      expect(output.join("")).toBe("early\nmain\n")
      expect(retained).toBe(released)
    } finally {
      connection.client.port.close()
      connection.server.port.close()
    }
  })

  for (const kind of VFS_BACKEND_KINDS) {
    test(`patched libc reads /fixture and writes inherited fd3 across ${kind}`, async () => {
      const rootId = createTestVfsIdentity()
      const seedConn = connectTestVfsIdentity(rootId, kind)
      const seedClient = new VfsRuntimeClient(seedConn.client)
      try {
        seedClient.writeFile("/fixture", new TextEncoder().encode("fixture"))
        createTmpDirectory(seedClient)
        const module = await guest("patched", true)
        const childConn = connectTestVfsIdentity(createTestVfsIdentity(rootId), kind)
        const worker = new Worker(new URL("./fixtures/wasi-libc-worker.ts", import.meta.url).href)
        try {
          const result = await new Promise<{ exit?: number; output?: string; error?: string }>(
            (resolve, reject) => {
              worker.onmessage = ({ data }) => resolve(data)
              worker.onerror = (event) => reject(new Error(event.message || "libc worker error"))
              worker.postMessage({ connection: childConn.client, module }, [childConn.client.port])
            },
          )
          if (result.error) throw new Error(result.error)
          expect(result).toEqual({ exit: 0, output: "early\nmain\n" })
        } finally {
          worker.terminate()
          revokeVfsIdentity(childConn.client)
          childConn.dispose()
        }
      } finally {
        seedClient.dispose()
        seedConn.dispose()
      }
    })
  }
})

interface CommandCwdGuestSpec {
  readonly label: string
  readonly file: string
}

interface CommandCwdMatrixRow extends CommandCwdGuestSpec {
  readonly pwdName: string
  readonly env: Readonly<Record<string, string>>
  readonly expectedPwd: string
}

const commandCwdGuests: readonly CommandCwdGuestSpec[] = [
  { label: "C", file: "command-cwd-c.wasm" },
  { label: "C (optimized)", file: "command-cwd-c-opt.wasm" },
  { label: "Rust", file: "command-cwd-rust.wasm" },
  { label: "Rust (optimized)", file: "command-cwd-rust-opt.wasm" },
]

const commandCwdPwdVariants: readonly {
  readonly pwdName: string
  readonly env: Readonly<Record<string, string>>
  readonly expectedPwd: string
}[] = [
  { pwdName: "absent PWD", env: {}, expectedPwd: "<unset>" },
  { pwdName: "forged PWD", env: { PWD: "/forged" }, expectedPwd: "/forged" },
]

const commandCwdMatrix: readonly CommandCwdMatrixRow[] = commandCwdGuests.flatMap((guestSpec) =>
  commandCwdPwdVariants.map((variant) => ({ ...guestSpec, ...variant })),
)

const invalidCwdResponses: readonly {
  readonly label: string
  readonly handler: (mem: WebAssembly.Memory, ptr: number, cap: number) => number
}[] = [
  { label: "negative errno", handler: () => -71 },
  {
    label: "relative path",
    handler: (mem, ptr, cap) => {
      const payload = new TextEncoder().encode("relative")
      if (cap >= payload.length) new Uint8Array(mem.buffer, ptr, payload.length).set(payload)
      return payload.length
    },
  },
  {
    label: "invalid UTF-8",
    handler: (mem, ptr, cap) => {
      const payload = Uint8Array.of(0x2f, 0xff, 0xfe)
      if (cap >= payload.length) new Uint8Array(mem.buffer, ptr, payload.length).set(payload)
      return payload.length
    },
  },
]

async function loadLibcFixtureBytes(file: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await Bun.file(join(fixtures!, file)).arrayBuffer())
}

test.skipIf(!fixtures)(
  "the default launcher passes an open FIFO to a child's stdin through EOF",
  async () => {
    const path = "/bin/libc-pipe-fstat"
    const runtime = createRuntime({ filesystem: { storage: "memory" } })
    try {
      await installPrograms(runtime, [
        defineProgramPackage({
          name: "fifo-stdin",
          programs: [{ path, source: () => loadLibcFixtureBytes("libc-pipe-fstat.wasm") }],
        }),
      ])
      const result = await runtime.run(path, [], { deadlineMs: 30_000 })
      const expected = await Bun.file(
        join(import.meta.dir, "fixtures/libc-pipe-fstat.expected"),
      ).text()
      expect(decoder.decode(result.stderr.bytes)).toBe("")
      expect(decoder.decode(result.stdout.bytes)).toBe(expected)
      expect(result.exit).toEqual({ kind: "exited", code: 0, status: 0 })
    } finally {
      await runtime.dispose()
    }
  },
  60_000,
)

function unexpectedSignalCall(): never {
  throw new Error("startup reached a signal call")
}

function runBadCwdStartupCase(
  module: WebAssembly.Module,
  handler: (mem: WebAssembly.Memory, ptr: number, cap: number) => number,
): { exit: number; stdout: string } {
  const stdout: string[] = []
  let instanceMemory: WebAssembly.Memory | undefined
  const wasi = new Wasi({
    args: ["command-cwd"],
    env: {},
    fs: new MemFS(),
    preopens: { "/": "/" },
    namespaces: {
      runtime_proc: {
        cwd: (ptr: number, cap: number) => handler(instanceMemory!, ptr >>> 0, cap >>> 0),
        // A Waffle command links abort's signal calls; startup exits before any can run.
        signal: unexpectedSignalCall,
        signal_mask: unexpectedSignalCall,
      },
    },
    stdout(chunk) {
      stdout.push(decoder.decode(chunk))
    },
    stderr() {},
    sleep() {},
  })
  try {
    if (wasi.needsFilesystemExtension(module)) installLibcProfile(wasi)
    const instance = new WebAssembly.Instance(module, wasi.imports(module))
    instanceMemory = instance.exports.memory as WebAssembly.Memory
    return { exit: wasi.start(instance), stdout: stdout.join("") }
  } finally {
    wasi.descriptors.dispose()
  }
}

/** Files a run renames relative to its working directory, seeded as `<step>-from.txt`. */
const renameSteps = ["ctor", "main"] as const

function renameSeeds(directory: string, steps: readonly string[] = renameSteps) {
  return Object.fromEntries(steps.map((step) => [`${directory}/${step}-from.txt`, step]))
}

function renamePaths(directory: string, steps: readonly string[] = renameSteps): string[] {
  return steps.flatMap((step) => [`${directory}/${step}-from.txt`, `${directory}/${step}-to.txt`])
}

/** Every relative rename landed inside `directory` and nowhere else. */
function renamedIn(directory: string, steps: readonly string[] = renameSteps) {
  return Object.fromEntries(
    steps.flatMap((step) => [
      [`${directory}/${step}-from.txt`, null],
      [`${directory}/${step}-to.txt`, step],
    ]),
  )
}

function commandReport(cwd: string, rel: string, pwd: string): string {
  return (
    `ctor_cwd=${cwd}\nctor_rel=${rel}\nctor_rename=0\n` +
    `main_cwd=${cwd}\nmain_rel=${rel}\nmain_rename=0\npwd=${pwd}\n`
  )
}

async function assertSpawnCwdCase(row: CommandCwdMatrixRow): Promise<void> {
  const run = await runCommandCwdIntegration({
    mode: "spawn",
    guestBytes: await loadLibcFixtureBytes(row.file),
    cwd: "/work/深",
    env: row.env,
    files: {
      "/rel.txt": "root-decoy",
      "/forged/rel.txt": "forged-decoy",
      "/work/深/rel.txt": "deep-spawn",
      ...renameSeeds("/work/深"),
    },
    readBack: renamePaths("/work/深"),
  })
  expect(run.errors).toEqual([])
  expect(run.result).toMatchObject({ kind: "exited", code: 0 })
  expect(run.output).toBe(commandReport("/work/深", "deep-spawn", row.expectedPwd))
  expect(run.files).toEqual(renamedIn("/work/深"))
}

async function assertExecCwdCase(row: CommandCwdMatrixRow): Promise<void> {
  const run = await runCommandCwdIntegration({
    mode: "exec",
    guestBytes: await loadLibcFixtureBytes(row.file),
    cwd: "/next",
    env: row.env,
    files: {
      "/rel.txt": "root-decoy",
      "/forged/rel.txt": "forged-decoy",
      "/next/rel.txt": "after-exec",
      ...renameSeeds("/next"),
    },
    readBack: renamePaths("/next"),
  })
  expect(run.errors).toEqual([])
  expect(run.result).toMatchObject({ kind: "exited", code: 0 })
  expect(run.output).toBe(commandReport("/next", "after-exec", row.expectedPwd))
  expect(run.files).toEqual(renamedIn("/next"))
}

async function assertStdoutOnlyExecCwdCase(row: CommandCwdMatrixRow): Promise<void> {
  const run = await runCommandCwdIntegration({
    mode: "exec-stdout-only",
    guestBytes: await loadLibcFixtureBytes(row.file),
    cwd: "/next",
    env: row.env,
    args: ["--stdout-only"],
    files: {
      "/fixture": "fixture",
      "/next/rel.txt": "must-stay-unreachable",
      ...renameSeeds("/next"),
    },
    readBack: renamePaths("/next"),
  })
  expect(run.errors).toEqual([])
  expect(run.result).toMatchObject({ kind: "exited", code: 0 })
  expect(run.output).toBe(
    `ctor_cwd=/next\nmain_cwd=/next\npwd=${row.expectedPwd}\nctor_fs_denied=1\nmain_fs_denied=1\n`,
  )
  // A launch without a preopen gains no authority through the cwd operand: nothing moved.
  expect(run.files).toEqual({
    "/next/ctor-from.txt": "ctor",
    "/next/ctor-to.txt": null,
    "/next/main-from.txt": "main",
    "/next/main-to.txt": null,
  })
}

/** The guest renames its own working directory, then opens and renames through it. */
async function assertExecRenamesItsCwd(entry: CommandCwdGuestSpec): Promise<void> {
  const run = await runCommandCwdIntegration({
    mode: "exec",
    guestBytes: await loadLibcFixtureBytes(entry.file),
    cwd: "/next",
    env: {},
    args: ["--rename-cwd", "/next", "/moved"],
    files: {
      "/rel.txt": "root-decoy",
      "/next/rel.txt": "after-exec",
      ...renameSeeds("/next", ["ctor", "main", "moved"]),
    },
    readBack: renamePaths("/moved", ["ctor", "main", "moved"]).concat("/next/rel.txt"),
  })
  expect(run.errors).toEqual([])
  expect(run.result).toMatchObject({ kind: "exited", code: 0 })
  expect(run.output).toBe(
    commandReport("/next", "after-exec", "<unset>") +
      "cwd_rename=0\nmoved_cwd=/moved\nmoved_rel=after-exec\nmoved_rename=0\n",
  )
  expect(run.files).toEqual({
    ...renamedIn("/moved", ["ctor", "main", "moved"]),
    "/next/rel.txt": null,
  })
}

/** The cwd is renamed from outside before the guest starts; constructors resolve through it. */
async function assertSpawnAfterOutsideRename(entry: CommandCwdGuestSpec): Promise<void> {
  const run = await runCommandCwdIntegration({
    mode: "spawn",
    guestBytes: await loadLibcFixtureBytes(entry.file),
    cwd: "/work/深",
    env: {},
    renameBeforeStart: { from: "/work/深", to: "/work/moved" },
    files: {
      "/rel.txt": "root-decoy",
      "/work/深/rel.txt": "deep-spawn",
      ...renameSeeds("/work/深"),
    },
    readBack: renamePaths("/work/moved"),
  })
  expect(run.errors).toEqual([])
  expect(run.result).toMatchObject({ kind: "exited", code: 0 })
  expect(run.output).toBe(commandReport("/work/moved", "deep-spawn", "<unset>"))
  expect(run.files).toEqual(renamedIn("/work/moved"))
}

async function assertInvalidCwdExitsBeforeConstructors(entry: CommandCwdGuestSpec): Promise<void> {
  const module = new WebAssembly.Module(await loadLibcFixtureBytes(entry.file))
  for (const bad of invalidCwdResponses) {
    const result = runBadCwdStartupCase(module, bad.handler)
    expect(result.exit, `${entry.label}: ${bad.label}`).toBe(71)
    expect(result.stdout, `${entry.label}: ${bad.label}`).toBe("")
  }
}

describe.skipIf(!fixtures)(
  "shared wasi-libc Preview 1 command-cwd startup (bun run test:libc)",
  () => {
    for (const row of commandCwdMatrix) {
      test(
        `${row.label} spawn initializes libc cwd before constructors with ${row.pwdName}`,
        () => assertSpawnCwdCase(row),
        20_000,
      )

      test(
        `${row.label} exec initializes libc cwd before constructors with ${row.pwdName}`,
        () => assertExecCwdCase(row),
        20_000,
      )

      test(
        `${row.label} stdout-only exec reads kernel cwd without filesystem capability (${row.pwdName})`,
        () => assertStdoutOnlyExecCwdCase(row),
        20_000,
      )
    }

    for (const entry of commandCwdGuests) {
      test(`${entry.label} startup exits EX_OSERR before constructors on invalid runtime_proc.cwd`, () =>
        assertInvalidCwdExitsBeforeConstructors(entry))

      test(
        `${entry.label} renames its cwd, then opens and renames through it`,
        () => assertExecRenamesItsCwd(entry),
        20_000,
      )

      test(
        `${entry.label} constructors resolve through a cwd renamed before start`,
        () => assertSpawnAfterOutsideRename(entry),
        20_000,
      )
    }

    test("patched reactor does not import runtime_proc.cwd", async () => {
      const module = new WebAssembly.Module(await loadLibcFixtureBytes("reactor-cwd.wasm"))
      const imports = WebAssembly.Module.imports(module)
      expect(imports.some((item) => item.module === "runtime_proc")).toBe(false)
      const wasi = new Wasi({
        args: [],
        env: {},
        fs: new MemFS(),
        preopens: {},
        stdout() {},
        stderr() {},
        sleep() {},
      })
      try {
        const instance = new WebAssembly.Instance(module, wasi.imports(module))
        const initialize = instance.exports._initialize as () => void
        const ping = instance.exports.reactor_ping as () => number
        initialize()
        expect(ping()).toBe(42)
      } finally {
        wasi.descriptors.dispose()
      }
    })
  },
)

import { tmpdir } from "node:os"
import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { Wasi } from "../core/wasi.ts"
import { installLibcProfile } from "../core/wasi/libc-profile.ts"
import { WasmImportModule } from "../memory/wasm-format.js"
import { plainPosixModeLines, portablePosixModeCases } from "./fixtures/posix-modes-expected.js"
import { posixModeMismatches, runPosixModeCases } from "./posix-modes-runtime.js"
import { TestVfs } from "./vfs-test-fs.ts"

// The posix-modes C program, built by `bun run test:libc` against the patched sysroot, without
// Waffle's libc profile, and natively, through real Waffle Workers, a Preview 1 host and Linux.
const fixtures = process.env.WAFFLE_LIBC_FIXTURES
const scratch = process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()
const decoder = new TextDecoder()

async function fixtureModule(file: string): Promise<WebAssembly.Module> {
  return new WebAssembly.Module(await Bun.file(join(fixtures!, file)).arrayBuffer())
}

/** The native build's output for one case, run in a fresh directory under umask 022. */
function runNative(name: string): { status: number | null; lines: string[] } {
  const directory = mkdtempSync(join(scratch, "waffle-posix-modes-"))
  try {
    const result = spawnSync(
      "sh",
      ["-c", 'umask 022 && exec "$0" "$@"', join(fixtures!, "posix-modes-native"), name, directory],
      { encoding: "utf8", timeout: 30_000 },
    )
    return { status: result.status, lines: result.stdout.split("\n").filter(Boolean) }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

type RandomGet = (bytes: Uint8Array) => number

const ENOSYS = 52

/**
 * The fixture's `runtime_proc` imports on a host with no process service: the cwd, and `ENOSYS`
 * from the spawn and exec its spawn cases use, which these runs never reach.
 */
function runtimeProc(
  module: WebAssembly.Module,
  cwd: Uint8Array,
  memory: () => WebAssembly.Memory,
): Record<string, (...args: number[]) => number> {
  const unsupported = (..._args: number[]) => -ENOSYS
  const names = WebAssembly.Module.imports(module).filter(
    (entry) => entry.module === WasmImportModule.RuntimeProc,
  )
  const imports: Record<string, (...args: number[]) => number> = Object.fromEntries(
    names.map((entry) => [entry.name, unsupported]),
  )
  imports.cwd = (ptr: number, capacity: number) => {
    if (capacity >= cwd.length) new Uint8Array(memory().buffer, ptr >>> 0).set(cwd)
    return cwd.length
  }
  return imports
}

/**
 * Runs one case on a Preview 1 host over the real filesystem kernel, with `random_get` scripted
 * when given. Returns the exit code and stdout lines.
 */
function runPreview1(
  fs: TestVfs,
  module: WebAssembly.Module,
  args: readonly string[],
  randomGet?: RandomGet,
  profile: boolean | Record<string, (...args: never[]) => number> = true,
  options?: { readonly preopens?: Record<string, string>; readonly cwd?: string },
): { exit: number; lines: string[] } {
  const stdout: string[] = []
  let memory: WebAssembly.Memory | undefined
  const cwd = new TextEncoder().encode(options?.cwd ?? "/")
  const wasi = new Wasi({
    args: ["posix-modes"].concat(args),
    env: {},
    fs,
    preopens: options?.preopens ?? { "/": "/" },
    namespaces: {
      [WasmImportModule.RuntimeProc]: runtimeProc(module, cwd, () => memory!),
      [WasmImportModule.RuntimeNet]: runtimeNet(module),
    },
    stdout: (chunk) => stdout.push(decoder.decode(chunk)),
    stderr() {},
    sleep() {},
  })
  try {
    // The bootstrap installs the profile for a module that imports it (browser/worker.ts).
    if (wasi.needsFilesystemExtension(module)) installLibcProfile(wasi)
    const imports = wasi.imports(module)
    // A host without the profile answers each of its imports with ENOSYS.
    if (profile === false) {
      for (const name in imports.runtime_fs) imports.runtime_fs[name] = () => ENOSYS
    } else if (typeof profile === "object") {
      Object.assign(imports.runtime_fs!, profile)
    }
    if (randomGet) {
      imports.wasi_snapshot_preview1!.random_get = (ptr: number, length: number) =>
        randomGet(new Uint8Array(memory!.buffer, ptr >>> 0, length >>> 0))
    }
    const instance = new WebAssembly.Instance(module, imports)
    memory = instance.exports.memory as WebAssembly.Memory
    const exit = wasi.start(instance)
    return { exit, lines: stdout.join("").split("\n").filter(Boolean) }
  } finally {
    wasi.descriptors.dispose()
  }
}

/**
 * The fixture's `runtime_net` imports on a host with no socket service: `ENOSYS` from each. Only
 * the `readdir-types` case binds a socket, and it runs on real Waffle Workers and natively.
 */
function runtimeNet(module: WebAssembly.Module): Record<string, () => number> {
  const names = WebAssembly.Module.imports(module).filter(
    (entry) => entry.module === WasmImportModule.RuntimeNet,
  )
  return Object.fromEntries(names.map((entry) => [entry.name, () => ENOSYS]))
}

/** `random_get` filling every byte with `value`; musl names each byte `'A' + (value & 15)`. */
function constantRandom(value: number, calls: { count: number }): RandomGet {
  return (bytes) => {
    calls.count++
    bytes.fill(value)
    return 0
  }
}

describe.skipIf(!fixtures)("shared libc file modes, umask, identity and mkstemp", () => {
  const fs = fixtures ? new TestVfs() : undefined
  afterAll(() => fs?.close())

  /** The host-side modes of DIRECTORY's entries whose names match, by kind. */
  function entryModes(directory: string, names: RegExp): Record<string, number[]> {
    const modes: Record<string, number[]> = { file: [], directory: [] }
    for (const entry of fs!.readdir(fs!.preopen(directory))) {
      if (!names.test(entry.name)) continue
      const stat = fs!.stat(fs!.lookupHandle(`${directory}/${entry.name}`, false)!)
      modes[stat.kind]!.push(stat.mode!)
    }
    return modes
  }

  test("every case prints its expected lines on real Waffle Workers", async () => {
    const source = new Uint8Array(await Bun.file(join(fixtures!, "posix-modes.wasm")).arrayBuffer())
    const preview1 = new URL("../browser/preview1-worker.ts", import.meta.url).href
    const runs = await runPosixModeCases(source, preview1, {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
    })
    expect(posixModeMismatches(runs)).toEqual([])
  }, 120_000)

  test.skipIf(process.platform !== "linux")(
    "the portable cases print the same lines natively on Linux",
    () => {
      for (const [name, expected] of Object.entries(portablePosixModeCases)) {
        const result = runNative(name)
        expect(result.status).toBe(0)
        expect(result.lines).toEqual(Array.from(expected))
      }
    },
  )

  test("a plain link imports only Preview 1 and keeps stock behavior", async () => {
    const module = await fixtureModule("posix-modes-plain.wasm")
    const modules = new Set(WebAssembly.Module.imports(module).map((entry) => entry.module))
    expect(Array.from(modules)).toEqual(["wasi_snapshot_preview1"])
    fs!.mkdirp("/plain")
    fs!.umask(0o022)
    const result = runPreview1(fs!, module, ["plain", "/plain"])
    expect(result).toEqual({ exit: 0, lines: Array.from(plainPosixModeLines) })
    // Preview 1 carries no mode; Waffle's Preview 1 creation is private, so the temporary
    // file and directory still get the modes mkstemp and mkdtemp promise.
    expect(entryModes("/plain", /^plain\.|^plain-dir\./)).toEqual({
      file: [0o600],
      directory: [0o700],
    })
  })

  test.each([
    { mask: 0, file: 0o600, directory: 0o700 },
    { mask: 0o277, file: 0o400, directory: 0o500 },
    { mask: 0o777, file: 0, directory: 0 },
  ])(
    "the profile requests 0600 files and 0700 directories, narrowed by umask %#o",
    async ({ mask, file, directory }) => {
      const module = await fixtureModule("posix-modes.wasm")
      const dir = `/private-${mask.toString(8)}`
      fs!.mkdirp(dir)
      fs!.umask(mask)
      const octal = (mode: number) => mode.toString(8).padStart(4, "0")
      const lines = Array.from(portablePosixModeCases.mkstemp, (line) =>
        line.replace(/ 0600$/, ` ${octal(file)}`).replace(/ 0700$/, ` ${octal(directory)}`),
      )
      const result = runPreview1(fs!, module, ["mkstemp", dir])
      fs!.umask(0o022)
      expect(result).toEqual({ exit: 0, lines })
      expect(entryModes(dir, /^(tmp|os|dir)\./)).toEqual({
        file: [file, file, file, file],
        directory: [directory],
      })
    },
  )

  test("an open hook's ENOSYS is final: mkstemp fails and creates nothing", async () => {
    const module = await fixtureModule("posix-modes.wasm")
    fs!.mkdirp("/hook-enosys")
    const calls = { count: 0 }
    const result = runPreview1(
      fs!,
      module,
      ["mkstemp-once", "/hook-enosys"],
      constantRandom(2, calls),
      false,
    )
    expect(result).toEqual({ exit: 0, lines: ["mkstemp-once -1 ENOSYS once.XXXXXX"] })
    expect(Array.from(fs!.readdir(fs!.preopen("/hook-enosys")), (entry) => entry.name)).toEqual([])
  })

  test("mkstemp retries a name collision and leaves the existing file alone", async () => {
    const module = await fixtureModule("posix-modes.wasm")
    fs!.mkdirp("/collide")
    fs!.writeFile("/collide/once.AAAAAA", "existing")
    const calls = { count: 0 }
    // The first name collides; every later one is BBBBBB.
    const result = runPreview1(fs!, module, ["mkstemp-once", "/collide"], (bytes) =>
      constantRandom(calls.count === 0 ? 0 : 1, calls)(bytes),
    )
    expect(result).toEqual({ exit: 0, lines: ["mkstemp-once once.BBBBBB"] })
    expect(calls.count).toBe(2)
    expect(decoder.decode(fs!.readFile("/collide/once.AAAAAA"))).toBe("existing")
    expect(fs!.stat(fs!.lookupHandle("/collide/once.BBBBBB", true)!).mode).toBe(0o600)
  })

  test("mkstemp fails with EEXIST after 100 colliding names and restores the template", async () => {
    const module = await fixtureModule("posix-modes.wasm")
    fs!.mkdirp("/exhaust")
    fs!.writeFile("/exhaust/once.AAAAAA", "existing")
    const calls = { count: 0 }
    const result = runPreview1(fs!, module, ["mkstemp-once", "/exhaust"], constantRandom(0, calls))
    expect(result).toEqual({ exit: 0, lines: ["mkstemp-once -1 EEXIST once.XXXXXX"] })
    expect(calls.count).toBe(100)
    expect(decoder.decode(fs!.readFile("/exhaust/once.AAAAAA"))).toBe("existing")
  })

  test("mkstemp reports a failed random_get instead of trapping", async () => {
    const module = await fixtureModule("posix-modes.wasm")
    fs!.mkdirp("/random")
    const result = runPreview1(fs!, module, ["mkstemp-once", "/random"], () => 29)
    expect(result).toEqual({ exit: 0, lines: ["mkstemp-once -1 EIO once.XXXXXX"] })
  })

  test("faccessat falls back to Preview 1 only on ENOSYS, never on ENOENT, EACCES, or EROFS", async () => {
    const module = await fixtureModule("posix-modes.wasm")
    fs!.mkdirp("/access-hook")
    fs!.writeFile("/access-hook/target", "ok", 0o644)
    for (const [errno, label] of [
      [2, "-1 EACCES"],
      [44, "-1 ENOENT"],
      [69, "-1 EROFS"],
      [ENOSYS, "0"],
    ] as const) {
      const result = runPreview1(fs!, module, ["access-once", "/access-hook"], undefined, {
        path_access: () => errno,
      })
      expect(result).toEqual({ exit: 0, lines: [`access-once ${label}`] })
    }
  })

  test("scoped preopen without '/' resolves relative open/chdir/getcwd and blocks escape", async () => {
    const module = await fixtureModule("posix-modes.wasm")
    fs!.writeFile("/outside.txt", "secret", 0o644)
    fs!.mkdirp("/scope/sub")
    fs!.writeFile("/scope/note.txt", "scoped", 0o644)
    fs!.writeFile("/scope/sub/leaf.txt", "leaf", 0o644)
    const result = runPreview1(fs!, module, ["scoped-cwd", "/scope"], undefined, true, {
      preopens: { "/scope": "/scope" },
      cwd: "/scope",
    })
    expect(result).toEqual({
      exit: 0,
      lines: [
        "abs-note 6 scoped",
        "rel-note 6 scoped",
        "escape-open 1",
        "scoped-chdir 1",
        "scoped-leaf 4 leaf",
        "escape-chdir 1",
      ],
    })
  })

  test("exported __wasilibc_find_relpath returns a real preopen fd after chdir and rename", async () => {
    const module = await fixtureModule("posix-modes.wasm")
    fs!.mkdirp("/relpath-case")
    fs!.chdir("/")
    try {
      const result = runPreview1(fs!, module, ["find-relpath", "/relpath-case"])
      expect(result).toEqual({
        exit: 0,
        lines: ["find-relpath-fd-nonneg 1", "find-relpath-chmod 0", "find-relpath-mode 0700"],
      })
    } finally {
      fs!.chdir("/")
    }
  })
})

import { buildProcThreads, procThreadsFixture, runProcThreads } from "./libc/proc-threads.ts"
import { tmpdir } from "node:os"
import { WasmImportModule } from "../memory/wasm-format.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { copyFile, mkdir, rename, rm } from "node:fs/promises"
import { join, dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  hasSysrootOutputs,
  stageProgram,
  verifyWasiGuest,
  waffleLibcProfileImports,
  wasiBuildConfiguration,
  wasiSjljCompileFlags,
  wasiSjljLinkFlags,
  wasiSysrootCommand,
} from "../../../tools/program-build-tools.ts"
import { optimizeProgram } from "../../../tools/program-optimize.ts"
import { NODE_HOST_LIBC_OPTION } from "../tests/node-host/cases.ts"
import {
  verifyLinkedInventoryArtifacts,
  verifyWasiCommandStartupInventory,
} from "../../../tools/wasi-command-startup-inventory.ts"
import { rewriteInterrupts } from "../interrupt/rewriter.ts"
import { createRuntime } from "../runtime.ts"
import { KERNEL_FIFO_HOLDER_PID } from "../proc/identity.ts"
import { TestVfs as MemFS } from "../tests/vfs-test-fs.ts"
import { addStartSection } from "../tests/fixtures/wasm-start-section.ts"
import { GuestIO, guestFixture } from "./vfs-guest.ts"
import { verifySpawnStartupObservation } from "../tests/spawn-libc-startup.ts"
import { signalCases } from "../tests/signal-libc-runtime.ts"
import {
  CommandCleanupError,
  confirmsRetirement,
  type OwnedResult,
  runOwned,
  startOwned,
} from "../scripts/owned-command.ts"
import { buildSignalFixtures } from "../tests/signal-libc-tooling.ts"
import { buildSocketFixtures } from "./libc/socket-fixtures.ts"
import { inPublicLoopback, publicLoopbackEnv } from "../tests/public-loopback.ts"
import {
  buildRustSysrootFixtures,
  RUST_CWD_COMMAND_WASM,
  rustSysrootFixtureFiles,
  verifiedRustSysrootFixtures,
  type RustSysrootOptions,
} from "../scripts/build-rust-sysroot-fixtures.ts"
import {
  buildForkFixtures,
  forkCachedArtifacts,
  forkProcFixtures,
  optimizeForkArtifact,
  verifyForkArtifactSet,
  verifyForkFixtures,
  type ForkToolRunner,
} from "../tests/fork-libc-tooling.ts"

const selfPath = fileURLToPath(import.meta.url)
const repo = dirname(dirname(selfPath))
const monorepoRoot = resolve(repo, "../..")
const sdk = process.env.WASI_SDK_PATH ?? "/work/cache/wasi-sdk-34.0-x86_64-linux"
const defaultWasmOpt = resolve(monorepoRoot, ".build/binaryen-version_133/bin/wasm-opt")
const wasmOptExecutable =
  process.env.WASM_OPT ??
  (existsSync(defaultWasmOpt) ? defaultWasmOpt : "/work/cache/wasm-tools/binaryen/bin/wasm-opt")
const scratch = process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()
let root = ""
let temporary = ""
let fixtures = ""
const controller = new AbortController()
let safeToRemove = confirmsRetirement()

interface BoundedState {
  readonly tasks: readonly (() => Promise<void>)[]
  readonly signal: AbortSignal
  readonly onFailure?: (error: unknown) => void
  next: number
  failed: boolean
  triggerError?: unknown
}

async function runBoundedWorker(state: BoundedState): Promise<void> {
  while (!state.failed && !state.signal.aborted && state.next < state.tasks.length) {
    const task = state.tasks[state.next++]!
    try {
      await task()
    } catch (error) {
      if (!state.failed) {
        state.failed = true
        state.triggerError = error
      }
      state.onFailure?.(error)
      throw error
    }
  }
}

export async function runBounded(
  tasks: readonly (() => Promise<void>)[],
  concurrency: number,
  signal: AbortSignal = controller.signal,
  onFailure: (error: unknown) => void = () => controller.abort(),
): Promise<void> {
  signal.throwIfAborted()
  if (tasks.length === 0) return
  const limit = Math.max(1, Math.min(concurrency, tasks.length))
  const state: BoundedState = { tasks, signal, onFailure, next: 0, failed: false }
  const settled = await Promise.allSettled(
    Array.from({ length: limit }, () => runBoundedWorker(state)),
  )
  let cleanupError: CommandCleanupError | undefined
  let firstError: unknown
  let hasError = false
  for (const item of settled) {
    if (item.status === "fulfilled") continue
    if (item.reason instanceof CommandCleanupError) cleanupError ??= item.reason
    if (!hasError) {
      hasError = true
      firstError = item.reason
    }
  }
  if (cleanupError) throw cleanupError
  if (hasError) throw state.failed ? state.triggerError : firstError
  signal.throwIfAborted()
}

export async function runLibcPhases(options: {
  readonly signal: AbortSignal
  readonly setup: () => Promise<void>
  readonly verify: () => Promise<void>
  readonly publishCache: () => Promise<void>
}): Promise<void> {
  options.signal.throwIfAborted()
  await options.setup()
  options.signal.throwIfAborted()
  await options.verify()
  options.signal.throwIfAborted()
  await options.publishCache()
  options.signal.throwIfAborted()
}

export async function publishFixtureCacheStaged(options: {
  readonly sourceDir: string
  readonly cacheDir: string
  readonly files: readonly string[]
  readonly signal: AbortSignal
  readonly copyEntry?: (src: string, dst: string) => Promise<void>
}): Promise<void> {
  options.signal.throwIfAborted()
  const staging = `${options.cacheDir}.staging.${process.pid}`
  const copyFn = options.copyEntry ?? copyFile
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })
  try {
    for (const name of options.files) {
      options.signal.throwIfAborted()
      await mkdir(dirname(join(staging, name)), { recursive: true })
      await copyFn(join(options.sourceDir, name), join(staging, name))
    }
    // Yield once so a queued SIGTERM/SIGINT delivered during the last copy is observed before rename.
    await new Promise<void>((resolveTick) => setImmediate(resolveTick))
    options.signal.throwIfAborted()
    await rename(staging, options.cacheDir)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

type ToolOp =
  | {
      readonly kind: "optimize-command-cwd"
      readonly source: string
      readonly destination: string
      readonly sdk: string
      readonly executable: string
    }
  | {
      readonly kind: "verify-posix-modes"
      readonly root: string
      readonly sdk: string
    }
  | {
      readonly kind: "stage-command-cwd"
      readonly early: string
      readonly invalid: string
      readonly plain: string
      readonly staged: string
      readonly sdk: string
      readonly executable: string
    }
  | {
      readonly kind: "verify-inventory"
      readonly artifacts: readonly { readonly routeId: string; readonly wasmPath: string }[]
      readonly sdk: string
    }
  | {
      readonly kind: "optimize-fork"
      readonly source: string
      readonly destination: string
      readonly sdk: string
      readonly executable: string
    }
  | {
      readonly kind: "verify-fork-artifacts"
      readonly root: string
      readonly sdk: string
    }

function runToolOp(op: ToolOp): void {
  if (op.kind === "optimize-command-cwd") {
    optimizeProgram(
      {
        source: op.source,
        destination: op.destination,
        verify: (path) => verifyWasiGuest(path, { sdk: op.sdk, commandCwd: "shared" }),
      },
      { executable: op.executable },
    )
    return
  }
  if (op.kind === "verify-posix-modes") {
    // The process fixture covers system information. The modes fixture covers the rest.
    const systemImports = new Set(["nprocessors", "uname_release"])
    const profileImports = Array.from(waffleLibcProfileImports)
    const posixModesImports = profileImports
      .filter((name) => !systemImports.has(name))
      .map((name) => `runtime_fs.${name}`)
    verifyWasiGuest(join(op.root, "libc-process.wasm"), {
      sdk: op.sdk,
      commandCwd: "shared",
      requiredImports: Array.from(systemImports, (name) => `runtime_fs.${name}`),
    })
    const posixModesContract = {
      sdk: op.sdk,
      commandCwd: "shared",
      requiredImports: posixModesImports,
    } as const
    verifyWasiGuest(join(op.root, "posix-modes.wasm"), posixModesContract)
    verifyWasiGuest(join(op.root, "posix-modes-plain.wasm"), { sdk: op.sdk, commandCwd: "none" })
    assert.throws(
      () => verifyWasiGuest(join(op.root, "posix-modes.wasm"), { sdk: op.sdk, commandCwd: "none" }),
      /must not import runtime_(proc|fs)\./,
    )
    const renamed = join(op.root, "posix-modes-renamed-import.wasm")
    writeFileSync(
      renamed,
      renameImport(
        readFileSync(join(op.root, "posix-modes.wasm")),
        WasmImportModule.RuntimeFs,
        "umask",
        "umasq",
      ),
    )
    try {
      assert.throws(
        () => verifyWasiGuest(renamed, posixModesContract),
        /missing required import runtime_fs\.umask/,
      )
    } finally {
      rmSync(renamed, { force: true })
    }
    return
  }
  if (op.kind === "stage-command-cwd") {
    const verification = { sdk: op.sdk, commandCwd: "shared" } as const
    const options = { optimizerExecutable: op.executable }
    assert.throws(
      () => stageProgram(op.early, op.invalid, verification, undefined, options),
      /must run before __main_void/,
    )
    assert.ok(!existsSync(op.invalid), "invalid command startup was published")
    stageProgram(op.plain, op.staged, verification, undefined, options)
    return
  }
  if (op.kind === "optimize-fork") {
    optimizeForkArtifact(op.source, op.destination, op.sdk, op.executable)
    return
  }
  if (op.kind === "verify-fork-artifacts") {
    verifyForkArtifactSet(op.root, op.sdk)
    return
  }
  verifyLinkedInventoryArtifacts(op.artifacts, { sdk: op.sdk })
}

async function runOwnedToolOp(op: ToolOp): Promise<void> {
  // Generous hang cap: verify-fork-artifacts runs 17 verifyWasiGuest checks
  // concurrently with the multi-browser libc suite on 4-vCPU CI runners.
  const result = await capture(
    [process.execPath, selfPath, "--tool-op", JSON.stringify(op)],
    repo,
    300_000,
  )
  assertCompleted(result)
}

async function run(command: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    await runOwned(command, {
      cwd: repo,
      signal: controller.signal,
      env: { ...env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    })
  } catch (error) {
    if (error instanceof CommandCleanupError) safeToRemove = false
    throw error
  }
}
/** Captured output under the same ownership: abort and deadline retire the command's whole
 * process tree, and unconfirmed retirement keeps scratch. */
async function capture(command: string[], cwd = repo, timeoutMs = 60_000): Promise<OwnedResult> {
  try {
    return await startOwned(command, {
      cwd,
      signal: controller.signal,
      output: "pipe",
      timeoutMs,
      env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    }).result
  } catch (error) {
    if (error instanceof CommandCleanupError) safeToRemove = false
    throw error
  }
}
function assertCompleted(result: OwnedResult): void {
  assert.equal(result.stopped, false, `stopped before completion\n${result.stderr}`)
  assert.equal(result.exitCode, 0, result.stderr)
}
// C fixtures built natively and as Waffle commands; both must print fixtures/<name>.expected.
const nativeComparedFixtures = [
  "libc-posix-wiring",
  "libc-proc",
  "libc-pipe-fstat",
  "libc-descriptor-io",
  "libc-socket-poll",
  "libc-socket-unconnected",
  "libc-socket-refused-connect",
  "libc-poll-fd-state",
] as const
// The native-compared fixtures that make pipes, spawn or wait, so their Waffle build links the
// process object.
const processComparedFixtures: ReadonlySet<string> = new Set([
  "libc-proc",
  "libc-pipe-fstat",
  "libc-descriptor-io",
  "libc-socket-poll",
  "libc-poll-fd-state",
])
// The native-compared fixtures that open sockets, so their Waffle build links the sockets object.
const socketComparedFixtures: ReadonlySet<string> = new Set([
  "libc-socket-poll",
  "libc-socket-unconnected",
  "libc-socket-refused-connect",
  "libc-poll-fd-state",
])
// Built by buildSplitLtoSjljFixtures from one -flto object, then verified on cold and warm runs.
const sjljFixture = "libc-sjlj"
const sjljLegacyArtifact = `${sjljFixture}-legacy.wasm`
const s1bSignalFixture = "s1b-signal-dispatch"
const s2aSignalFixture = "s2a-sigchld-waitid"
const s2bSignalFixture = "s2b-sigpipe"
const s3TimersFixture = "s3-timers-sleep"

const preopenVariants = [
  ["patched", false],
  ["patched", true],
  ["stock", false],
  ["stock", true],
] as const

/** The receipted Rust bundle's directory inside the fixture set, cached and verified whole. */
const rustSysrootBundle = "rust-sysroot-fixtures"

/** A development sysroot is linked by the Rust fixtures too, recorded as a local input. */
function rustSysrootOptions(): RustSysrootOptions {
  const devSysroot = process.env.WAFFLE_DEV_SYSROOT
  return devSysroot ? { local: { "wasm32-wasip1": resolve(devSysroot) } } : {}
}

/** Checks the whole Rust bundle and that the staged command is the bundle's own bytes. */
function verifyRustSysrootBundle(directory: string): void {
  const verified = verifiedRustSysrootFixtures(
    join(directory, rustSysrootBundle),
    rustSysrootOptions(),
  )
  const command = verified.get(RUST_CWD_COMMAND_WASM)
  assert.ok(command, "the Rust sysroot bundle lacks the command-cwd proof")
  assert.deepEqual(
    new Uint8Array(readFileSync(join(directory, "command-cwd-rust.wasm"))),
    command,
    "command-cwd-rust.wasm differs from the receipted Rust bundle",
  )
}

async function resolveSysroot(): Promise<string> {
  const devSysroot = process.env.WAFFLE_DEV_SYSROOT
  if (devSysroot) {
    const resolved = resolve(devSysroot)
    assert.ok(
      hasSysrootOutputs(resolved),
      `WAFFLE_DEV_SYSROOT is missing required sysroot outputs: ${resolved}`,
    )
    console.log(`Using local development wasi-libc sysroot: ${resolved}`)
    return resolved
  }
  const override = process.env.WASI_LIBC_SYSROOT_CACHE
  const recipe = override
    ? { root: monorepoRoot, waffle: repo, sysroot: override, env: process.env }
    : { root: monorepoRoot, waffle: repo, env: process.env }
  const [command, args] = wasiSysrootCommand(recipe)
  await run([command].concat(args))
  return wasiBuildConfiguration(recipe).sysroot
}

async function buildFixtures(): Promise<void> {
  const sysroot = await resolveSysroot()
  const commandCwdObject = join(sysroot, "lib/wasm32-wasip1/waffle-command-cwd.o")
  assert.ok(
    existsSync(commandCwdObject),
    `Missing shared command-cwd startup object: ${commandCwdObject}`,
  )
  const posixModes = join(repo, "tests/fixtures/posix-modes-guest.c")
  const preopenTasks: (() => Promise<void>)[] = preopenVariants.map(
    ([flavor, start]) =>
      async () => {
        const file = join(root, `${flavor}${start ? "-start" : ""}.wasm`)
        const args = [
          join(sdk, "bin/clang"),
          "--target=wasm32-wasip1",
          "-O2",
          "-Wl,--initial-memory=262144",
          "-Wl,--max-memory=16777216",
          "-Wl,--export-memory",
        ]
        if (flavor === "patched") args.push(`--sysroot=${sysroot}`)
        if (start) args.push("-Wl,--import-memory")
        await run(args.concat([join(repo, "tests/fixtures/preopen-guest.c"), "-o", file]))
        if (start) {
          writeFileSync(
            file,
            addStartSection(new Uint8Array(await Bun.file(file).arrayBuffer()), "early_preopens"),
          )
        }
      },
  )
  const compileTasks: (() => Promise<void>)[] = [
    () =>
      run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        `--sysroot=${sysroot}`,
        "-O2",
        "-Wl,--max-memory=268435456",
        join(repo, "tests/fixtures/preview1-socket.c"),
        "-o",
        join(root, "socket.wasm"),
      ]),
    ...preopenTasks,
    () =>
      run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        "-O2",
        join(repo, "tests/fixtures/wasi-command-guest.c"),
        "-o",
        join(root, "wasi-command-guest.wasm"),
      ]),
    async () => {
      await run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        `--sysroot=${sysroot}`,
        "-O2",
        "-Wl,--max-memory=268435456",
        join(repo, "tests/fixtures/command-cwd-guest.c"),
        commandCwdObject,
        "-o",
        join(root, "command-cwd-c.wasm"),
      ])
      await runOwnedToolOp({
        kind: "optimize-command-cwd",
        source: join(root, "command-cwd-c.wasm"),
        destination: join(root, "command-cwd-c-opt.wasm"),
        sdk,
        executable: wasmOptExecutable,
      })
    },
    async () => {
      // The Rust producer links the same sysroot and startup object as the C twin.
      const rust = join(root, rustSysrootBundle)
      await buildRustSysrootFixtures(rust, { ...rustSysrootOptions(), signal: controller.signal })
      await copyFile(join(rust, RUST_CWD_COMMAND_WASM), join(root, "command-cwd-rust.wasm"))
      await runOwnedToolOp({
        kind: "optimize-command-cwd",
        source: join(root, "command-cwd-rust.wasm"),
        destination: join(root, "command-cwd-rust-opt.wasm"),
        sdk,
        executable: wasmOptExecutable,
      })
    },
    () =>
      run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        `--sysroot=${sysroot}`,
        "-O2",
        "-Wall",
        "-Werror",
        "-Wl,--max-memory=268435456",
        posixModes,
        commandCwdObject,
        join(sysroot, "lib/wasm32-wasip1/waffle-sockets.o"),
        "-o",
        join(root, "posix-modes.wasm"),
      ]),
    () =>
      run([
        process.env.CC ?? "cc",
        "-O2",
        "-Wall",
        "-Werror",
        posixModes,
        "-o",
        join(root, "posix-modes-native"),
      ]),
    () =>
      run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        `--sysroot=${sysroot}`,
        "-O2",
        "-Wall",
        "-Werror",
        "-DPOSIX_MODES_PLAIN",
        "-Wl,--max-memory=268435456",
        posixModes,
        "-o",
        join(root, "posix-modes-plain.wasm"),
      ]),
    () =>
      run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        `--sysroot=${sysroot}`,
        "-mexec-model=reactor",
        "-O2",
        "-Wl,--max-memory=268435456",
        join(repo, "tests/fixtures/reactor-cwd-guest.c"),
        "-o",
        join(root, "reactor-cwd.wasm"),
      ]),
    () => buildProcessFixtures(sysroot, commandCwdObject),
    () => buildForkFixtures(forkToolRunner(), sysroot, commandCwdObject),
    () => proveCommandStaging(sysroot, commandCwdObject),
    () => buildNativeComparedFixtures(sysroot, commandCwdObject),
    () => buildProcThreads({ repo, root, sdk, run, signal: controller.signal }),
    () => buildSplitLtoSjljFixtures(sysroot),
    () =>
      buildSignalFixtures(
        {
          repo,
          root,
          sdk,
          signal: controller.signal,
          s1bSignalFixture,
          s2aSignalFixture,
          s2bSignalFixture,
          s3TimersFixture,
          run,
          capture,
          assertCompleted,
        },
        sysroot,
        commandCwdObject,
      ),
  ]
  // Synchronize any rustup toolchain auto-install once before parallel rustc tasks run.
  await run([process.env.RUSTC ?? "rustc", "--version"])
  await runBounded(compileTasks, 6)
  // Together the modes and process fixtures call every profile hook.
  await runOwnedToolOp({ kind: "verify-posix-modes", root, sdk })
}

/** A copy of BYTES whose one `module.name` import is renamed to a name of the same length. */
function renameImport(
  bytes: Uint8Array,
  module: string,
  name: string,
  renamed: string,
): Uint8Array {
  assert.equal(renamed.length, name.length)
  const encode = (text: string) => [text.length].concat(Array.from(Buffer.from(text)))
  const needle = Buffer.from(encode(module).concat(encode(name)))
  const at = Buffer.from(bytes).indexOf(needle)
  assert.ok(at >= 0, `missing import ${module}.${name}`)
  assert.equal(Buffer.from(bytes).indexOf(needle, at + 1), -1, `ambiguous import ${module}.${name}`)
  const copy = Uint8Array.from(bytes)
  copy.set(Buffer.from(renamed), at + needle.length - name.length)
  return copy
}

/** The POSIX process fixture for Waffle and natively, plus the stock-WASI control. */
async function buildProcessFixtures(sysroot: string, commandCwdObject: string): Promise<void> {
  const processObject = join(sysroot, "lib/wasm32-wasip1/waffle-process.o")
  const locksObject = join(sysroot, "lib/wasm32-wasip1/waffle-locks.o")
  assert.ok(existsSync(processObject), `Missing process surface object: ${processObject}`)
  assert.ok(existsSync(locksObject), `Missing advisory lock object: ${locksObject}`)
  const wasm = [
    join(sdk, "bin/clang"),
    "--target=wasm32-wasip1",
    `--sysroot=${sysroot}`,
    "-O2",
    "-Wall",
    "-Werror",
    "-Wl,--max-memory=268435456",
  ]
  await run(
    wasm.concat([
      join(repo, "tests/fixtures/libc-process.c"),
      commandCwdObject,
      processObject,
      locksObject,
      "-o",
      join(root, "libc-process.wasm"),
    ]),
  )
  await run(
    wasm.concat([
      "-D_GNU_SOURCE",
      `-DFIFO_HOLDER=${KERNEL_FIFO_HOLDER_PID}`,
      join(repo, "tests/fixtures/process-groups-guest.c"),
      processObject,
      commandCwdObject,
      "-o",
      join(root, "process-groups.wasm"),
    ]),
  )
  await run(
    wasm.concat([
      "-D_GNU_SOURCE",
      join(repo, "tests/fixtures/tty-libc-guest.c"),
      commandCwdObject,
      processObject,
      "-o",
      join(root, "tty-libc.wasm"),
    ]),
  )
  await run(
    wasm.concat([
      "-D_GNU_SOURCE",
      join(repo, "tests/fixtures/job-control-shell.c"),
      commandCwdObject,
      processObject,
      "-o",
      join(root, "job-control-shell.wasm"),
    ]),
  )
  await run([
    process.env.RUSTC ?? "rustc",
    "--edition=2024",
    "--target=wasm32-wasip1",
    "-O",
    "-C",
    "link-self-contained=no",
    "-C",
    "linker-flavor=gcc",
    "-C",
    `linker=${join(sdk, "bin/clang")}`,
    "-C",
    "link-arg=--target=wasm32-wasip1",
    "-C",
    `link-arg=--sysroot=${sysroot}`,
    "-C",
    "link-arg=-Wl,--max-memory=268435456",
    "-C",
    `link-arg=${commandCwdObject}`,
    join(repo, "tests/fixtures/tty-rust-layout.rs"),
    "-o",
    join(root, "tty-rust-layout.wasm"),
  ])
  await run(
    wasm.concat([
      join(repo, "tests/fixtures/libc-posix-spawn-exec.c"),
      commandCwdObject,
      processObject,
      locksObject,
      "-o",
      join(root, "libc-posix-spawn-exec.wasm"),
    ]),
  )
  await run(
    wasm.concat([
      join(repo, "tests/fixtures/libc-spawn-startup-obs.c"),
      commandCwdObject,
      processObject,
      "-o",
      join(root, "libc-spawn-startup-obs.wasm"),
    ]),
  )
  const buildersStock = join(root, "spawn-builders-stock.c")
  writeFileSync(
    buildersStock,
    [
      "#define _GNU_SOURCE",
      "#include <fcntl.h>",
      "#include <signal.h>",
      "#include <spawn.h>",
      "#include <stdio.h>",
      "int main(void) {",
      "  posix_spawnattr_t attr;",
      "  posix_spawn_file_actions_t fa;",
      "  sigset_t mask;",
      "  short flags = 0;",
      "  if (posix_spawnattr_init(&attr) != 0) return 1;",
      "  sigemptyset(&mask);",
      "  sigaddset(&mask, SIGUSR1);",
      "  if (posix_spawnattr_setsigmask(&attr, &mask) != 0) return 2;",
      "  if (posix_spawnattr_setsigdefault(&attr, &mask) != 0) return 3;",
      "  if (posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF) != 0) return 4;",
      "  if (posix_spawnattr_getflags(&attr, &flags) != 0 || flags != (POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF)) return 5;",
      "  if (posix_spawnattr_destroy(&attr) != 0) return 6;",
      "  if (posix_spawn_file_actions_init(&fa) != 0) return 7;",
      '  if (posix_spawn_file_actions_addopen(&fa, 5, "/tmp/x", O_RDONLY, 0) != 0) return 8;',
      "  if (posix_spawn_file_actions_adddup2(&fa, 5, 1) != 0) return 9;",
      "  if (posix_spawn_file_actions_addclose(&fa, 5) != 0) return 10;",
      '  if (posix_spawn_file_actions_addchdir_np(&fa, "/tmp") != 0) return 11;',
      "  if (posix_spawn_file_actions_addfchdir_np(&fa, 3) != 0) return 12;",
      "  if (posix_spawn_file_actions_addclosefrom_np(&fa, 8) != 0) return 13;",
      "  if (posix_spawn_file_actions_destroy(&fa) != 0) return 14;",
      '  printf("builders: ok\\n");',
      "  return 0;",
      "}",
      "",
    ].join("\n"),
  )
  await run(wasm.concat([buildersStock, "-o", join(root, "spawn-builders-stock.wasm")]))
  await run(
    wasm.concat([
      join(repo, "tests/fixtures/libc-cloexec-stock.c"),
      "-o",
      join(root, "libc-cloexec-stock.wasm"),
    ]),
  )
  await buildSocketFixtures(
    { repo, root, sdk, run },
    sysroot,
    commandCwdObject,
    processObject,
    wasm,
  )
  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-Wall",
    "-Werror",
    join(repo, "tests/fixtures/libc-process.c"),
    "-o",
    join(root, "libc-process-native"),
  ])
  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-Wall",
    "-Werror",
    join(repo, "tests/fixtures/libc-posix-spawn-exec.c"),
    "-o",
    join(root, "libc-posix-spawn-exec-native"),
  ])
  await verifySysWaitHeaderAndKillLinks(sysroot, processObject, commandCwdObject)
}

function forkToolRunner(): ForkToolRunner {
  return {
    repo,
    root,
    fixtures,
    sdk,
    wasmOptExecutable,
    run,
    capture,
    optimizeFork: (source, destination) =>
      runOwnedToolOp({
        kind: "optimize-fork",
        source,
        destination,
        sdk,
        executable: wasmOptExecutable,
      }),
    verifyForkArtifacts: () =>
      runOwnedToolOp({ kind: "verify-fork-artifacts", root: fixtures, sdk }),
  }
}

/**
 * Verifies `<sys/wait.h>` exposes `<signal.h>` without `-D_WASI_EMULATED_SIGNAL` (while keeping
 * `waitid` guarded), and proves `kill()` links with `waffle-process.o` regardless of link order
 * or `waffle-command-cwd.o` even when the caller references no signal setup function.
 */
async function verifySysWaitHeaderAndKillLinks(
  sysroot: string,
  processObject: string,
  commandCwdObject: string,
): Promise<void> {
  const clang = join(sdk, "bin/clang")
  const base = ["--target=wasm32-wasip1", `--sysroot=${sysroot}`, "-O2", "-Wall", "-Werror"]
  const waitOk = join(root, "sys-wait-signal-ok.c")
  writeFileSync(
    waitOk,
    [
      "#include <sys/wait.h>",
      "int check_wait_signal(int status) {",
      "  sigset_t set;",
      "  struct sigaction sa;",
      "  int (*kill_fn)(pid_t, int) = kill;",
      "  (void)sa;",
      "  (void)kill_fn;",
      "  return sigemptyset(&set) + (SIGKILL > 0) + WIFEXITED(status);",
      "}",
      "",
    ].join("\n"),
  )
  await run(
    [clang].concat(base, ["-D_POSIX_C_SOURCE=200809L", "-c", waitOk, "-o", join(root, "wait.o")]),
  )

  const waitIdAllowed = join(root, "sys-wait-waitid-allowed.c")
  writeFileSync(
    waitIdAllowed,
    [
      "#include <sys/wait.h>",
      "int call_waitid(siginfo_t *si) { return waitid(P_PID, 1, si, WEXITED | WSTOPPED | WCONTINUED | WNOWAIT); }",
      "pid_t call_wait(int *st) { return wait(st); }",
      "",
    ].join("\n"),
  )
  await run(
    [clang].concat(base, [
      "-D_POSIX_C_SOURCE=200809L",
      "-c",
      waitIdAllowed,
      "-o",
      join(root, "waitid.o"),
    ]),
  )

  const wait4Denied = join(root, "sys-wait-wait4-denied.c")
  writeFileSync(
    wait4Denied,
    ["#include <sys/wait.h>", "pid_t call_wait4(void) { return wait4(-1, 0, 0, 0); }", ""].join(
      "\n",
    ),
  )
  const wait4Result = await capture(
    [clang].concat(base, ["-D_GNU_SOURCE", "-c", wait4Denied, "-o", join(root, "wait4.o")]),
  )
  assert.notEqual(wait4Result.exitCode, 0, "wait4 must stay guarded in <sys/wait.h>")

  const killOnly = join(root, "kill-only.c")
  writeFileSync(
    killOnly,
    [
      "#define _POSIX_C_SOURCE 200809L",
      "#include <stdio.h>",
      "#include <sys/wait.h>",
      "#include <unistd.h>",
      "int main(void) {",
      '  printf("probe %d\\n", kill(getpid(), 0));',
      "  fflush(stdout);",
      "  kill(getpid(), SIGTERM);",
      "  return 99;",
      "}",
      "",
    ].join("\n"),
  )
  const linkBase = [clang].concat(base, ["-Wl,--max-memory=268435456"])
  await run(linkBase.concat([killOnly, processObject, "-o", join(root, "kill-only.wasm")]))
  await run(
    linkBase.concat([processObject, killOnly, "-o", join(root, "kill-only-reordered.wasm")]),
  )
  await run(
    linkBase.concat([
      killOnly,
      processObject,
      commandCwdObject,
      "-o",
      join(root, "kill-only-cwd.wasm"),
    ]),
  )
}

/** Native Linux is the oracle: the Waffle runs must print exactly what it prints. */
async function runProcessFixtures(): Promise<void> {
  const expected = readFileSync(join(repo, "tests/fixtures/libc-process.expected"), "utf8")
  // The fixture forks children and a grandchild, so the owner must retire all of them.
  const native = await capture([join(fixtures, "libc-process-native")])
  assertCompleted(native)
  assert.equal(native.stdout, expected)
  const spawnExpected = readFileSync(
    join(repo, "tests/fixtures/libc-posix-spawn-exec.expected"),
    "utf8",
  )
  const spawnNative = await capture([join(fixtures, "libc-posix-spawn-exec-native")])
  assertCompleted(spawnNative)
  assert.equal(spawnNative.stderr, "")
  assert.equal(spawnNative.stdout, spawnExpected)
  const stock = new WebAssembly.Module(readFileSync(join(fixtures, "libc-cloexec-stock.wasm")))
  assert.deepEqual(
    WebAssembly.Module.imports(stock).filter(
      (entry) =>
        entry.module === WasmImportModule.RuntimeProc ||
        entry.module === WasmImportModule.RuntimeFs,
    ),
    [],
  )
  const buildersStock = new WebAssembly.Module(
    readFileSync(join(fixtures, "spawn-builders-stock.wasm")),
  )
  assert.deepEqual(
    WebAssembly.Module.imports(buildersStock).filter(
      (entry) =>
        entry.module === WasmImportModule.RuntimeProc ||
        entry.module === WasmImportModule.RuntimeFs,
    ),
    [],
  )
  const buildersRun = await capture([
    process.env.WASMTIME ?? "/work/cache/wasm-tools/wasmtime/wasmtime",
    "run",
    join(fixtures, "spawn-builders-stock.wasm"),
  ])
  assertCompleted(buildersRun)
  assert.equal(buildersRun.stdout, "builders: ok\n")
  await verifySpawnStartupObservation(
    new Uint8Array(readFileSync(join(fixtures, "libc-spawn-startup-obs.wasm"))),
  )
  const control = await capture([
    process.env.WASMTIME ?? "/work/cache/wasm-tools/wasmtime/wasmtime",
    "run",
    "--dir",
    `${root}::/`,
    join(fixtures, "libc-cloexec-stock.wasm"),
  ])
  assertCompleted(control)
  assert.equal(
    control.stdout,
    "open: 1\nF_GETFD: 1\nF_SETFD: 0\nF_DUPFD: -1 EINVAL\nF_SETLK: -1 ENOTSUP\nflock: -1 ENOTSUP\n",
  )
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: { fs: new URL("../browser/fs-worker.ts", import.meta.url) },
  })
  try {
    const preview1 = new URL("../browser/preview1-worker.ts", import.meta.url).href
    runtime.registerAdapter("kill-only", (context, service) =>
      service.launchWorker(context, {
        worker: preview1,
        request: { module: context.module, args: context.request.argv, env: context.request.env },
      }),
    )
    for (const name of ["kill-only.wasm", "kill-only-reordered.wasm", "kill-only-cwd.wasm"]) {
      const source = new Uint8Array(readFileSync(join(fixtures, name)))
      const compiled = new WebAssembly.Module(source)
      const imported = WebAssembly.Module.imports(compiled)
      const exported = WebAssembly.Module.exports(compiled)
      assert.ok(
        imported.some(
          (entry) => entry.module === WasmImportModule.RuntimeProc && entry.name === "kill",
        ),
        `${name}: kill-only guest must import runtime_proc.kill`,
      )
      assert.ok(
        !imported.some(
          (entry) => entry.module === WasmImportModule.RuntimeProc && entry.name === "claim_signal",
        ),
        `${name}: kill-only guest must not pull signal handler dispatch imports`,
      )
      assert.ok(
        !exported.some((entry) => entry.name === "__waffle_signal_dispatch"),
        `${name}: kill-only guest must not export __waffle_signal_dispatch`,
      )
      const path = `/bin/${name}`
      runtime.registerProgram(path, { adapter: "kill-only", source })
      await runtime.filesystem.writeFile(path, source, { mode: 0o755 })
      const runResult = await runtime.run(path, [], { deadlineMs: 30_000 })
      assert.equal(new TextDecoder().decode(runResult.stdout.bytes), "probe 0\n", name)
      assert.deepEqual(runResult.exit, { kind: "signaled", code: 15, status: 143 }, name)
    }
  } finally {
    await runtime.dispose()
  }
}

async function buildNativeComparedFixtures(sysroot: string, commandCwdObject: string) {
  const processObject = join(sysroot, "lib/wasm32-wasip1/waffle-process.o")
  const socketsObject = join(sysroot, "lib/wasm32-wasip1/waffle-sockets.o")
  for (const name of nativeComparedFixtures) {
    const source = join(repo, `tests/fixtures/${name}.c`)
    const objects = [commandCwdObject].concat(
      processComparedFixtures.has(name) ? [processObject] : [],
      socketComparedFixtures.has(name) ? [socketsObject] : [],
    )
    await run(
      [
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        `--sysroot=${sysroot}`,
        "-O2",
        "-Wall",
        "-Werror",
        "-Wl,--max-memory=268435456",
        source,
      ].concat(objects, ["-o", join(root, `${name}.wasm`)]),
    )
  }
  for (const name of (nativeComparedFixtures as readonly string[]).concat(forkProcFixtures)) {
    const source = join(repo, `tests/fixtures/${name}.c`)
    await run([
      process.env.CC ?? "cc",
      "-O2",
      "-Wall",
      "-Werror",
      source,
      "-o",
      join(root, `${name}-native`),
    ])
  }
}

/** Whether a module defines a Wasm TAG section or imports a tag: exnref setjmp throws a tag. */
async function hasExceptionTag(path: string, bytes: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const imported = WebAssembly.Module.imports(new WebAssembly.Module(bytes)).some(
    (entry) => String(entry.kind) === "tag",
  )
  if (imported) return true
  const headers = await capture([join(sdk, "bin/llvm-objdump"), "--section-headers", path])
  assertCompleted(headers)
  return /^\s*\d+\s+TAG\s+[0-9a-f]+/m.test(headers.stdout)
}

/**
 * Compiles setjmp code as one -flto object and links both the exnref guest (with the shared
 * recipe's flags) and the legacy-EH negative control (without `-wasm-use-legacy-eh=false`),
 * plus the native oracle binary.
 */
async function buildSplitLtoSjljFixtures(sysroot: string): Promise<void> {
  const clang = join(sdk, "bin/clang")
  const target = ["--target=wasm32-wasip1", `--sysroot=${sysroot}`, "-O2", "-flto"]
  const source = join(repo, `tests/fixtures/${sjljFixture}.c`)
  const object = join(root, `${sjljFixture}.o`)
  await run(
    [clang].concat(target, ["-Wall", "-Werror", "-c"], wasiSjljCompileFlags, [
      source,
      "-o",
      object,
    ]),
  )
  const link = (flags: readonly string[], output: string) =>
    run([clang].concat(target, ["-Wl,--max-memory=268435456", object], flags, ["-o", output]))

  await link(wasiSjljLinkFlags, join(root, `${sjljFixture}.wasm`))
  const withoutExnref = wasiSjljLinkFlags.filter(
    (flag) => flag !== "-Wl,-mllvm,-wasm-use-legacy-eh=false",
  )
  assert.equal(withoutExnref.length, wasiSjljLinkFlags.length - 1)
  await link(withoutExnref, join(root, sjljLegacyArtifact))

  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-Wall",
    "-Werror",
    source,
    "-o",
    join(root, `${sjljFixture}-native`),
  ])
}

/**
 * Runs on both cold builds and warm fixture cache hits: verifies the exception tag, modern
 * exnref acceptance by Waffle's interrupt rewriter, Wasmtime output parity, and rejection of
 * the cached legacy-EH negative control.
 */
async function verifySplitLtoSjljFixtures(): Promise<void> {
  const guest = join(fixtures, `${sjljFixture}.wasm`)
  const bytes = readFileSync(guest)
  assert.ok(await hasExceptionTag(guest, bytes), "the -flto setjmp guest has no exception tag")
  rewriteInterrupts(bytes)
  // A second engine runs the exnref longjmp round trip before the browser runs.
  const wasmtime = await capture([
    process.env.WASMTIME ?? "/work/cache/wasm-tools/wasmtime/wasmtime",
    "run",
    "-W",
    "exceptions=y",
    guest,
  ])
  assertCompleted(wasmtime)
  assert.equal(
    wasmtime.stdout,
    readFileSync(join(repo, `tests/fixtures/${sjljFixture}.expected`), "utf8"),
  )

  const legacy = join(fixtures, sjljLegacyArtifact)
  assert.throws(() => rewriteInterrupts(readFileSync(legacy)), /legacy EH/)
}

/** Native Linux is the oracle: real Waffle Workers in every engine must print the same bytes.
 * The process fixture's native run is checked by runProcessFixtures, which retires its forks. */
async function runNativeComparedOracles(): Promise<void> {
  const compared = (nativeComparedFixtures as readonly string[]).concat(forkProcFixtures, [
    procThreadsFixture,
    sjljFixture,
    s1bSignalFixture,
    s2aSignalFixture,
    s2bSignalFixture,
    s3TimersFixture,
  ])
  for (const name of compared) {
    const expected = readFileSync(join(repo, `tests/fixtures/${name}.expected`), "utf8")
    const cwd = mkdtempSync(join(root, `${name}-native-`))
    const native = await capture([join(fixtures, `${name}-native`)], cwd)
    assertCompleted(native)
    assert.equal(native.stderr, "")
    assert.equal(native.stdout, expected)
  }
}

/** The fixtures every Waffle host runs against their native output: three engines and Node. */
export function workerOracleFixtureArgs(): string[] {
  return ["libc-process", "libc-posix-spawn-exec"]
    .concat(nativeComparedFixtures, [
      sjljFixture,
      s1bSignalFixture,
      s2aSignalFixture,
      s2bSignalFixture,
      s3TimersFixture,
    ])
    .flatMap((name) => ["--fixture", name])
}

async function runLibcFixtureBrowserRunner(): Promise<void> {
  await run(
    ["bun", join(repo, "tests/libc-fixture-browser-runner.ts")].concat(workerOracleFixtureArgs(), [
      "chromium",
      "firefox",
      "webkit",
    ]),
    { ...process.env, WAFFLE_LIBC_FIXTURES: fixtures, WASI_LIBC_SCRATCH_ROOT: scratch },
  )
}

/**
 * The same fixtures under Node through `nodeWorkers()`, against the packed package. Packing
 * rebuilds `dist/`, so this runs after every other check rather than beside them.
 */
async function runLibcFixtureNodeHost(): Promise<void> {
  await run(
    [
      "bun",
      join(repo, "tests/node-host/conformance.ts"),
      `--${NODE_HOST_LIBC_OPTION}`,
      fixtures,
    ].concat(workerOracleFixtureArgs()),
  )
}

// The same source natively on Linux states the semantics the Waffle runs must match. The spawn
// and exec cases start further processes, so each case runs under the owned command runner.
async function runNativeSignalCases(): Promise<void> {
  const native = join(root, "signal-guest-native")
  const source = join(repo, "tests/fixtures/signal-guest.c")
  await run([process.env.CC ?? "cc", "-O2", "-Wall", "-Werror", source, "-o", native])
  for (const { name, stdout, end } of signalCases) {
    const result = await capture([native, name])
    assert.equal(result.stopped, false, `${name} stopped before completion\n${result.stderr}`)
    // A process a signal ended reports 128 + signal; no case exits with a status above 128.
    const ended = result.exitCode > 128 ? 128 - result.exitCode : result.exitCode
    assert.deepEqual({ name, stdout: result.stdout, end: ended }, { name, stdout, end })
  }
}

// A second SIGUSR1 sent between libc's dequeue and its SA_RESETHAND handler waits for the
// handler's mask: the handler runs, then restoring the mask ends the process.
async function runSteppedResetHandler(path: string): Promise<void> {
  const host = join(repo, "tests/fixtures/signal-step-host.ts")
  const result = await capture(["node", "--disable-warning=ExperimentalWarning", host, path])
  assert.equal(result.stopped, false, `stepped reset stopped before completion\n${result.stderr}`)
  assert.deepEqual(
    { stdout: result.stdout, status: result.exitCode },
    { stdout: "handler\n", status: 128 + 10 },
    result.stderr,
  )
}

// Linked without waffle-command-cwd.o or a signal call, abort stays a trap on a stock WASI host.
async function runAbortGuest(path: string): Promise<void> {
  const result = await capture([
    process.env.WASMTIME ?? "/work/cache/wasm-tools/wasmtime/wasmtime",
    "run",
    path,
  ])
  assert.equal(result.stopped, false, `abort guest stopped before completion\n${result.stderr}`)
  assert.notEqual(result.exitCode, 0, "abort returned")
  assert.match(result.stderr, /unreachable/, "abort did not trap")
}

async function proveCommandStaging(sysroot: string, commandCwdObject: string) {
  const common = [
    join(sdk, "bin/clang"),
    "--target=wasm32-wasip1",
    `--sysroot=${sysroot}`,
    "--no-wasm-opt",
    "-O2",
    "-Wl,--max-memory=268435456",
    join(repo, "tests/fixtures/command-cwd-guest.c"),
    commandCwdObject,
  ]
  const early = join(root, "command-cwd-early-main.wasm")
  const invalid = join(root, "command-cwd-early-main-staged.wasm")
  await run(common.concat(["-nostartfiles", "-DWAFFLE_TEST_EARLY_MAIN", "-o", early]))
  const plain = join(root, "command-cwd-plain-main.wasm")
  const staged = join(root, "command-cwd-plain-main-staged.wasm")
  await run(common.concat(["-DWAFFLE_TEST_PLAIN_MAIN", "-o", plain]))
  await runOwnedToolOp({
    kind: "stage-command-cwd",
    early,
    invalid,
    plain,
    staged,
    sdk,
    executable: wasmOptExecutable,
  })
  const runner = resolve(monorepoRoot, "tools/program-wasi-command.ts")
  const result = await capture(["node", runner, "--cwd", "/next", "--", staged])
  assertCompleted(result)
  assert.equal(result.stdout, "/next\n")
}

async function runVfsStockRouteProof(vfsWasmPath: string): Promise<void> {
  const bytes = guestFixture()
  writeFileSync(vfsWasmPath, bytes)
  await runOwnedToolOp({
    kind: "verify-inventory",
    artifacts: [{ routeId: "waffle-vfs-benchmark-guest", wasmPath: vfsWasmPath }],
    sdk,
  })
  const io = new GuestIO(new MemFS(), new WebAssembly.Module(bytes))
  try {
    await io.mkdir("/bench")
    await io.write("/bench/item.txt", new TextEncoder().encode("stock-vfs"))
    assert.equal((await io.stat("/bench/item.txt")).size, 9)
    assert.equal(new TextDecoder().decode(await io.read("/bench/item.txt")), "stock-vfs")
    assert.deepEqual(await io.readdir("/bench"), ["item.txt"])
    await io.rename("/bench/item.txt", "/bench/moved.txt")
    await io.remove("/bench")
  } finally {
    io.dispose()
  }
}

async function runCommandHarnessProof(
  wasmPath: string,
  preopenRoot: string,
  cwd: string,
  pwd?: string,
): Promise<void> {
  const runner = resolve(monorepoRoot, "tools/program-wasi-command.ts")
  const args = [
    "node",
    "--disable-warning=ExperimentalWarning",
    runner,
    "--cwd",
    cwd,
    "--dir",
    `/=${preopenRoot}`,
  ]
  if (pwd !== undefined) args.push("--env", `PWD=${pwd}`)
  args.push("--", wasmPath)
  const directory = join(preopenRoot, cwd)
  for (const step of ["ctor", "main"]) {
    rmSync(join(directory, `${step}-to.txt`), { force: true })
    writeFileSync(join(directory, `${step}-from.txt`), step)
  }
  const result = await capture(args)
  assertCompleted(result)
  const expectedPwd = pwd ?? "<unset>"
  assert.equal(
    result.stdout,
    `ctor_cwd=${cwd}\nctor_rel=deep-node\nctor_rename=0\nmain_cwd=${cwd}\nmain_rel=deep-node\n` +
      `main_rename=0\npwd=${expectedPwd}\n`,
  )
  for (const step of ["ctor", "main"]) {
    assert.equal(readFileSync(join(directory, `${step}-to.txt`), "utf8"), step)
    assert.equal(existsSync(join(directory, `${step}-from.txt`)), false)
  }
}

const commandCwdGuests = [
  "command-cwd-c.wasm",
  "command-cwd-c-opt.wasm",
  "command-cwd-rust.wasm",
  "command-cwd-rust-opt.wasm",
] as const

async function verifyCommandHarnessGuests(): Promise<void> {
  for (const guest of commandCwdGuests) {
    await runCommandHarnessProof(join(fixtures, guest), root, "/workspace/深", undefined)
    await runCommandHarnessProof(join(fixtures, guest), root, "/workspace/深", "/forged")
  }
}

async function runHostVerification(): Promise<void> {
  await runProcThreads(repo, fixtures)
  await runVfsStockRouteProof(join(root, "vfs-guest.wasm"))
  const tasks: (() => Promise<void>)[] = [
    () =>
      run(
        [
          "bun",
          "test",
          "./tests/wasi-libc.test.ts",
          "./tests/preview1-socket-libc.test.ts",
          "./tests/signal-libc.test.ts",
          "./tests/posix-modes-libc.test.ts",
          "./tests/process-groups-libc.test.ts",
          "./tests/tty-libc.test.ts",
          "./tests/fork-libc.test.ts",
          "./tests/sockets-libc.test.ts",
          "./tests/network-egress-libc.test.ts",
          "./tests/network-egress-udp-libc.test.ts",
          "./tests/dns-libc.test.ts",
          "./tests/dns-relay-libc.test.ts",
          "./tests/lookup-parity-libc.test.ts",
        ],
        { ...process.env, WAFFLE_LIBC_FIXTURES: fixtures, WASI_LIBC_SCRATCH_ROOT: scratch },
      ),
    () =>
      run(
        inPublicLoopback(["bun", "test", "./tests/udp-relay-libc.test.ts"]),
        publicLoopbackEnv({
          ...process.env,
          WAFFLE_LIBC_FIXTURES: fixtures,
          WASI_LIBC_SCRATCH_ROOT: scratch,
        }),
      ),
    () => verifyForkFixtures(forkToolRunner()),
    () => runNativeSignalCases(),
    () => runSteppedResetHandler(join(fixtures, "signal-guest.wasm")),
    () => runAbortGuest(join(fixtures, "abort-guest.wasm")),
    () =>
      run([
        process.env.WASMTIME ?? "/work/cache/wasm-tools/wasmtime/wasmtime",
        "run",
        "--dir",
        `${root}::/`,
        join(fixtures, "patched.wasm"),
      ]),
    () =>
      // A second stock host proves that the patch adds no Waffle-only import requirement.
      run([
        "node",
        "--disable-warning=ExperimentalWarning",
        join(repo, "tests/fixtures/preopen-node-host.ts"),
        join(fixtures, "patched.wasm"),
        root,
      ]),
    () =>
      run([
        "node",
        "--disable-warning=ExperimentalWarning",
        join(repo, "tests/fixtures/wasi-command-host.ts"),
        join(fixtures, "wasi-command-guest.wasm"),
        root,
      ]),
    () => runProcessFixtures(),
    async () => {
      const wasmtime = process.env.WASMTIME ?? "/work/cache/wasm-tools/wasmtime/wasmtime"
      for (const [file, expectedOut] of [
        ["libc-sockets-stock.wasm", "libc-sockets-stock: ok\n"],
        ["libc-sockets-gc-unused.wasm", "libc-sockets-gc: ok\n"],
      ] as const) {
        const res = await capture([wasmtime, "run", join(fixtures, file)])
        assertCompleted(res)
        assert.equal(res.stdout, expectedOut, file)
      }
    },
    () => verifySplitLtoSjljFixtures(),
    () => runNativeComparedOracles(),
    verifyCommandHarnessGuests,
  ]
  await runBounded(tasks, 4)
}

async function runVerificationPhase(): Promise<void> {
  await runBounded(
    [
      runHostVerification,
      () =>
        run(["bun", "tests/signal-libc-browser-runner.ts", "chromium", "firefox", "webkit"], {
          ...process.env,
          WAFFLE_LIBC_FIXTURES: fixtures,
          WASI_LIBC_SCRATCH_ROOT: scratch,
        }),
      () =>
        run(
          [
            "bun",
            join(repo, "tests/posix-modes-browser-runner.ts"),
            "chromium",
            "firefox",
            "webkit",
          ],
          { ...process.env, WAFFLE_LIBC_FIXTURES: fixtures, STORAGE_SCRATCH_ROOT: scratch },
        ),
      () =>
        run(
          ["bun", join(repo, "tests/fork-libc-browser-runner.ts"), "chromium", "firefox", "webkit"],
          { ...process.env, WAFFLE_LIBC_FIXTURES: fixtures, WASI_LIBC_SCRATCH_ROOT: scratch },
        ),
      () =>
        run(
          [
            "bun",
            join(repo, "tests/udp-egress-browser-runner.ts"),
            "chromium",
            "firefox",
            "webkit",
          ],
          { ...process.env, WAFFLE_LIBC_FIXTURES: fixtures, WASI_LIBC_SCRATCH_ROOT: scratch },
        ),
      () =>
        run(
          inPublicLoopback([
            "bun",
            join(repo, "tests/udp-relay-browser-runner.ts"),
            "chromium",
            "firefox",
            "webkit",
          ]),
          publicLoopbackEnv({
            ...process.env,
            WAFFLE_LIBC_FIXTURES: fixtures,
            WASI_LIBC_SCRATCH_ROOT: scratch,
          }),
        ),
      () =>
        run(["bun", join(repo, "tests/dns-browser-runner.ts"), "chromium", "firefox", "webkit"], {
          ...process.env,
          WAFFLE_LIBC_FIXTURES: fixtures,
          WASI_LIBC_SCRATCH_ROOT: scratch,
        }),
      runLibcFixtureBrowserRunner,
    ],
    4,
  )
  await runLibcFixtureNodeHost()
}

async function runSetupPhase(): Promise<void> {
  verifyWasiCommandStartupInventory(monorepoRoot)
  if (fixtures === root) await buildFixtures()
  else console.log(`Using cached wasi-libc fixtures: ${fixtures}`)
  verifyRustSysrootBundle(fixtures)
  await runOwnedToolOp({
    kind: "verify-inventory",
    artifacts: [
      { routeId: "waffle-proof-c-command-cwd", wasmPath: join(fixtures, "command-cwd-c.wasm") },
      { routeId: "waffle-proof-c-command-cwd", wasmPath: join(fixtures, "command-cwd-c-opt.wasm") },
      {
        routeId: "waffle-proof-rust-command-cwd",
        wasmPath: join(fixtures, "command-cwd-rust.wasm"),
      },
      {
        routeId: "waffle-proof-rust-command-cwd",
        wasmPath: join(fixtures, "command-cwd-rust-opt.wasm"),
      },
      { routeId: "waffle-reactor-cwd-control", wasmPath: join(fixtures, "reactor-cwd.wasm") },
      { routeId: "waffle-proof-c-posix-modes", wasmPath: join(fixtures, "posix-modes.wasm") },
      {
        routeId: "waffle-libc-posix-wiring-fixture",
        wasmPath: join(fixtures, "libc-posix-wiring.wasm"),
      },
      { routeId: "waffle-preview1-socket-guest", wasmPath: join(fixtures, "socket.wasm") },
      {
        routeId: "waffle-libc-cloexec-stock-control",
        wasmPath: join(fixtures, "libc-cloexec-stock.wasm"),
      },
      { routeId: "waffle-preopen-guest", wasmPath: join(fixtures, "patched.wasm") },
      { routeId: "waffle-preopen-guest", wasmPath: join(fixtures, "stock.wasm") },
      { routeId: "waffle-command-abi-probe", wasmPath: join(fixtures, "wasi-command-guest.wasm") },
      { routeId: "waffle-signal-guest", wasmPath: join(fixtures, "signal-guest.wasm") },
      { routeId: "waffle-abort-guest", wasmPath: join(fixtures, "abort-guest.wasm") },
      { routeId: "waffle-abort-command", wasmPath: join(fixtures, "abort-command.wasm") },
      { routeId: "waffle-libc-fork-s2q", wasmPath: join(fixtures, "libc-fork-s2q-O2.wasm") },
      {
        routeId: "waffle-libc-fork-s2q",
        wasmPath: join(fixtures, "libc-fork-s2q-Oz-lto-opt.wasm"),
      },
      {
        routeId: "waffle-libc-fork-start-command",
        wasmPath: join(fixtures, "libc-fork-start-command.wasm"),
      },
      { routeId: "waffle-libc-sockets", wasmPath: join(fixtures, "libc-sockets.wasm") },
      { routeId: "waffle-libc-sockets", wasmPath: join(fixtures, "libc-udp.wasm") },
      { routeId: "waffle-libc-sockets", wasmPath: join(fixtures, "libc-udp-egress.wasm") },
      { routeId: "waffle-libc-sockets", wasmPath: join(fixtures, "libc-dns.wasm") },
      {
        routeId: "waffle-s1b-signal-dispatch",
        wasmPath: join(fixtures, `${s1bSignalFixture}.wasm`),
      },
      {
        routeId: "waffle-s2a-sigchld-waitid",
        wasmPath: join(fixtures, `${s2aSignalFixture}.wasm`),
      },
      {
        routeId: "waffle-s2b-sigpipe",
        wasmPath: join(fixtures, `${s2bSignalFixture}.wasm`),
      },
      {
        routeId: "waffle-s3-timers-sleep",
        wasmPath: join(fixtures, `${s3TimersFixture}.wasm`),
      },
      {
        routeId: "waffle-libc-sockets-stock-control",
        wasmPath: join(fixtures, "libc-sockets-stock.wasm"),
      },
      {
        routeId: "waffle-libc-sockets-stock-control",
        wasmPath: join(fixtures, "libc-sockets-gc-unused.wasm"),
      },
    ],
    sdk,
  })
  // Populate shared scratch fixture files before starting parallel verification readers.
  writeFileSync(join(root, "fixture"), "fixture")
  writeFileSync(join(root, "rel.txt"), "root-decoy")
  mkdirSync(join(root, "forged"), { recursive: true })
  writeFileSync(join(root, "forged/rel.txt"), "forged-decoy")
  mkdirSync(join(root, "workspace/深"), { recursive: true })
  writeFileSync(join(root, "workspace/深/rel.txt"), "deep-node")
}

async function runMain(): Promise<void> {
  root = mkdtempSync(join(scratch, "waffle-preopen-test-"))
  temporary = join(root, "tmp")
  mkdirSync(temporary)
  const interrupt = () => {
    controller.abort(new Error("wasi-libc run interrupted"))
  }
  process.on("SIGINT", interrupt)
  process.on("SIGTERM", interrupt)

  const devSysrootActive = Boolean(process.env.WAFFLE_DEV_SYSROOT)
  const cache = devSysrootActive ? undefined : process.env.WASI_LIBC_FIXTURE_CACHE
  fixtures = cache && existsSync(cache) ? cache : root
  const fixtureNames = [
    "patched.wasm",
    "patched-start.wasm",
    "stock.wasm",
    "stock-start.wasm",
    "socket.wasm",
    "wasi-command-guest.wasm",
    "command-cwd-c.wasm",
    "command-cwd-c-opt.wasm",
    "command-cwd-rust.wasm",
    "command-cwd-rust-opt.wasm",
    "reactor-cwd.wasm",
    "posix-modes.wasm",
    "posix-modes-native",
    "posix-modes-plain.wasm",
    "signal-guest.wasm",
    "signal-members.wasm",
    "signal-pthreads.wasm",
    "abort-guest.wasm",
    "abort-command.wasm",
    "libc-process.wasm",
    "libc-process-native",
    "process-groups.wasm",
    "tty-libc.wasm",
    "job-control-shell.wasm",
    "tty-rust-layout.wasm",
    "libc-posix-spawn-exec.wasm",
    "libc-posix-spawn-exec-native",
    "libc-spawn-startup-obs.wasm",
    "spawn-builders-stock.wasm",
    "libc-cloexec-stock.wasm",
    "libc-sockets.wasm",
    "libc-udp.wasm",
    "libc-udp-egress.wasm",
    "libc-dns.wasm",
    "libc-udp-relay.wasm",
    "libc-egress-spawner.wasm",
    "libc-sockets-stock.wasm",
    "libc-sockets-gc-unused.wasm",
    "libc-sockets-pair-only.wasm",
    "kill-only.wasm",
    "kill-only-reordered.wasm",
    "kill-only-cwd.wasm",
    sjljLegacyArtifact,
  ].concat(
    rustSysrootFixtureFiles().map((name) => join(rustSysrootBundle, name)),
    forkCachedArtifacts,
    [`${s2bSignalFixture}-native`, "s3-sleep-waffle.wasm", "s3-sleep-stock.wasm"],
    (nativeComparedFixtures as readonly string[])
      .concat([
        sjljFixture,
        s1bSignalFixture,
        s2aSignalFixture,
        s3TimersFixture,
        procThreadsFixture,
      ])
      .flatMap((name) => [`${name}.wasm`, `${name}-native`]),
  )
  try {
    await runLibcPhases({
      signal: controller.signal,
      setup: runSetupPhase,
      verify: runVerificationPhase,
      publishCache: async () => {
        if (!cache || fixtures !== root) return
        await publishFixtureCacheStaged({
          sourceDir: root,
          cacheDir: cache,
          files: fixtureNames,
          signal: controller.signal,
        })
      },
    })
  } finally {
    process.removeListener("SIGINT", interrupt)
    process.removeListener("SIGTERM", interrupt)
    if (safeToRemove) rmSync(root, { recursive: true, force: true })
    else console.error(`Cleanup did not finish; retained scratch: ${root}`)
  }
}

if (import.meta.main) {
  if (process.argv[2] === "--tool-op") {
    runToolOp(JSON.parse(process.argv[3]!) as ToolOp)
  } else {
    await runMain()
  }
}

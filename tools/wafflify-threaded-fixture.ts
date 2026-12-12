// Builds the threaded fork fixture that the Wafflify shape tests read:
//
//   WASI_SDK_PATH=<wasi-sdk 34> WASM_OPT=<Binaryen 133 wasm-opt> \
//     bun tools/wafflify-threaded-fixture.ts OUTDIR
//   WAFFLIFY_THREADED_FIXTURE=OUTDIR \
//     cargo test --manifest-path crates/Cargo.toml -p wafflify --lib threaded -- --include-ignored
//
// OUTDIR must not exist. It receives `linked.wasm` from the pinned threads sysroot and LTO, and
// `optimized.wasm`, the same module after the production wasm-opt pass. The link writes its
// map, input trace, archive extraction reasons, collected sections and the resolution of the
// libc symbols that own locks or fork state. `receipt.json` records the digests of every input
// and output. Paths are written relative to `$WASI_SDK_PATH`, `$SYSROOT`, `$OUT` and `$CHECKOUT`, so two builds
// with the same pins produce identical files.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import {
  pinnedFixtureSysroot,
  pinnedSysrootIdentity,
} from "../packages/waffle/scripts/fixture-sysroot.ts"
import {
  PROGRAM_MAX_MEMORY_BYTES,
  WASI_THREADS_TARGET,
  VerificationMode,
  verifyWasiGuest,
  wasiBuildConfiguration,
} from "./program-build-tools.ts"
import { optimizeProgram, programCOptimizationFlags } from "./program-optimize.ts"

const root = resolve(import.meta.dirname, "..")
const waffle = resolve(root, "packages/waffle")
const source = "tools/fixtures/threaded-fork-roots.c"
const continuationFlag = "-D_WAFFLE_CONTINUATION_FORK"
const Output = {
  Object: "threaded-fork-roots.o",
  Linked: "linked.wasm",
  Optimized: "optimized.wasm",
  Map: "link.map",
  Trace: "link-trace.txt",
  WhyExtract: "why-extract.tsv",
  Collected: "collected-sections.txt",
  Symbols: "symbols.txt",
  Receipt: "receipt.json",
} as const
const Placeholder = {
  Sdk: "$WASI_SDK_PATH",
  Sysroot: "$SYSROOT",
  Out: "$OUT",
  Root: "$CHECKOUT",
} as const
// Imports the fixture exists to exercise: the suspend leaf and thread creation.
const requiredImports = ["wafflify.suspend", "wasi.thread-spawn"]
/**
 * Symbols whose final definition decides which libc lock and fork paths the image keeps: weak
 * creation gates and thread-list fallbacks, the cwd and preopen hooks, stdio, the allocator, exit
 * lists and the continuation object's fork handlers.
 */
const tracedSymbols = [
  "__acquire_ptc",
  "__release_ptc",
  "__inhibit_ptc",
  "__tl_lock",
  "__tl_unlock",
  "__tl_sync",
  "__pthread_tsd_run_dtors",
  "__do_orphaned_stdio_locks",
  "__unlist_locked_file",
  "__stdio_exit",
  "__ofl_lock",
  "__ofl_unlock",
  "__lockfile",
  "__unlockfile",
  "__lock",
  "__unlock",
  "__locale_lock",
  "__funcs_on_exit",
  "__funcs_on_quick_exit",
  "__waffle_init_command_cwd",
  "__waffle_getcwd_hook",
  "__waffle_chdir_hook",
  "__waffle_fchdir_hook",
  "__waffle_find_relpath_alloc",
  "__wasilibc_populate_preopens",
  "__wasilibc_cwd_lock",
  "__wasilibc_cwd_unlock",
  "malloc",
  "free",
  "dlmalloc",
  "dlfree",
  "pthread_create",
  "pthread_atfork",
  "__copy_tls",
  "__init_tp",
  "__wasm_init_tls",
  "__wasi_thread_start_C",
  "fork",
  "__fork_prepare",
  "__fork_unlock",
  "__fork_complete",
  "__waffle_fork_arena",
  "__waffle_fork_longjmp",
  "__waffle_signal_dispatch",
]

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`

function compilerEnvironment(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, LANG: "C", LC_ALL: "C", TZ: "UTC" }
}

function freshOutput(argument: string | undefined): string {
  assert.ok(
    argument && isAbsolute(argument),
    "usage: wafflify-threaded-fixture.ts /absolute/OUTDIR",
  )
  const output = resolve(argument)
  assert.ok(!existsSync(output), `${output} must not exist`)
  mkdirSync(dirname(output), { recursive: true })
  const parent = realpathSync(dirname(output))
  assert.ok(
    !`${parent}/`.startsWith(`${realpathSync(root)}/`),
    "OUTDIR must be outside the checkout",
  )
  mkdirSync(output)
  return realpathSync(output)
}

function relativize(text: string, paths: ReadonlyMap<string, string>): string {
  let result = text
  for (const [path, placeholder] of paths) result = result.replaceAll(path, placeholder)
  return result
}

/** Every file the linker reports reading, with its digest. Archive members name their archive. */
function traceInputs(trace: string, paths: ReadonlyMap<string, string>) {
  const files = new Set<string>()
  for (const line of trace.split("\n")) {
    const path = line.trim().replace(/\(.*\)$/, "")
    if (path && existsSync(path) && statSync(path).isFile()) files.add(realpathSync(path))
  }
  return Array.from(files, (path) => ({
    path: relativize(path, paths),
    sha256: sha256(readFileSync(path)),
  })).toSorted((left, right) => left.path.localeCompare(right.path, "en"))
}

function run(command: string, args: readonly string[]) {
  return execFileSync(command, args, {
    cwd: root,
    env: compilerEnvironment(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 300_000,
    maxBuffer: 64 << 20,
  })
}

/** The linker's stdout and stderr together: `--trace`, `--trace-symbol` and collected sections. */
function link(command: string, args: readonly string[]) {
  const result = Bun.spawnSync([command].concat(args), {
    cwd: root,
    env: compilerEnvironment(),
    stdout: "pipe",
    stderr: "pipe",
  })
  const stdout = result.stdout.toString()
  const stderr = result.stderr.toString()
  assert.equal(result.exitCode, 0, `link failed\n${stderr}`)
  return { stdout, stderr }
}

async function build(output: string) {
  const sdk = realpathSync(process.env.WASI_SDK_PATH ?? "/work/cache/wasi-sdk-34.0-x86_64-linux")
  const sysroot = await pinnedFixtureSysroot(WASI_THREADS_TARGET, undefined)
  const config = wasiBuildConfiguration(
    { root, waffle, target: WASI_THREADS_TARGET },
    { commandCwd: true },
  )
  assert.equal(realpathSync(config.sysroot), sysroot.path, "sysroot path changed")
  const paths = new Map([
    [output, Placeholder.Out],
    [sysroot.path, Placeholder.Sysroot],
    [sdk, Placeholder.Sdk],
    [realpathSync(root), Placeholder.Root],
  ])
  const clang = join(sdk, "bin/clang")
  const target = [`--target=${WASI_THREADS_TARGET}`, `--sysroot=${sysroot.path}`, "-pthread"]
  const compileFlags = config.cFlags.concat(programCOptimizationFlags, continuationFlag)
  const object = join(output, Output.Object)
  run(clang, target.concat(compileFlags, ["-c", source, "-o", object]))
  const objects = [
    config.processObject,
    join(dirname(config.processObject), "waffle-continuation-fork.o"),
  ]
  const linkFlags = config.cLinkFlags.concat(
    "-Wl,--import-memory",
    "-Wl,--shared-memory",
    `-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`,
    "-Wl,--export=__waffle_fork_arena",
  )
  const evidence = [
    `-Wl,-Map=${join(output, Output.Map)}`,
    "-Wl,--trace",
    `-Wl,--why-extract=${join(output, Output.WhyExtract)}`,
    "-Wl,--print-gc-sections",
  ].concat(tracedSymbols.map((symbol) => `-Wl,--trace-symbol=${symbol}`))
  const linked = join(output, Output.Linked)
  const linkArgs = target.concat(programCOptimizationFlags, [object], objects, linkFlags)
  const { stdout, stderr } = link(clang, linkArgs.concat(evidence, ["-o", linked]))
  const lines = stdout.concat(stderr).split("\n")
  const collected = lines.filter((line) => line.includes("removing unused section"))
  const symbols = lines.filter((line) =>
    /: (reference to|definition of|lazy definition of) /.test(line),
  )
  writeFileSync(join(output, Output.Trace), relativize(stdout, paths))
  writeFileSync(join(output, Output.Collected), relativize(collected.join("\n"), paths))
  writeFileSync(join(output, Output.Symbols), relativize(symbols.toSorted().join("\n"), paths))
  for (const name of [Output.Map, Output.WhyExtract]) {
    const file = join(output, name)
    writeFileSync(file, relativize(readFileSync(file, "utf8"), paths))
  }
  const derivation = optimizeProgram({
    source: linked,
    destination: join(output, Output.Optimized),
    verifyInput: (path) => verifyFixture(path),
    verify: (path) => verifyFixture(path),
  })
  const version = (tool: string) => relativize(run(join(sdk, "bin", tool), ["--version"]), paths)
  const identity = (name: string) => {
    const bytes = readFileSync(join(output, name))
    return { path: name, size: bytes.length, sha256: sha256(bytes) }
  }
  const receipt = {
    source: { path: source, sha256: sha256(readFileSync(resolve(root, source))) },
    producer: {
      path: "tools/wafflify-threaded-fixture.ts",
      sha256: sha256(readFileSync(import.meta.path)),
    },
    target: WASI_THREADS_TARGET,
    sdk: readFileSync(join(sdk, "VERSION"), "utf8"),
    clang: version("clang"),
    linker: version("wasm-ld"),
    sysroot: pinnedSysrootIdentity(WASI_THREADS_TARGET),
    compile: target.concat(compileFlags).map((flag) => relativize(flag, paths)),
    link: linkArgs.map((flag) => relativize(flag, paths)),
    inputs: traceInputs(stdout, paths),
    outputs: Array.from(
      [Output.Object, Output.Linked, Output.Optimized, Output.Map, Output.Trace, Output.WhyExtract],
      identity,
    ).concat([Output.Collected, Output.Symbols].map(identity)),
    optimizer: derivation,
  }
  writeFileSync(join(output, Output.Receipt), json(receipt))
  return receipt
}

function verifyFixture(path: string) {
  verifyWasiGuest(path, {
    target: WASI_THREADS_TARGET,
    commandCwd: VerificationMode.Shared,
    requiredImports,
  })
  const exports = WebAssembly.Module.exports(new WebAssembly.Module(readFileSync(path)))
  const names = new Set(exports.map((entry) => entry.name))
  assert.ok(names.has("_start") && names.has("wasi_thread_start"), `${path}: missing a root`)
}

if (import.meta.main) {
  const receipt = await build(freshOutput(process.argv[2]))
  console.log(json(receipt.outputs))
}

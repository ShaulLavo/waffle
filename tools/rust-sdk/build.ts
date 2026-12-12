import assert from "node:assert/strict"
import { basename, dirname, join, resolve } from "node:path"
import { readFile, realpath } from "node:fs/promises"
import { pinnedFixtureSysroot } from "../../packages/waffle/scripts/fixture-sysroot.ts"
import { runOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { wasiBuildConfiguration, cargoTargetVariables } from "../program-build-tools.ts"
import { WASI_THREADS_TARGET, type WasiTarget } from "../wasi-libc-install.ts"
import { RUST_NIGHTLY, writeWaffleTarget } from "./target.ts"

const root = resolve(import.meta.dir, "../..")
const waffle = join(root, "packages/waffle")

async function commandToolchain(directory: string, target: WasiTarget) {
  const installed = await pinnedFixtureSysroot(target, undefined)
  const config = wasiBuildConfiguration(
    { root, waffle, target },
    { commandCwd: true, sockets: true },
  )
  assert.equal(installed.path, await realpath(config.sysroot))
  const spec = await writeWaffleTarget(directory, target)
  const stem = basename(spec, ".json")
  const names = cargoTargetVariables(stem)
  const lib = dirname(config.processObject)
  const threaded = target === WASI_THREADS_TARGET
  const sysroot = `--sysroot=${installed.path}`
  const cFlags = [`--target=${target}`, sysroot].concat(config.cFlags)
  const link = [
    sysroot,
    "-Wl,--fatal-warnings",
    config.processObject,
    join(lib, "waffle-locks.o"),
  ].concat(config.cLinkFlags)
  if (threaded) {
    cFlags.push("-pthread")
    // --undefined extracts archive members, but section GC drops an unused spawn import.
    link.push("-pthread", "-Wl,--export=__wasi_thread_spawn,--export=wasi_thread_start")
  }
  const map = join(directory, `${stem}.map`)
  link.push(`-Wl,-Map,${map}`)
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    CARGO_HOME: process.env.CARGO_HOME,
    RUSTUP_HOME: process.env.RUSTUP_HOME,
    TMPDIR: directory,
    WAFFLE_C_SYSROOT: installed.path,
    CARGO_TARGET_DIR: join(directory, "target"),
    CARGO_ENCODED_RUSTFLAGS: link.map((arg) => `-Clink-arg=${arg}`).join("\x1f"),
    [names.linker]: config.linker,
    [names.cc]: config.linker,
    [names.ar]: join(config.sdk, "bin/llvm-ar"),
    [names.cflags]: cFlags.join(" "),
  }
  return { spec, stem, env, map, lib }
}

export async function buildMixed(directory: string, target: WasiTarget, cwd: string) {
  const { spec, stem, env, map, lib } = await commandToolchain(directory, target)
  await runOwned(
    [
      "rustup",
      "run",
      RUST_NIGHTLY,
      "cargo",
      "-Zjson-target-spec",
      "-Zbuild-std=core",
      "build",
      "--locked",
      "--target",
      spec,
    ],
    { cwd, env },
  )
  const symbols = await readFile(map, "utf8")
  const starts = symbols.split("\n").filter((line) => line.endsWith(":(_start)"))
  assert.equal(starts.length, 1)
  assert.ok(starts[0]?.endsWith(`${lib}/crt1-command.o:(_start)`))
  assert.ok(symbols.includes(`${lib}/libc.a(__main_void.c.obj):(__main_void)`))
  assert.ok(symbols.includes(":(__main_argc_argv)"))
  assert.ok(symbols.includes(":(check_command)"))
  for (const line of symbols.split("\n")) {
    if (line.includes("/libc.a(")) assert.ok(line.includes(`${lib}/libc.a(`), line)
  }
  return new Uint8Array(await readFile(join(directory, "target", stem, "debug/mixed-command.wasm")))
}

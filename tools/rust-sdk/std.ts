import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { runOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { THREAD_MAX_MEMORY_PAGES } from "../../packages/waffle/memory/platform.ts"
import { VerificationMode, verifyWasiGuest } from "../program-build-tools.ts"
import { WASI_THREADS_TARGET, type WasiTarget } from "../wasi-libc-install.ts"
import { commandToolchain, verifyLink } from "./build.ts"
import { stageLibrary } from "./library.ts"

export const profiles = ["debug", "release"] as const

interface Command {
  readonly project: string
  readonly bin: string
  readonly profile: (typeof profiles)[number]
  /** Access the SDK binding directly for observations that std cannot express. */
  readonly libc?: boolean
}

export async function stdCommands(directory: string, target: WasiTarget) {
  const { cargo, rustc, libc } = await stageLibrary(directory)
  const { spec, stem, env, map, lib } = await commandToolchain(directory, target)
  const build = [
    cargo,
    "-Zjson-target-spec",
    "-Zbuild-std=std,panic_abort",
    "-Zbuild-std-features=",
    "build",
    "--locked",
    "--target",
    spec,
  ]
  // Link one binary at a time so the map describes the command under test.
  return async (command: Command) => {
    const { bin, profile, project } = command
    const args = build.concat("--bin", bin)
    if (command.libc) args.push("--config", `patch.crates-io.libc.path=${JSON.stringify(libc)}`)
    if (profile === "release") args.push("--release")
    await runOwned(args, { cwd: join(import.meta.dir, project), env: { ...env, RUSTC: rustc } })
    const symbols = await verifyLink(map, lib)
    assert.ok(symbols.includes(`${lib}/waffle-process.o:(__waffle_fill_stdio)`))
    const path = join(directory, "target", stem, profile, `${bin}.wasm`)
    if (target === WASI_THREADS_TARGET) {
      verifyWasiGuest(path, {
        target,
        commandCwd: VerificationMode.Shared,
        threadMaximumPages: THREAD_MAX_MEMORY_PAGES,
      })
    }
    return new Uint8Array(await readFile(path))
  }
}

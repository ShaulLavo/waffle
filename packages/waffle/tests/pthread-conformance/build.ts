import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { wasiBuildConfiguration } from "../../../../tools/program-build-tools.ts"
import { cThreadCompilerEnvironment } from "../../scripts/build-c-thread-fixture.ts"
import { pinnedFixtureSysroot } from "../../scripts/fixture-sysroot.ts"
import { CommandCleanupError, startOwned } from "../../scripts/owned-command.ts"

const cases = {
  sync: { locks: 0, conditions: 0, storage: 0, detach: 0 },
  io: { pipe: 0, replace: 0, offsets: 0, append: 0 },
  process: { spawn: 0, exit: 31, _exit: 32 },
} as const

type Oracle = { mode: string; code: number; stdout: number[] }
export type Fixture = { program: string; wasm: Uint8Array<ArrayBuffer>; oracle: Oracle[] }

async function invoke(command: string[], cwd: string, code: number, signal: AbortSignal) {
  const stdout: number[] = []
  const result = await startOwned(command, {
    cwd,
    env: cThreadCompilerEnvironment(process.env),
    signal,
    output: "pipe",
    onStdout(chunk) {
      for (const byte of chunk) stdout.push(byte)
    },
    timeoutMs: 60_000,
  }).result
  if (result.stopped || result.exitCode !== code)
    throw new Error(
      `${command.join(" ")} expected ${code}, got ${result.exitCode}\n${new TextDecoder().decode(Uint8Array.from(stdout))}${result.stderr}`,
    )
  return stdout
}

async function compile(directory: string, signal: AbortSignal) {
  const target = "wasm32-wasip1-threads"
  const waffle = resolve(import.meta.dir, "../..")
  const { path: sysroot } = await pinnedFixtureSysroot(target, signal)
  const config = wasiBuildConfiguration({ root: resolve(waffle, "../.."), waffle, target, sysroot })
  const fixtures: Fixture[] = []
  for (const [program, modes] of Object.entries(cases)) {
    const input = join(import.meta.dir, program + ".c")
    const flags = ["-O2", "-pthread", "-Wall", "-Werror", input]
    const wasm = program + ".wasm"
    await invoke(["cc"].concat(flags, ["-o", program]), directory, 0, signal)
    await invoke(
      [config.linker, `--target=${target}`, `--sysroot=${sysroot}`].concat(flags, [
        "-Wl,--import-memory",
        "-Wl,--shared-memory",
        "-Wl,--max-memory=1073741824",
        config.commandCwdObject,
        config.processObject,
        "-o",
        wasm,
      ]),
      directory,
      0,
      signal,
    )
    const oracle: Oracle[] = []
    for (const [mode, code] of Object.entries(modes)) {
      const stdout = await invoke([join(directory, program), mode], directory, code, signal)
      if (!stdout.length) throw new Error(`Missing Linux output for ${mode}`)
      oracle.push({ mode, code, stdout })
    }
    fixtures.push({ program, wasm: new Uint8Array(readFileSync(join(directory, wasm))), oracle })
  }
  return fixtures
}

// Compile and retire all native processes before opening a page. Only the bytes cross that boundary.
export async function buildFixtures(): Promise<Fixture[]> {
  if (process.platform !== "linux") throw new Error("The pthread oracle requires Linux")
  const controller = new AbortController()
  const stop = () => controller.abort()
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
  const directory = mkdtempSync(join(process.env.PROCESS_SCRATCH_ROOT ?? tmpdir(), "pthread-"))
  for (const signal of signals) process.on(signal, stop)
  try {
    const fixtures = await compile(directory, controller.signal)
    rmSync(directory, { recursive: true })
    return fixtures
  } catch (error) {
    if (!(error instanceof CommandCleanupError)) rmSync(directory, { recursive: true, force: true })
    throw error
  } finally {
    for (const signal of signals) process.off(signal, stop)
  }
}

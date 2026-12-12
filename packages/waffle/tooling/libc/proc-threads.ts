import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ProcessExitKind } from "../../proc/types.ts"
import { runLibcGuestFixture } from "../../tests/libc-guest-runner.ts"
import { pinnedFixtureSysroot } from "../../scripts/fixture-sysroot.ts"

export const procThreadsFixture = "libc-proc-threads"

/** The pthread probe uses the same Waffle startup and shared-memory contract as threads-c. */
export async function buildProcThreads(options: {
  readonly repo: string
  readonly root: string
  readonly sdk: string
  readonly signal: AbortSignal
  readonly run: (command: string[]) => Promise<void>
}): Promise<void> {
  const { repo, root, sdk, signal, run } = options
  const target = "wasm32-wasip1-threads"
  const sysroot = await pinnedFixtureSysroot(target, signal)
  const source = join(repo, `tests/fixtures/${procThreadsFixture}.c`)
  await run([
    join(sdk, "bin/clang"),
    `--target=${target}`,
    `--sysroot=${sysroot.path}`,
    "-pthread",
    "-O2",
    "-Wall",
    "-Werror",
    source,
    join(sysroot.path, "lib", target, "waffle-command-cwd.o"),
    "-Wl,--import-memory",
    "-Wl,--shared-memory",
    "-Wl,--initial-memory=1114112",
    "-Wl,--max-memory=1073741824",
    "-o",
    join(root, `${procThreadsFixture}.wasm`),
  ])
  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-pthread",
    "-Wall",
    "-Werror",
    source,
    "-o",
    join(root, `${procThreadsFixture}-native`),
  ])
}

/** Run the threaded guest before the other host commands take the runtime. */
export async function runProcThreads(repo: string, fixtures: string): Promise<void> {
  const result = await runLibcGuestFixture(
    fixtures,
    `${procThreadsFixture}.wasm`,
    "/bin/proc-threads",
  )
  const expected = readFileSync(join(repo, `tests/fixtures/${procThreadsFixture}.expected`), "utf8")
  const decoder = new TextDecoder()
  assert.equal(decoder.decode(result.stderr.bytes), "")
  assert.equal(decoder.decode(result.stdout.bytes), expected)
  assert.equal(result.exit?.kind, ProcessExitKind.EXITED)
  assert.equal(result.exit?.code, 0)
}

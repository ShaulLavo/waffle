import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ProcessExitKind } from "../../proc/types.ts"
import { runLibcGuestFixture } from "../../tests/libc-guest-runner.ts"
import { pinnedFixtureSysroot } from "../../scripts/fixture-sysroot.ts"

const target = "wasm32-wasip1-threads"

/** A pthread C fixture: built natively and as a Waffle command, both print `<name>.expected`. */
interface ThreadFixture {
  readonly name: string
  /** Where the runtime registers the guest; a guest that spawns itself finds it by `argv[0]`. */
  readonly programPath: string
  /** The sysroot's Waffle objects the guest links. */
  readonly objects: readonly string[]
  readonly memoryFlags: readonly string[]
}

const fixtures: readonly ThreadFixture[] = [
  // The pthread probe uses the same Waffle startup and shared-memory contract as threads-c.
  {
    name: "libc-proc-threads",
    programPath: "/bin/proc-threads",
    objects: ["waffle-command-cwd.o"],
    memoryFlags: ["-Wl,--initial-memory=1114112", "-Wl,--max-memory=1073741824"],
  },
  // Each thread's own mask across nested pthread creation and posix_spawn.
  {
    name: "thread-signal-mask",
    programPath: "/bin/thread-signal-mask",
    objects: ["waffle-process.o"],
    memoryFlags: ["-Wl,--max-memory=268435456"],
  },
]

/** The names of the pthread fixtures, for the native oracle and the fixture cache. */
export const threadFixtures: readonly string[] = fixtures.map(({ name }) => name)

export async function buildThreadFixtures(options: {
  readonly repo: string
  readonly root: string
  readonly sdk: string
  readonly signal: AbortSignal
  readonly run: (command: string[]) => Promise<void>
}): Promise<void> {
  const { repo, root, sdk, signal, run } = options
  const sysroot = await pinnedFixtureSysroot(target, signal)
  for (const fixture of fixtures) {
    const source = join(repo, `tests/fixtures/${fixture.name}.c`)
    await run(
      [
        join(sdk, "bin/clang"),
        `--target=${target}`,
        `--sysroot=${sysroot.path}`,
        "-pthread",
        "-O2",
        "-Wall",
        "-Werror",
        source,
      ].concat(
        fixture.objects.map((object) => join(sysroot.path, "lib", target, object)),
        ["-Wl,--import-memory", "-Wl,--shared-memory"],
        fixture.memoryFlags,
        ["-o", join(root, `${fixture.name}.wasm`)],
      ),
    )
    await run([
      process.env.CC ?? "cc",
      "-O2",
      "-pthread",
      "-Wall",
      "-Werror",
      source,
      "-o",
      join(root, `${fixture.name}-native`),
    ])
  }
}

/** Run the threaded guests before the other host commands take the runtime. */
export async function runThreadFixtures(repo: string, built: string): Promise<void> {
  const decoder = new TextDecoder()
  for (const fixture of fixtures) {
    const result = await runLibcGuestFixture(built, `${fixture.name}.wasm`, fixture.programPath)
    const expected = readFileSync(join(repo, `tests/fixtures/${fixture.name}.expected`), "utf8")
    assert.equal(decoder.decode(result.stderr.bytes), "", fixture.name)
    assert.equal(decoder.decode(result.stdout.bytes), expected, fixture.name)
    assert.equal(result.exit?.kind, ProcessExitKind.EXITED, fixture.name)
    assert.equal(result.exit?.code, 0, fixture.name)
  }
}

import assert from "node:assert/strict"
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { wasiSjljCompileFlags, wasiSjljLinkFlags } from "../../../tools/program-build-tools.ts"
import { pinnedFixtureSysroot } from "../scripts/fixture-sysroot.ts"
import type { OwnedResult } from "../scripts/owned-command.ts"

export interface SignalFixtureBuildContext {
  readonly repo: string
  readonly root: string
  readonly sdk: string
  readonly signal: AbortSignal
  readonly s1bSignalFixture: string
  readonly s2aSignalFixture: string
  readonly s2bSignalFixture: string
  readonly s3TimersFixture: string
  readonly run: (command: string[], env?: NodeJS.ProcessEnv) => Promise<void>
  readonly capture: (command: string[], cwd?: string, timeoutMs?: number) => Promise<OwnedResult>
  readonly assertCompleted: (result: OwnedResult) => void
}

// The signal guest links libc's signal calls; the abort guest calls abort alone, once as a
// stock link and once as a Waffle command. A guest still built for the old emulation, with
// `-D_WASI_EMULATED_SIGNAL -lwasi-emulated-signal`, links the same libc.a implementations: the
// define changes nothing and the archive is empty.
export async function buildSignalFixtures(
  ctx: SignalFixtureBuildContext,
  sysroot: string,
  commandCwdObject: string,
): Promise<void> {
  const { repo, root, sdk, run, capture, assertCompleted } = ctx
  const clang = [
    join(sdk, "bin/clang"),
    "--target=wasm32-wasip1",
    `--sysroot=${sysroot}`,
    "-O2",
    "-Wl,--max-memory=268435456",
  ]
  await run(
    clang.concat([
      "-Wall",
      "-Werror",
      join(repo, "tests/fixtures/signal-members.c"),
      "-o",
      join(root, "signal-members.wasm"),
    ]),
  )
  const target = "wasm32-wasip1-threads"
  const threads = await pinnedFixtureSysroot(target, ctx.signal)
  await run([
    join(sdk, "bin/clang"),
    `--target=${target}`,
    `--sysroot=${threads.path}`,
    "-pthread",
    "-Wall",
    "-Werror",
    "-O2",
    "-Wl,--import-memory,--shared-memory,--max-memory=268435456",
    "-Wl,--wrap=__waffle_runtime_signal,--wrap=__waffle_runtime_claim_signal",
    join(repo, "tests/fixtures/signal-pthreads.c"),
    "-o",
    join(root, "signal-pthreads.wasm"),
  ])
  const source = join(repo, "tests/fixtures/signal-guest.c")
  // Same basename: the linker records the output's name in the name section.
  const emulated = join(root, "emulated/signal-guest.wasm")
  mkdirSync(join(root, "emulated"))
  await run(clang.concat([source, "-o", join(root, "signal-guest.wasm")]))
  await run(
    clang.concat(["-D_WASI_EMULATED_SIGNAL", source, "-lwasi-emulated-signal", "-o", emulated]),
  )
  assert.deepEqual(
    readFileSync(emulated),
    readFileSync(join(root, "signal-guest.wasm")),
    "-D_WASI_EMULATED_SIGNAL -lwasi-emulated-signal changed the signal guest",
  )
  const archive = join(sysroot, "lib/wasm32-wasip1/libwasi-emulated-signal.a")
  const symbols = await capture([join(sdk, "bin/llvm-nm"), "--format=just-symbols", archive])
  assertCompleted(symbols)
  const defined = symbols.stdout.split("\n").filter((line) => line && !line.endsWith(":"))
  assert.deepEqual(defined, [], `${archive} must stay empty`)
  await run(
    clang.concat([
      join(repo, "tests/fixtures/abort-guest.c"),
      "-o",
      join(root, "abort-guest.wasm"),
    ]),
  )
  await run(
    clang.concat([
      join(repo, "tests/fixtures/abort-guest.c"),
      commandCwdObject,
      "-o",
      join(root, "abort-command.wasm"),
    ]),
  )
  const processObject = join(sysroot, "lib/wasm32-wasip1/waffle-process.o")
  const socketsObject = join(sysroot, "lib/wasm32-wasip1/waffle-sockets.o")
  const s1bSource = join(repo, `tests/fixtures/${ctx.s1bSignalFixture}.c`)
  await run(
    clang.concat(
      ["-Wall", "-Werror"],
      wasiSjljCompileFlags,
      [s1bSource, commandCwdObject, processObject, socketsObject],
      wasiSjljLinkFlags,
      ["-o", join(root, `${ctx.s1bSignalFixture}.wasm`)],
    ),
  )
  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-Wall",
    "-Werror",
    s1bSource,
    "-o",
    join(root, `${ctx.s1bSignalFixture}-native`),
  ])
  const s2aSource = join(repo, `tests/fixtures/${ctx.s2aSignalFixture}.c`)
  await run(
    clang.concat(
      ["-Wall", "-Werror"],
      [s2aSource, commandCwdObject, processObject],
      ["-o", join(root, `${ctx.s2aSignalFixture}.wasm`)],
    ),
  )
  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-Wall",
    "-Werror",
    s2aSource,
    "-o",
    join(root, `${ctx.s2aSignalFixture}-native`),
  ])
  const s2bSource = join(repo, `tests/fixtures/${ctx.s2bSignalFixture}.c`)
  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-Wall",
    "-Werror",
    s2bSource,
    "-o",
    join(root, `${ctx.s2bSignalFixture}-native`),
  ])
  const s3Source = join(repo, `tests/fixtures/${ctx.s3TimersFixture}.c`)
  await run(
    clang.concat(
      ["-Wall", "-Werror", "-ffunction-sections", "-Wl,--gc-sections"],
      [s3Source, commandCwdObject, processObject],
      ["-o", join(root, `${ctx.s3TimersFixture}.wasm`)],
    ),
  )
  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-Wall",
    "-Werror",
    s3Source,
    "-lrt",
    "-o",
    join(root, `${ctx.s3TimersFixture}-native`),
  ])
  const sleepOnlySource = join(repo, "tests/fixtures/s3-sleep-only.c")
  await run(
    clang.concat(
      ["-Wall", "-Werror", "-ffunction-sections", "-Wl,--gc-sections"],
      [sleepOnlySource, processObject],
      ["-o", join(root, "s3-sleep-waffle.wasm")],
    ),
  )
  await run(
    clang.concat(
      ["-Wall", "-Werror", "-ffunction-sections", "-Wl,--gc-sections"],
      [sleepOnlySource],
      ["-o", join(root, "s3-sleep-stock.wasm")],
    ),
  )
}

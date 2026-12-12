import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { inspectDefaultLauncherAbi } from "../../packages/waffle/core/preview1-abi.ts"
import { defineProgramPackage, installPrograms } from "../../packages/waffle/programs/index.ts"
import { createRuntime } from "../../packages/waffle/runtime.ts"
import { runOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { WASI_TARGETS, WASI_THREADS_TARGET, type WasiTarget } from "../wasi-libc-install.ts"
import { commandToolchain, verifyLink } from "./build.ts"
import { stageLibrary } from "./library.ts"

const command = "/bin/abi"

async function checkAbi(bytes: Uint8Array<ArrayBuffer>) {
  assert.deepEqual(inspectDefaultLauncherAbi(bytes, { rewritten: false }), { valid: true })
  const runtime = createRuntime()
  try {
    await runtime.filesystem.mkdirp("/work")
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "abi",
        programs: [{ path: command, source: async () => bytes }],
      }),
    ])
    const result = await runtime.run(command, [], { cwd: "/work", deadlineMs: 60_000 })
    expect(new TextDecoder().decode(result.stderr.bytes)).toBe("")
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(new TextDecoder().decode(result.stdout.bytes)).toBe("waffle-libc-abi ok\n")
  } finally {
    await runtime.dispose()
  }
}

async function buildAbi(
  directory: string,
  sdk: Awaited<ReturnType<typeof stageLibrary>>,
  target: WasiTarget,
) {
  const local =
    target === WASI_THREADS_TARGET
      ? process.env.WAFFLE_DEV_THREADS_SYSROOT
      : process.env.WAFFLE_DEV_SYSROOT
  const { spec, stem, env, map, lib } = await commandToolchain(directory, target, local)
  const build = [
    sdk.cargo,
    "-Zjson-target-spec",
    "-Zbuild-std=core",
    "--config",
    `patch.crates-io.libc.path=${JSON.stringify(sdk.libc)}`,
    "build",
    "--locked",
    "--target",
    spec,
  ]
  const project = {
    cwd: join(import.meta.dir, "abi"),
    env: { ...env, RUSTC: sdk.rustc, WAFFLE_LIBC_SOURCE: sdk.libc },
  }
  for (const profile of ["debug", "release"]) {
    await runOwned(profile === "debug" ? build : build.concat("--release"), project)
    await verifyLink(map, lib)
    const bytes = new Uint8Array(
      await readFile(join(directory, "target", stem, profile, "waffle-libc-abi.wasm")),
    )
    await checkAbi(bytes)
  }
}

test("Rust libc matches the installed C ABI on private and threaded Workers", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-abi-"))
  try {
    const sdk = await stageLibrary(scratch)
    for (const target of WASI_TARGETS) await buildAbi(scratch, sdk, target)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}, 1_200_000)

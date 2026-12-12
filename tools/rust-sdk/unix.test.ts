import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { inspectDefaultLauncherAbi } from "../../packages/waffle/core/preview1-abi.ts"
import { Signal } from "../../packages/waffle/proc/types.ts"
import { defineProgramPackage, installPrograms } from "../../packages/waffle/programs/index.ts"
import { createRuntime } from "../../packages/waffle/runtime.ts"
import { runOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { runCommandCwdIntegration } from "../../packages/waffle/tests/fixtures/command-cwd-integration.ts"
import { DEFAULT_WASI_TARGET } from "../wasi-libc-install.ts"
import { commandToolchain, verifyLink } from "./build.ts"
import { stageLibrary } from "./library.ts"

const args = ["", "café"]
const options = { cwd: "/work", env: { PWD: "/forged" } }
const command = "/bin/unix"
const ok = { kind: "exited", code: 0 }

async function testPrivateCommand(guestBytes: Uint8Array<ArrayBuffer>) {
  const runtime = createRuntime()
  try {
    await runtime.filesystem.mkdirp(options.cwd)
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "unix",
        programs: [{ path: command, source: async () => guestBytes }],
      }),
    ])
    const decoder = new TextDecoder()
    const run = await runtime.run(command, args, { ...options, deadlineMs: 120_000 })
    expect(decoder.decode(run.stderr.bytes)).toBe("")
    expect(run.exit).toMatchObject(ok)
    expect(decoder.decode(run.stdout.bytes)).toBe("waffle unix ok\n")
    const panic = await runtime.run(command, args.concat("--panic"), {
      ...options,
      deadlineMs: 30_000,
    })
    expect(panic.exit).toMatchObject({ kind: "signaled", code: Signal.SIGABRT })
    expect(decoder.decode(panic.stdout.bytes)).toBe("waffle panic\n")
    expect(decoder.decode(panic.stderr.bytes)).toContain("waffle intentional panic")
  } finally {
    await runtime.dispose()
  }
}

async function testStartup(guestBytes: Uint8Array<ArrayBuffer>) {
  const input = { ...options, guestBytes, files: { "/work/preexisting": "exists" } }
  const exec = await runCommandCwdIntegration({
    ...input,
    mode: "exec-stdout-only",
    args: args.concat("--stdout-only"),
  })
  expect(exec.errors).toEqual([])
  expect(exec.result).toMatchObject(ok)
  expect(exec.output).toBe("waffle stdout ok\n")
  const inherited = await runCommandCwdIntegration({
    ...input,
    mode: "spawn",
    inheritOutputAt: 3,
    args: args.concat("--fd3"),
  })
  expect(inherited.errors).toEqual([])
  expect(inherited.result).toMatchObject(ok)
  expect(inherited.output).toBe("inherited\nwaffle fd3 ok\n")
}

async function verifyPrivateStd(directory: string) {
  const { cargo, rustc } = await stageLibrary(directory)
  const { spec, stem, env, map, lib } = await commandToolchain(
    directory,
    DEFAULT_WASI_TARGET,
    process.env.WAFFLE_DEV_SYSROOT,
  )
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
  const project = { cwd: join(import.meta.dir, "unix"), env: { ...env, RUSTC: rustc } }
  for (const profile of ["debug", "release"]) {
    await runOwned(profile === "debug" ? build : build.concat("--release"), project)
    const symbols = await verifyLink(map, lib)
    assert.ok(symbols.includes(`${lib}/waffle-process.o:(__waffle_fill_stdio)`))
    const bytes = new Uint8Array(
      await readFile(join(directory, "target", stem, profile, "waffle-unix.wasm")),
    )
    assert.deepEqual(inspectDefaultLauncherAbi(bytes, { rewritten: false }), { valid: true })
    for (const entry of WebAssembly.Module.imports(new WebAssembly.Module(bytes))) {
      assert.ok(!["runtime_net", "env", "wasi"].includes(entry.module), entry.name)
      assert.doesNotMatch(entry.name, /_Unwind_|__wbindgen/)
    }
    await testPrivateCommand(bytes)
    await testStartup(bytes)
  }
}

test("private Unix std runs locked same-file and walkdir in debug and fat LTO", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-std-"))
  try {
    await verifyPrivateStd(scratch)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}, 1_200_000)

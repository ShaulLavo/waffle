import assert from "node:assert/strict"
import { cp, copyFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "bun:test"
import { inspectDefaultLauncherAbi } from "../../packages/waffle/core/preview1-abi.ts"
import {
  inspectThreadSource,
  parseModuleMemory,
} from "../../packages/waffle/memory/declarations.ts"
import { createRuntime } from "../../packages/waffle/runtime.ts"
import { defineProgramPackage, installPrograms } from "../../packages/waffle/programs/index.ts"
import { WASI_TARGETS, WASI_THREADS_TARGET, type WasiTarget } from "../wasi-libc-install.ts"
import { buildMixed } from "./build.ts"

const command = "/bin/mixed"

function verifyCommand(bytes: Uint8Array<ArrayBuffer>, target: WasiTarget) {
  const threaded = target === WASI_THREADS_TARGET
  const memories = parseModuleMemory(bytes)
  assert.equal(memories.length, 1)
  assert.equal(memories[0]?.origin, threaded ? "imported" : "defined")
  assert.equal(memories[0]?.kind, threaded ? "shared" : "private")
  assert.equal(memories[0]?.maximumPages, threaded ? 512 : 4096)
  assert.equal(Boolean(inspectThreadSource(bytes)), threaded)
  assert.deepEqual(inspectDefaultLauncherAbi(bytes, { rewritten: false }), { valid: true })
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes))
  assert.ok(imports.every((entry) => entry.module !== "runtime_net"))
}

async function runCommand(bytes: Uint8Array<ArrayBuffer>) {
  const runtime = createRuntime()
  try {
    await runtime.filesystem.mkdirp("/work")
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "mixed",
        programs: [{ path: command, source: async () => bytes }],
      }),
    ])
    const result = await runtime.run(command, ["", "café"], {
      cwd: "/work",
      env: { PWD: "/forged" },
      deadlineMs: 30_000,
    })
    assert.equal(new TextDecoder().decode(result.stderr.bytes), "")
    assert.deepEqual(result.exit, { kind: "exited", code: 0, status: 0 })
    assert.equal(new TextDecoder().decode(result.stdout.bytes), "mixed command\nfinished\n")
    const missingArgs = await runtime.run(command, [], { cwd: "/work", deadlineMs: 30_000 })
    assert.deepEqual(missingArgs.exit, { kind: "exited", code: 1, status: 1 })
    assert.equal(new TextDecoder().decode(missingArgs.stdout.bytes), "finished\n")
  } finally {
    await runtime.dispose()
  }
}

for (const target of WASI_TARGETS) {
  test(`mixed Unix command runs with both cc-rs locks on ${target}`, async () => {
    const scratch = await mkdtemp(join(tmpdir(), "waffle-mixed-"))
    try {
      const project = join(scratch, "mixed")
      await cp(join(import.meta.dir, "mixed"), project, { recursive: true })
      for (const lock of ["Cargo.lock", "cc-1.2.62.lock"]) {
        await copyFile(join(import.meta.dir, "mixed", lock), join(project, "Cargo.lock"))
        const bytes = await buildMixed(scratch, target, project)
        verifyCommand(bytes, target)
        await runCommand(bytes)
      }
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }, 900_000)
}

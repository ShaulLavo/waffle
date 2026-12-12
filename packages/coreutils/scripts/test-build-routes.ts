import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { selectCatalogs, usesProgramCatalogs } from "../../../tools/program-locales/selection.ts"
import type { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import type {
  WasiBuildOptions,
  WasiBuildRecipe,
  WasiGuestVerification,
} from "../../../tools/program-build-tools.ts"
import { writeCoreutilsArtifacts, stageCoreutilsArtifacts } from "./artifacts.ts"
import {
  familyRecipe,
  packageRoot,
  programReleaseDirectory,
  workspaceRoot,
} from "./build-config.ts"
import { buildFamilyPrograms, cargoJobs } from "./build-family.ts"
import { buildWc } from "./build-wc.ts"
import type { prepareProgramLocales } from "../../../tools/program-locales/prepare.ts"
import {
  coreutilsNames,
  coreutilsPackageNames,
  utilityNames,
  verificationOptions,
} from "./programs.ts"

function environment(recipe: WasiBuildRecipe, target: string, options?: WasiBuildOptions) {
  assert.deepEqual(recipe, familyRecipe)
  assert.equal(recipe.root, workspaceRoot)
  assert.equal(recipe.waffle, resolve(workspaceRoot, "packages/waffle"))
  assert.equal(target, ".build/coreutils")
  assert.deepEqual(options, { commandCwd: true })
  return { CARGO_ENCODED_RUSTFLAGS: "fixture-flags" }
}

function locales(options: Parameters<typeof prepareProgramLocales>[0]) {
  return {
    ...options.env,
    CARGO_TARGET_DIR: resolve(workspaceRoot, ".build/coreutils"),
    WAFFLE_PROGRAM_LOCALE_INPUTS: options.program,
  }
}

function capture() {
  const calls: { command: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = []
  const execute = (
    command: string,
    args: readonly string[],
    options: { env: NodeJS.ProcessEnv },
  ) => {
    calls.push({ command, args, env: options.env })
    return Buffer.alloc(0)
  }
  return { calls, execute: execute as typeof execFileSync }
}

function verifier(calls: { path: string; options: WasiGuestVerification }[]) {
  return (path: string, options: WasiGuestVerification = {}) => {
    calls.push({ path, options })
  }
}

test("coreutils Cargo route uses the singular recipe and verifies every bin", () => {
  const { calls, execute } = capture()
  const checks: { path: string; options: WasiGuestVerification }[] = []
  buildFamilyPrograms(["-p", "waffle-coreutils", "--bins"], coreutilsPackageNames, {
    execute,
    environment,
    locales,
    verifier: verifier(checks),
  })
  assert.equal(calls.length, coreutilsPackageNames.length)
  assert.equal(calls[0].command, "flock")
  assert.equal(calls[0].env.WAFFLE_PROGRAM_LOCALE_INPUTS, coreutilsPackageNames[0])
  assert.deepEqual(calls[0].args.slice(5, 13), [
    "build",
    "--locked",
    "--release",
    "--target",
    "wasm32-wasip1",
    "--manifest-path",
    resolve(packageRoot, "Cargo.toml"),
    `-j${cargoJobs()}`,
  ])
  assert.equal(calls[0].env.CARGO_ENCODED_RUSTFLAGS, "fixture-flags")
  assert.equal(checks.length, 10)
  assert.deepEqual(
    calls.map((call) => call.env.WAFFLE_PROGRAM_LOCALE_INPUTS),
    coreutilsPackageNames.map((name) => (usesProgramCatalogs(name) ? name : undefined)),
  )
  assert.ok(calls.every((call) => !call.args.includes("--bins")))
  assert.deepEqual(
    calls.map((call) => call.args.slice(-4)),
    coreutilsPackageNames.map((name) => ["-p", "waffle-coreutils", "--bin", name]),
  )
  for (const check of checks) {
    assert.equal(check.options.filesystemAdapter, undefined)
    assert.equal(check.options.commandCwd, "shared")
  }
  for (const name of utilityNames.filter((utility) => utility !== "dd")) {
    assert.deepEqual(verificationOptions(name), { commandCwd: "shared" })
  }
  // dd reports progress from a worker thread, so it alone links the threads sysroot.
  assert.deepEqual(verificationOptions("dd"), {
    commandCwd: "shared",
    target: "wasm32-wasip1-threads",
  })
})

test("wc retains the scalar target feature and one final guest verification", () => {
  const { calls, execute } = capture()
  const checks: { path: string; options: WasiGuestVerification }[] = []
  buildWc({ execute, environment, locales, verifier: verifier(checks) })
  assert.equal(calls.length, 1)
  assert.equal(
    calls[0].env.CARGO_ENCODED_RUSTFLAGS,
    "fixture-flags\x1f-C\x1ftarget-feature=-simd128",
  )
  assert.deepEqual(calls[0].args.slice(-4), ["-p", "waffle-wc", "--bin", "wc"])
  assert.equal(checks.length, 1)
  assert.match(checks[0].path, /\/wc\.wasm$/)
})

test("artifact receipts preserve names, source identity, verification and staging", () => {
  const parent = resolve(packageRoot, ".build")
  mkdirSync(parent, { recursive: true })
  const scratch = mkdtempSync(resolve(parent, "build-route-test-"))
  try {
    const release = resolve(scratch, "release")
    const output = resolve(scratch, "artifacts")
    const staged = resolve(scratch, "staged")
    mkdirSync(release, { recursive: true })
    for (const name of coreutilsNames) {
      writeFileSync(resolve(release, `${name}.wasm`), name)
      if (!usesProgramCatalogs(name)) continue
      const sha256 = createHash("sha256").update(name).digest("hex")
      const version = ["sort", "uniq"].includes(name) ? "0.12.0" : "0.13.0"
      const keys = selectCatalogs(name, version)
      const source = keys.map((key) => `"${key}" => Some(""),\n`).join("")
      const generated = createHash("sha256").update(source).digest("hex")
      writeFileSync(
        resolve(release, `${name}.wasm.locales.json`),
        JSON.stringify({
          program: name,
          originalGuest: { sha256 },
          generated: [{ version, keys, sha256: generated, source }],
        }),
      )
    }
    const checks: { path: string; options: WasiGuestVerification }[] = []
    writeCoreutilsArtifacts(workspaceRoot, () => release, output, verifier(checks))
    assert.equal(checks.length, coreutilsNames.length)
    const lines = readFileSync(resolve(output, "source-sha256.txt"), "utf8").split("\n")
    const files = coreutilsNames.flatMap((name) =>
      usesProgramCatalogs(name) ? [`${name}.wasm`, `${name}.wasm.locales.json`] : [`${name}.wasm`],
    )
    assert.equal(lines.length, files.length + 2)
    assert.match(lines[0], /^source [a-f0-9]{40}$/)
    assert.deepEqual(
      lines.slice(1, -1).map((line) => line.split("  ")[1]),
      files,
    )
    stageCoreutilsArtifacts(workspaceRoot, output, () => staged, verifier(checks))
    for (const name of coreutilsNames) {
      assert.equal(readFileSync(resolve(staged, `${name}.wasm`), "utf8"), name)
    }
    const proof = resolve(output, "sha256sum.wasm.locales.json")
    const original = readFileSync(proof, "utf8")
    writeFileSync(proof, original.replace("}", ',"relabeled":true}'))
    assert.throws(() =>
      stageCoreutilsArtifacts(workspaceRoot, output, () => staged, verifier(checks)),
    )
    writeFileSync(proof, original)
    writeFileSync(resolve(output, "cat.wasm"), "changed")
    assert.throws(() =>
      stageCoreutilsArtifacts(workspaceRoot, output, () => staged, verifier(checks)),
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("echo has a separate ordinary WASI route with no old coreutils feature union", async () => {
  const { buildEcho } = await import("./build-echo.ts")
  const { calls, execute } = capture()
  const checks: { path: string; options: WasiGuestVerification }[] = []
  buildEcho({ execute, environment, locales, verifier: verifier(checks) })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args.slice(-4), ["-p", "waffle-echo", "--bin", "echo"])
  assert.equal(calls[0].args.includes("cooperative-wasi"), false)
  assert.equal(checks.length, 1)
  assert.match(checks[0].path, /\/echo\.wasm$/)
})

test("build:remaining builds non-leaf commands and reuses already-staged checksums", async () => {
  const { buildRemainingCoreutils, remainingCoreutilsNames } = await import("./build-remaining.ts")
  const { checksumNames } = await import("./programs.ts")
  const prepared = new Set<string>(["echo", "clear"].concat(utilityNames, checksumNames))
  const events: string[] = []
  await buildRemainingCoreutils({
    isPrepared: (name) => prepared.has(name),
    buildDate: () => {
      events.push("date")
    },
    buildWc: () => {
      events.push("wc")
    },
    buildFamily: (_args, names) => {
      events.push(`family:${names.join(",")}`)
    },
    stageRemaining: (names) => {
      events.push(`stage:${names.length}`)
      for (const name of names) prepared.add(name)
    },
    buildChecksums: () => {
      events.push("checksums")
    },
    stageChecksums: () => {
      events.push("stage-checksums")
    },
  })
  assert.deepEqual(events, [
    "date",
    "family:cut,tr",
    "wc",
    `family:${coreutilsPackageNames.join(",")}`,
    `stage:${remainingCoreutilsNames.length}`,
  ])
})

test("build:remaining builds missing checksums and fails if prerequisite leaves are absent", async () => {
  const { buildRemainingCoreutils } = await import("./build-remaining.ts")
  const { checksumNames } = await import("./programs.ts")
  const prepared = new Set<string>(["echo", "clear"].concat(utilityNames))
  const events: string[] = []
  await buildRemainingCoreutils({
    isPrepared: (name) => prepared.has(name),
    buildDate: () => {},
    buildWc: () => {},
    buildFamily: () => {},
    stageRemaining: (names) => {
      for (const name of names) prepared.add(name)
    },
    buildChecksums: () => {
      events.push("checksums")
    },
    stageChecksums: (names) => {
      events.push(`stage-checksums:${names.length}`)
      for (const name of names) prepared.add(name)
    },
  })
  assert.deepEqual(events, ["checksums", `stage-checksums:${checksumNames.length}`])

  prepared.delete("echo")
  await assert.rejects(
    () =>
      buildRemainingCoreutils({
        isPrepared: (name) => prepared.has(name),
        buildDate: () => {},
        buildWc: () => {},
        buildFamily: () => {},
        stageRemaining: () => {},
        buildChecksums: () => {},
        stageChecksums: () => {},
      }),
    /Missing prepared coreutils programs before pack: echo/,
  )
})

test("the remaining build looks for dd in its threads release directory", async () => {
  const { isProgramPrepared } = await import("./build-remaining.ts")
  const parent = resolve(packageRoot, ".build")
  mkdirSync(parent, { recursive: true })
  const scratch = mkdtempSync(resolve(parent, "dd-route-"))
  try {
    const root = resolve(scratch, "package")
    const raw = resolve(scratch, ".build/coreutils/wasm32-wasip1-threads/release")
    mkdirSync(raw, { recursive: true })
    mkdirSync(resolve(root, "dist"), { recursive: true })
    writeFileSync(resolve(raw, "dd.wasm"), "guest")
    for (const suffix of [".wasm", ".wasm.br", ".wasm.gz", "-program.json", "-prepared.ts"])
      writeFileSync(resolve(root, "dist/dd" + suffix), "staged")
    assert.equal(
      programReleaseDirectory("dd"),
      resolve(workspaceRoot, ".build/coreutils/wasm32-wasip1-threads/release"),
    )
    assert.ok(isProgramPrepared("dd", root, scratch))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

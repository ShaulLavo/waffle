import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { coreutilsStagedCacheKey } from "../packages/coreutils/scripts/staged-cache-key.ts"
import {
  extractFamilyProducerRecipe,
  programStagedCacheKey,
  stagedProgramFamilies,
  type FamilyStagedKeyToolchains,
} from "./program-staged-cache-key.ts"

const workspaceRoot = resolve(import.meta.dirname, "..")
const realWorkflow = readFileSync(resolve(workspaceRoot, ".github/workflows/ci.yml"), "utf8")

const baseEnv: NodeJS.ProcessEnv = {
  RUNNER_OS: "Linux",
  RUNNER_ARCH: "X64",
  ImageOS: "ubuntu24",
  ImageVersion: "20261201.1.0",
}

const syntheticToolchains = {
  node: { version: "v26.12.1", zlib: "1.3.1", brotli: "1.1.0", binarySha256: "node-sha" },
  bun: { version: "1.4.4", revision: "rev" },
  wasiSdk: { identity: "sdk-id", version: "34.0", treeSha256: "sdk-tree-sha" },
  wasmOpt: {
    version: "wasm-opt 133",
    binarySha256: "wasm-opt-sha",
    policy: "policy",
    flags: ["-Oz"],
    env: {},
    releaseEnv: {},
  },
  compiler: {
    command: "rustc",
    version: "rustc 1.98.1",
    sysroot: "/sysroot",
    binarySha256: "rustc-sha",
    sysrootBinarySha256: "sysroot-rustc-sha",
    wrapper: null,
    workspaceWrapper: null,
  },
  cargo: {
    command: "cargo",
    version: "cargo 1.98.1",
    binarySha256: "cargo-sha",
    effectiveConfig: "",
  },
  cc: { command: "cc", version: "cc 13.3", binarySha256: "cc-sha" },
  bison: { command: "bison", version: "bison 3.8.2", binarySha256: "bison-sha" },
  cmake: { command: "cmake", version: "cmake 3.31", binarySha256: "cmake-sha" },
  ninja: { command: "ninja", version: "1.13", binarySha256: "ninja-sha" },
  locales: { impl: "v1" },
} satisfies FamilyStagedKeyToolchains

const syntheticFiles = [{ path: "packages/example/src/main.c", sha256: "file-sha" }]

test("every non-Coreutils staged family extracts its real workflow producer recipe cleanly", () => {
  for (const family of stagedProgramFamilies) {
    const recipe = extractFamilyProducerRecipe(family, realWorkflow)
    expect(recipe.steps.length, family).toBeGreaterThan(0)
    const key = programStagedCacheKey(family, {
      root: workspaceRoot,
      env: baseEnv,
      workflowText: realWorkflow,
      toolchains: syntheticToolchains,
      fileHashes: syntheticFiles,
    })
    expect(key, family).toMatch(
      new RegExp(`^Linux-X64-ubuntu24-20261201\\.1\\.0-${family}-staged-v1-[0-9a-f]{64}$`),
    )
  }
})

test("changing only the shared preparation source invalidates every staged family", () => {
  const root = mkdtempSync(resolve(tmpdir(), "waffle-preparation-key-"))
  try {
    const input = "tools/program-preparation.ts"
    mkdirSync(resolve(root, "tools"))
    // Keep an unrelated tracked input so dropping the preparing step would yield a stale hit.
    writeFileSync(resolve(root, "bun.lock"), "unchanged")
    writeFileSync(resolve(root, input), readFileSync(resolve(workspaceRoot, input)))
    execFileSync("git", ["init", "--quiet"], { cwd: root })
    execFileSync("git", ["add", "bun.lock", input], { cwd: root })
    const options = {
      root,
      env: baseEnv,
      workflowText: realWorkflow,
      toolchains: syntheticToolchains,
    }
    const coreutils = () =>
      coreutilsStagedCacheKey({
        ...options,
        toolchains: { ...syntheticToolchains, clearOracle: "unchanged" },
      })
    const before = coreutils()
    const keys = new Map(
      stagedProgramFamilies.map((family) => [family, programStagedCacheKey(family, options)]),
    )
    writeFileSync(resolve(root, input), "// changed preparation")
    expect(coreutils()).not.toBe(before)
    for (const [family, key] of keys)
      expect(programStagedCacheKey(family, options), family).not.toBe(key)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 30_000)

test("family staged cache keys change when workflow recipe, toolchain, env, or tracked inputs change", () => {
  for (const family of stagedProgramFamilies) {
    const base = programStagedCacheKey(family, {
      root: workspaceRoot,
      env: baseEnv,
      workflowText: realWorkflow,
      toolchains: syntheticToolchains,
      fileHashes: syntheticFiles,
    })
    const changedSdk = programStagedCacheKey(family, {
      root: workspaceRoot,
      env: baseEnv,
      workflowText: realWorkflow,
      toolchains: {
        ...syntheticToolchains,
        wasiSdk: { ...syntheticToolchains.wasiSdk, treeSha256: "different-sdk-tree" },
      },
      fileHashes: syntheticFiles,
    })
    const changedFile = programStagedCacheKey(family, {
      root: workspaceRoot,
      env: baseEnv,
      workflowText: realWorkflow,
      toolchains: syntheticToolchains,
      fileHashes: [{ path: "packages/example/src/main.c", sha256: "different-file-sha" }],
    })
    const changedEnv = programStagedCacheKey(family, {
      root: workspaceRoot,
      env: { ...baseEnv, CFLAGS: "-O3" },
      workflowText: realWorkflow,
      toolchains: syntheticToolchains,
      fileHashes: syntheticFiles,
    })
    expect(changedSdk, `${family} sdk`).not.toBe(base)
    expect(changedFile, `${family} file`).not.toBe(base)
    expect(changedEnv, `${family} env`).not.toBe(base)
  }

  const awkBase = programStagedCacheKey("awk", {
    root: workspaceRoot,
    env: baseEnv,
    workflowText: realWorkflow,
    toolchains: syntheticToolchains,
    fileHashes: syntheticFiles,
  })
  const awkChangedBison = programStagedCacheKey("awk", {
    root: workspaceRoot,
    env: baseEnv,
    workflowText: realWorkflow,
    toolchains: {
      ...syntheticToolchains,
      bison: { command: "bison", version: "bison 3.9.0", binarySha256: "different-bison-sha" },
    },
    fileHashes: syntheticFiles,
  })
  const awkChangedArchive = programStagedCacheKey("awk", {
    root: workspaceRoot,
    env: baseEnv,
    workflowText: realWorkflow.replace(
      "- uses: ./.github/actions/ubuntu-main-archive\n        if: needs.artifacts.outputs.awk",
      "- uses: ./.github/actions/ubuntu-main-archive@v2\n        if: needs.artifacts.outputs.awk",
    ),
    toolchains: syntheticToolchains,
    fileHashes: syntheticFiles,
  })
  expect(awkChangedBison).not.toBe(awkBase)
  expect(awkChangedArchive).not.toBe(awkBase)
})

test("missing required workflow anchor or runner env fails closed", () => {
  const brokenWorkflow = realWorkflow.replace("build-tar.ts --native", "echo noop")
  expect(() => extractFamilyProducerRecipe("tar", brokenWorkflow)).toThrow(
    /missed required producer anchor: build-tar\.ts --native/,
  )
  expect(() =>
    programStagedCacheKey("tar", {
      root: workspaceRoot,
      env: { RUNNER_OS: "Linux", RUNNER_ARCH: "X64" },
      workflowText: realWorkflow,
      toolchains: syntheticToolchains,
      fileHashes: syntheticFiles,
    }),
  ).toThrow(/Missing required environment variable: ImageOS/)
})

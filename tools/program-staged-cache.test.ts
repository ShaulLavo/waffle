import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { brotliCompressSync, gzipSync } from "node:zlib"
import { ensureXargsSysroot } from "../packages/findutils/scripts/xargs-artifact.ts"
import { programBytesIdentity, transformationSourceIdentity } from "./program-derivation.ts"
import { familyKeySpecs, programStagedCacheKey } from "./program-staged-cache-key.ts"
import {
  programOptimizationEnvironment,
  programOptimizationFlags,
  programOptimizationPolicy,
  programOptimizer,
} from "./program-optimize.ts"
import {
  familySnapshotSpecs,
  populateProgramSnapshot,
  restoreProgramSnapshot,
  verifyProgramSnapshot,
} from "./program-staged-cache.ts"
import { preparedFixture } from "./program-derivation-fixture.ts"
import { preparedReference } from "./program-preparation.ts"
import { preparedReceiptOf } from "./program-wafflify.ts"
import { sha256, stagedProgramFamilies, type StagedProgramFamily } from "./staged-cache-snapshot.ts"

// Minimal valid WebAssembly module without a name section (`\0asm\x01\0\0\0`).
const minimalWasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
const preparedWasm = preparedFixture(minimalWasm)
const workspaceRoot = resolve(import.meta.dirname, "..")

function withScratch(fn: (root: string) => void): void {
  const root = mkdtempSync(resolve(tmpdir(), "waffle-program-staged-"))
  try {
    fn(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function makeReceipt(rawBytes: Uint8Array, strippedBytes: Uint8Array) {
  const inputId = programBytesIdentity(rawBytes)
  const strippedId = programBytesIdentity(strippedBytes)
  const outputId = programBytesIdentity(preparedWasm.bytes)
  return {
    operation: "optimize-and-strip-program",
    input: inputId,
    output: outputId,
    transformer: {
      commit: "a".repeat(40),
      ...transformationSourceIdentity(),
    },
    operations: [
      {
        format: 1,
        stage: "wasm-opt-before-name-strip",
        input: inputId,
        output: strippedId,
        optimizer: {
          policy: programOptimizationPolicy,
          version: programOptimizer.version,
          sha256: programOptimizer.linuxX64Sha256,
          flags: Array.from(programOptimizationFlags),
          environment: programOptimizationEnvironment,
        },
        producerReceipt: null,
      },
      {
        operation: "strip-wasm-name-sections",
        input: strippedId,
        output: strippedId,
      },
      preparedWasm.operation,
    ],
  }
}

function seedFamilyWorkspace(root: string, family: StagedProgramFamily) {
  const spec = familySnapshotSpecs[family]
  const pkgRoot = resolve(root, "workspace", spec.packageDir)
  const rawDir = resolve(root, "workspace", spec.rawDir)
  const distDir = resolve(pkgRoot, "dist")
  const nativeDir = spec.native ? resolve(root, "workspace", spec.native.directory) : undefined
  mkdirSync(rawDir, { recursive: true })
  mkdirSync(distDir, { recursive: true })

  const artifactFiles: string[] = []
  for (const program of spec.rawPrograms) {
    const rawBytes = Buffer.concat([minimalWasm, Buffer.from([])])
    const rawPath = resolve(rawDir, program.rawFile)
    writeFileSync(rawPath, rawBytes)
    if (spec.usesLocales) {
      writeFileSync(`${rawPath}.locales.json`, JSON.stringify({ program: program.name }) + "\n")
    }
    const receipt = makeReceipt(rawBytes, minimalWasm)
    writeFileSync(resolve(distDir, `${program.name}.wasm`), preparedWasm.bytes)
    writeFileSync(resolve(distDir, `${program.name}.wasm.gz`), gzipSync(preparedWasm.bytes))
    writeFileSync(
      resolve(distDir, `${program.name}.wasm.br`),
      brotliCompressSync(preparedWasm.bytes),
    )
    writeFileSync(
      resolve(distDir, `${program.name}-program.json`),
      JSON.stringify(receipt, null, 2) + "\n",
    )
    writeFileSync(
      resolve(distDir, `${program.name}-prepared.ts`),
      preparedReference(program.name, preparedReceiptOf(receipt)),
    )
    artifactFiles.push(
      `dist/${program.name}.wasm`,
      `dist/${program.name}-program.json`,
      `dist/${program.name}-prepared.ts`,
    )
  }
  if (family === "tar" || family === "awk" || family === "git-wasi") {
    const sizesName = family === "git-wasi" ? "git.sizes.json" : `${family}.sizes.json`
    writeFileSync(resolve(distDir, sizesName), JSON.stringify({ ok: true }) + "\n")
    artifactFiles.push(`dist/${sizesName}`)
  }
  for (const excluded of spec.excludedDistFiles) {
    artifactFiles.push(excluded)
  }
  writeFileSync(
    resolve(pkgRoot, "package-artifacts.json"),
    JSON.stringify({ files: artifactFiles }, null, 2) + "\n",
  )
  if (spec.native && nativeDir) {
    mkdirSync(nativeDir, { recursive: true })
    const exeBytes = Buffer.from("#!/bin/sh\necho ok\n")
    writeFileSync(resolve(nativeDir, spec.native.executable), exeBytes)
    if (spec.native.receipt) {
      writeFileSync(
        resolve(nativeDir, spec.native.receipt),
        JSON.stringify({ executableSha256: sha256(exeBytes) }, null, 2) + "\n",
      )
    }
  }
  return { pkgRoot, rawDir, distDir, nativeDir, snapshotDir: resolve(root, "snapshot", family) }
}

test("populate and restore round-trips all eight families cleanly while excluding notices and regenerated markers", () => {
  for (const family of stagedProgramFamilies) {
    withScratch((root) => {
      const fixture = seedFamilyWorkspace(root, family)
      const opts = {
        root: resolve(root, "workspace"),
        verifier: () => ({}),
        localeProof: () => ({}),
      }

      const populated = populateProgramSnapshot(family, fixture.snapshotDir, opts)
      expect(populated.length, family).toBeGreaterThan(0)

      const spec = familySnapshotSpecs[family]
      for (const excluded of spec.excludedDistFiles) {
        const rel = excluded.slice("dist/".length)
        expect(existsSync(resolve(fixture.snapshotDir, "dist", rel)), `${family} ${excluded}`).toBe(
          false,
        )
      }

      // Poison workspace paths with stale files; restore must clear and replace them.
      writeFileSync(resolve(fixture.distDir, "stale.wasm"), "stale")
      writeFileSync(resolve(fixture.rawDir, "stale.tmp"), "stale")

      const restored = restoreProgramSnapshot(family, fixture.snapshotDir, opts)
      expect(restored.toSorted()).toEqual(populated.toSorted())
      expect(existsSync(resolve(fixture.distDir, "stale.wasm"))).toBe(false)
      expect(existsSync(resolve(fixture.rawDir, "stale.tmp"))).toBe(false)

      if (spec.recreatePublic) {
        const publicDir = resolve(fixture.pkgRoot, "public/programs")
        for (const entry of restored) {
          const rel = entry.slice("dist/".length)
          expect(readFileSync(resolve(publicDir, rel))).toEqual(
            readFileSync(resolve(fixture.distDir, rel)),
          )
        }
      }
      if (spec.native && fixture.nativeDir) {
        const mode = statSync(resolve(fixture.nativeDir, spec.native.executable)).mode & 0o777
        expect(mode & 0o111, family).toBe(0o111)
      }
    })
  }
})

test("verification fails closed on missing companions, symlinks, raw mismatches, and corrupt native receipts", () => {
  withScratch((root) => {
    const fixture = seedFamilyWorkspace(root, "tar")
    const opts = {
      root: resolve(root, "workspace"),
      verifier: () => ({}),
    }
    populateProgramSnapshot("tar", fixture.snapshotDir, opts)

    // 1. Missing .br companion fails closed.
    const brPath = resolve(fixture.snapshotDir, "dist/tar.wasm.br")
    const brBytes = readFileSync(brPath)
    rmSync(brPath)
    expect(() => verifyProgramSnapshot("tar", fixture.snapshotDir, opts)).toThrow(
      /inventory mismatch/,
    )
    writeFileSync(brPath, brBytes)

    // 2. Symlink in dist/ fails closed.
    const sizesPath = resolve(fixture.snapshotDir, "dist/tar.sizes.json")
    const sizesBytes = readFileSync(sizesPath)
    rmSync(sizesPath)
    symlinkSync(resolve(fixture.snapshotDir, "dist/tar-program.json"), sizesPath)
    expect(() => verifyProgramSnapshot("tar", fixture.snapshotDir, opts)).toThrow(/regular file/)
    rmSync(sizesPath)
    writeFileSync(sizesPath, sizesBytes)

    // 3. Corrupt native receipt hash fails closed.
    const nativeReceipt = resolve(fixture.snapshotDir, "native/tar.json")
    const nativeReceiptBytes = readFileSync(nativeReceipt)
    writeFileSync(nativeReceipt, JSON.stringify({ executableSha256: "0".repeat(64) }))
    expect(() => verifyProgramSnapshot("tar", fixture.snapshotDir, opts)).toThrow(
      /native executable hash does not match receipt/,
    )
    writeFileSync(nativeReceipt, nativeReceiptBytes)

    // 4. Raw guest mismatch fails closed even when workspace has pre-populated files.
    const rawPath = resolve(fixture.snapshotDir, "raw/tar.wasm")
    writeFileSync(rawPath, Buffer.concat([minimalWasm, Buffer.from([0x00])]))
    expect(() => restoreProgramSnapshot("tar", fixture.snapshotDir, opts)).toThrow(
      /raw guest does not match staged receipt input/,
    )
  })
})

test("verification rejects non-disjoint snapshot directories and cached notices or markers in every family", () => {
  for (const family of stagedProgramFamilies) {
    withScratch((root) => {
      const fixture = seedFamilyWorkspace(root, family)
      const opts = {
        root: resolve(root, "workspace"),
        verifier: () => ({}),
        localeProof: () => ({}),
      }
      expect(() =>
        populateProgramSnapshot(family, resolve(fixture.pkgRoot, "dist/nested"), opts),
      ).toThrow(/must be disjoint/)

      populateProgramSnapshot(family, fixture.snapshotDir, opts)
      const excluded = familySnapshotSpecs[family].excludedDistFiles[0]!
      const rel = excluded.slice("dist/".length)
      writeFileSync(resolve(fixture.snapshotDir, "dist", rel), "stale-cached-notice")
      expect(() => verifyProgramSnapshot(family, fixture.snapshotDir, opts)).toThrow(
        /inventory mismatch/,
      )
    })
  }
})

test("warm tar restore plus regenerated notices and source marker matches cold dist inventory", () => {
  withScratch((root) => {
    const fixture = seedFamilyWorkspace(root, "tar")
    const opts = {
      root: resolve(root, "workspace"),
      verifier: () => ({}),
    }
    const recipe = JSON.parse(
      readFileSync(resolve(workspaceRoot, "packages/tar/package-artifacts.json"), "utf8"),
    ) as { files: string[] }
    expect(recipe.files).toContain("dist/tar.source.json")
    expect(recipe.files).toContain("dist/THIRD_PARTY_NOTICES.txt")

    // Simulate cold outputs including regenerated notices and tar.source.json.
    writeFileSync(resolve(fixture.distDir, "THIRD_PARTY_NOTICES.txt"), "notices\n")
    writeFileSync(resolve(fixture.distDir, "tar.source.json"), '{"schemaVersion":2}\n')
    const coldFiles = readdirSync(fixture.distDir).toSorted()

    populateProgramSnapshot("tar", fixture.snapshotDir, opts)
    restoreProgramSnapshot("tar", fixture.snapshotDir, opts)
    // Warm restore intentionally excludes regenerated notices and tar.source.json.
    expect(existsSync(resolve(fixture.distDir, "THIRD_PARTY_NOTICES.txt"))).toBe(false)
    expect(existsSync(resolve(fixture.distDir, "tar.source.json"))).toBe(false)

    // Regenerating notices + source marker before pack produces the exact cold file set.
    writeFileSync(resolve(fixture.distDir, "THIRD_PARTY_NOTICES.txt"), "notices\n")
    writeFileSync(resolve(fixture.distDir, "tar.source.json"), '{"schemaVersion":2}\n')
    expect(readdirSync(fixture.distDir).toSorted()).toEqual(coldFiles)
  })
})

test("Node CLI smoke test runs under node without importing Bun", () => {
  withScratch((root) => {
    const missing = resolve(root, "missing-snapshot")
    const missingResult = spawnSync(
      "node",
      [resolve(workspaceRoot, "tools/program-staged-cache.ts"), "verify", "tar", missing],
      { cwd: workspaceRoot, encoding: "utf8" },
    )
    expect(missingResult.status).not.toBe(0)
    expect(missingResult.stderr).not.toMatch(/ERR_MODULE_NOT_FOUND|Cannot find package 'bun'/)
    expect(missingResult.stderr).toMatch(/ENOENT/)

    // Verify Node reaches snapshot admission and raw WASI verification on a real snapshot layout.
    const fixture = seedFamilyWorkspace(root, "tar")
    const realTarRecipe = readFileSync(
      resolve(workspaceRoot, "packages/tar/package-artifacts.json"),
      "utf8",
    )
    writeFileSync(resolve(fixture.pkgRoot, "package-artifacts.json"), realTarRecipe)
    populateProgramSnapshot("tar", fixture.snapshotDir, {
      root: resolve(root, "workspace"),
      verifier: () => ({}),
    })
    const verifyResult = spawnSync(
      "node",
      [
        resolve(workspaceRoot, "tools/program-staged-cache.ts"),
        "verify",
        "tar",
        fixture.snapshotDir,
      ],
      { cwd: workspaceRoot, encoding: "utf8" },
    )
    expect(verifyResult.stderr).not.toMatch(/ERR_MODULE_NOT_FOUND|Cannot find package 'bun'/)
    // Past module load, root/dist inventory checks, and admitProgramPackage into verifyWasiGuest.
    expect(verifyResult.stderr).toMatch(/memory|WASI|preopen|commandCwd|disassembl|sdk/i)
  })
})

test("programStagedCacheKey invalidates on a wasi-libc pin-only change", () => {
  for (const family of stagedProgramFamilies) {
    const tracked = familyKeySpecs[family].trackedInputPaths
    for (const required of [
      "packages/waffle/scripts/wasi-libc.json",
      "tools/tar-gz.ts",
      "tools/ci-release-download.ts",
      "tools/wasi-libc-install.ts",
      ".github/actions/wasi-libc-cache",
    ]) {
      expect(tracked, `${family} ${required}`).toContain(required)
    }
  }
  withScratch((root) => {
    const repo = resolve(root, "repo")
    mkdirSync(resolve(repo, ".github/workflows"), { recursive: true })
    mkdirSync(resolve(repo, "packages/waffle/scripts"), { recursive: true })
    symlinkSync(
      resolve(workspaceRoot, ".github/workflows/ci.yml"),
      resolve(repo, ".github/workflows/ci.yml"),
    )
    symlinkSync(
      resolve(workspaceRoot, "packages/waffle/scripts/build-wasi-libc.sh"),
      resolve(repo, "packages/waffle/scripts/build-wasi-libc.sh"),
    )
    const pinPath = resolve(repo, "packages/waffle/scripts/wasi-libc.json")
    const originalPin = readFileSync(
      resolve(workspaceRoot, "packages/waffle/scripts/wasi-libc.json"),
      "utf8",
    )
    writeFileSync(pinPath, originalPin)
    const fakeSdk = resolve(root, "wasi-sdk")
    mkdirSync(resolve(fakeSdk, "bin"), { recursive: true })
    writeFileSync(resolve(fakeSdk, "VERSION"), "34.0\nwasi-libc: 2e6fb9d8ee0c\n")
    writeFileSync(resolve(fakeSdk, "bin/clang"), "clang")
    const fakeWasmOpt = resolve(root, "wasm-opt")
    writeFileSync(fakeWasmOpt, '#!/bin/sh\necho "wasm-opt version 133 (version_133)"\n')
    chmodSync(fakeWasmOpt, 0o755)
    const fakeBin = resolve(root, "bin")
    mkdirSync(fakeBin, { recursive: true })
    for (const tool of ["cmake", "ninja"]) {
      const p = resolve(fakeBin, tool)
      writeFileSync(p, `#!/bin/sh\necho "${tool} 1.0.0"\n`)
      chmodSync(p, 0o755)
    }
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      HOME: process.env.HOME,
      RUNNER_OS: "Linux",
      RUNNER_ARCH: "X64",
      ImageOS: "ubuntu24",
      ImageVersion: "test",
      WASI_SDK_PATH: fakeSdk,
      WASM_OPT: fakeWasmOpt,
    }
    const fileHashes = [{ path: "packages/jq/sources.lock.json", sha256: "a".repeat(64) }]
    const before = programStagedCacheKey("jq", {
      root: repo,
      env: baseEnv,
      fileHashes,
    })
    const updated = {
      ...(JSON.parse(originalPin) as Record<string, unknown>),
      tag: "waffle-v0.1.99",
    }
    writeFileSync(pinPath, `${JSON.stringify(updated, null, 2)}\n`)
    const after = programStagedCacheKey("jq", {
      root: repo,
      env: baseEnv,
      fileHashes,
    })
    expect(after).not.toBe(before)
  })
})

test("ensureXargsSysroot invokes locked sysroot preparation even without a pre-restored libc cache", () => {
  withScratch((root) => {
    const calls: Array<{ command: string; args: readonly string[]; cwd: string }> = []
    ensureXargsSysroot((command, args, options) => {
      calls.push({ command, args, cwd: options.cwd })
    }, root)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe("flock")
    expect(calls[0]?.args).toContain("--prepare")
    expect(calls[0]?.args).toContain(root)
    expect(calls[0]?.args).toContain(resolve(root, "packages/waffle"))
    expect(existsSync(resolve(root, ".build/wasi-libc"))).toBe(true)
  })
})

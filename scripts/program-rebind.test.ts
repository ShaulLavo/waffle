import runtimeManifest from "../packages/waffle/package.json" with { type: "json" }
import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { rm } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { tmpdir } from "node:os"
import { pathToFileURL } from "node:url"
import {
  assertLockfile,
  assertOnePhysicalRuntime,
  buildRelease,
  runtimeReleaseUrl,
} from "./program-release.ts"
import { preparedFixture, prepareRuntimeFixture } from "./program-release-fixtures.ts"
import { buildRebind, type RebindOptions } from "./program-rebind.ts"

import { parseHostInterface } from "../packages/waffle/tooling/host-interface.ts"
import { collectPackageSpdxClosure } from "../tools/program-license-closure.ts"
import { wasiLibcNotices } from "../tools/program-notices.ts"
import {
  buildCorrespondingSourceArchive,
  createDeterministicTarGz,
  ensurePinnedUpstreamPayloads,
  formatSourceSums,
  wasmBuildToolsAt,
  sourceArchiveFilename,
  verifyCorrespondingSourceArchive,
  type CorrespondingSourceManifest,
  type UpstreamPayloadInput,
} from "../tools/program-source-archive.ts"

const mitFixtureLicense =
  "MIT License\n\nCopyright (c) 2026 Shaul Lavo\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\n"

const hostInterface = parseHostInterface(1, "fixture")
const reboundHostInterface = parseHostInterface(2, "rebind fixture")
const runtimeHostInterface = parseHostInterface(
  runtimeManifest.waffleHostInterface,
  "runtime fixture",
)
const repository = resolve(import.meta.dirname, "..")
const requiredWasmTools = wasmBuildToolsAt(repository)
const fromTag = "programs-v0.0.13"
const targetTag = "programs-v0.0.14"
const sourceRuntimeUrl =
  "https://github.com/waffle-computer/kernel/releases/download/waffle-v0.0.105/waffle-os-runtime-0.0.105.tgz"
const targetRuntimeUrl = runtimeReleaseUrl("0.0.106")
let scratch = ""
let wasmUpstreamPayloads: readonly UpstreamPayloadInput[] = []

/**
 * A fixture package that ships Wasm carries the pinned wasi-libc source and sysroot in its
 * corresponding-source archive. Resolve them once from the real pin: verified cache hits, or a
 * hash-checked download on an empty cache.
 */
async function pinnedWasmUpstreamPayloads(): Promise<UpstreamPayloadInput[]> {
  const root = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-upstream-"))
  try {
    const pin = "packages/waffle/scripts/wasi-libc.json"
    mkdirSync(resolve(root, dirname(pin)), { recursive: true })
    cpSync(resolve(repository, pin), resolve(root, pin))
    mkdirSync(resolve(root, "packages/child"), { recursive: true })
    writeFileSync(
      resolve(root, "packages/child/package-artifacts.json"),
      JSON.stringify({ files: ["dist/tool.wasm"] }) + "\n",
    )
    git(root, ["init", "-q"])
    commit(root, "wasm upstream payloads")
    return await ensurePinnedUpstreamPayloads(
      root,
      git(root, ["rev-parse", "HEAD"]),
      "packages/child",
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

beforeAll(async () => {
  wasmUpstreamPayloads = await pinnedWasmUpstreamPayloads()
}, 300_000)

function sha256(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function git(root: string, args: string[]) {
  return execFileSync("git", ["-C", root].concat(args), { encoding: "utf8" }).trim()
}

function commit(root: string, message: string) {
  git(root, ["add", "-A"])
  git(root, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@invalid",
    "commit",
    "-qm",
    message,
  ])
}

function pack(root: string, archive: string) {
  mkdirSync(dirname(archive), { recursive: true })
  execFileSync("bun", ["pm", "pack", "--quiet", "--ignore-scripts", "--filename", archive], {
    cwd: root,
  })
}

function packRuntime(root: string, version: string, gitHead?: string): string {
  mkdirSync(root, { recursive: true })
  const manifest = {
    name: "@waffle-os/runtime",
    version,
    waffleHostInterface: 1,
    type: "module",
    exports: { ".": "./index.js" },
    ...(gitHead ? { gitHead } : {}),
  }
  writeFileSync(resolve(root, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(resolve(root, "index.js"), "export const runtime = true;\n")
  const archive = resolve(root, `waffle-${version}.tgz`)
  pack(root, archive)
  return archive
}

function packageManifest(
  name: string,
  dependencies: Record<string, string>,
  peers: Record<string, string>,
) {
  return {
    name,
    version: "0.0.13",
    type: "module",
    exports: { ".": "./index.js" },
    dependencies,
    peerDependencies: peers,
  }
}

function writePackage(root: string, directory: string, manifest: object, artifact: boolean) {
  const packageRoot = resolve(root, "packages", directory)
  mkdirSync(resolve(packageRoot, "dist"), { recursive: true })
  const packedManifest = {
    ...manifest,
    files: artifact
      ? ["dist", "index.js", "LICENSE", "THIRD_PARTY_NOTICES.txt", "package-artifacts.json"]
      : ["index.js", "LICENSE"],
  }
  writeFileSync(
    resolve(packageRoot, "package.json"),
    `${JSON.stringify(packedManifest, null, 2)}\n`,
  )
  writeFileSync(resolve(packageRoot, "LICENSE"), mitFixtureLicense)
  if (artifact) {
    writeFileSync(resolve(packageRoot, "THIRD_PARTY_NOTICES.txt"), wasiLibcNotices())
  }
  const program = artifact
    ? 'export const guest = new URL("./dist/tool.wasm", import.meta.url);\n'
    : "export const program = { name: import.meta.url };\n"
  writeFileSync(resolve(packageRoot, "index.js"), program)
  if (artifact) {
    writeFileSync(
      resolve(packageRoot, "package-artifacts.json"),
      JSON.stringify({ files: ["dist/tool.wasm"] }, null, 2) + "\n",
    )
  }
}

function assetFilename(name: string, version: string) {
  return `${name.replace(/^@/, "").replaceAll("/", "-")}-${version}.tgz`
}

function sourcePackage(
  root: string,
  directory: string,
  name: string,
  artifact: boolean,
  archiveDir: string,
) {
  const packageRoot = resolve(root, "packages", directory)
  const filename = assetFilename(name, "0.0.13")
  const archive = resolve(archiveDir, filename)
  pack(packageRoot, archive)
  const packageJson = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8"))
  const files = artifact
    ? [{ path: "dist/tool.wasm", bytes: 8, sha256: sha256(resolve(packageRoot, "dist/tool.wasm")) }]
    : []
  return {
    name,
    sourceDirectory: `packages/${directory}`,
    sourceTree: git(root, ["rev-parse", `HEAD:packages/${directory}`]),
    sourceVersion: "0.0.13",
    version: "0.0.13",
    filename,
    url: `https://github.com/waffle-computer/kernel/releases/download/${fromTag}/${filename}`,
    bytes: readFileSync(archive).length,
    sha256: sha256(archive),
    closureDependencies: Object.fromEntries(
      Object.entries({ ...packageJson.dependencies, ...packageJson.peerDependencies }).filter(
        ([, spec]) => spec !== "*",
      ),
    ),
    registryDependencies: {},
    strippedFields: [],
    typeOnlyUndeclared: [],
    artifacts: files,
    guests: artifact
      ? { descriptor: ["dist/tool.wasm"], staticReference: [] }
      : { descriptor: [], staticReference: [] },
    packageJson,
  }
}

/** Rewrite the archived tools as a release cut before they shared `tools/wasm-format.ts`. */
function dropSharedFormatImports(root: string, mode: "stubbed" | "dangling") {
  rmSync(resolve(root, "tools/wasm-format.ts"))
  for (const tool of readdirSync(resolve(root, "tools")).filter((name) => name.endsWith(".ts"))) {
    const path = resolve(root, "tools", tool)
    if (!readFileSync(path, "utf8").includes('"./wasm-format.ts"')) continue
    writeFileSync(path, `// ${tool}, as archived before the shared Wasm format module\n`)
  }
  if (mode === "dangling") {
    writeFileSync(resolve(root, "tools/program-optimize.ts"), 'import "./wasm-format.ts";\n')
  }
}

function createFixture(
  config: {
    mutate?: (root: string, archiveRoot: string) => void
    rawArchive?: boolean
    checker?: string
    schema?: 1 | 2 | 3
    sourceHostInterface?: number
    targetHostInterface?: number
    omitSourceProof?: boolean
    subsetChildOnly?: boolean
    preSharedFormatTools?: "stubbed" | "dangling"
  } = {},
) {
  const schema = config.schema ?? 1
  const sourceInterface =
    config.sourceHostInterface ?? (schema === 2 || schema === 3 ? 1 : undefined)
  const sourceMetadata =
    sourceInterface === undefined ? {} : { waffleHostInterface: sourceInterface }
  const sourcePeer = schema === 2 || schema === 3 ? "*" : sourceRuntimeUrl
  const root = mkdtempSync(resolve(scratch, "historical-"))
  const assets = resolve(root, "source-assets")
  const archiveRoot = resolve(root, "archive-work")
  const sourceProofDir = resolve(root, "source-proof")
  mkdirSync(assets, { recursive: true })
  mkdirSync(archiveRoot, { recursive: true })
  mkdirSync(sourceProofDir, { recursive: true })
  mkdirSync(resolve(root, "tools"), { recursive: true })
  writeFileSync(
    resolve(root, "tools/program-package.ts"),
    config.checker ??
      'import assert from "node:assert/strict";\nassert.notEqual(process.cwd(), import.meta.dirname + "/..");\n',
  )
  for (const rel of requiredWasmTools) {
    const dest = resolve(root, rel)
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(resolve(repository, rel), dest, { dereference: true })
  }
  if (config.preSharedFormatTools) dropSharedFormatImports(root, config.preSharedFormatTools)
  const acceptanceRoot = mkdtempSync(resolve(scratch, "acceptance-"))
  mkdirSync(resolve(acceptanceRoot, "tools"))
  git(acceptanceRoot, ["init", "-q"])
  const acceptance = resolve(acceptanceRoot, "tools/acceptance.ts")
  writeFileSync(acceptance, 'import {accept} from "./acceptance-helper.ts";\naccept();\n')
  writeFileSync(
    resolve(acceptanceRoot, "tools/acceptance-helper.ts"),
    'import assert from "node:assert/strict";\nimport {runtime} from "@waffle-os/runtime";\nexport function accept() { assert.equal(runtime, true); console.log("accepted local runtime bytes"); }\n',
  )
  commit(acceptanceRoot, "matching runtime acceptance")
  writeFileSync(
    resolve(root, "tools/acceptance.ts"),
    'throw new Error("obsolete root-memory API");\n',
  )
  writePackage(
    root,
    "child",
    {
      ...packageManifest("waffle-child", {}, { "@waffle-os/runtime": sourcePeer }),
      ...sourceMetadata,
    },
    true,
  )
  writePackage(
    root,
    "base",
    {
      ...packageManifest(
        "@waffle-os/base",
        {
          ...(schema === 1 ? { "@waffle-os/runtime": sourceRuntimeUrl } : {}),
          "waffle-child":
            "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.13/waffle-child-0.0.13.tgz",
        },
        { "@waffle-os/runtime": sourcePeer },
      ),
      ...sourceMetadata,
    },
    false,
  )
  writeFileSync(
    resolve(root, ".gitignore"),
    "source-assets/\nsource-proof/\narchive-work/\nruntime/\ndist/\npackages/*/dist/\nout/\n*-out/\nhistorical-marker\nwrong-runtime/\n",
  )
  git(root, ["init", "-q"])
  commit(root, "source")
  writeFileSync(
    resolve(root, "packages/child/dist/tool.wasm"),
    Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0),
  )
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  git(root, ["tag", fromTag])
  const child = sourcePackage(root, "child", "waffle-child", true, archiveRoot)
  const base = sourcePackage(root, "base", "@waffle-os/base", false, archiveRoot)
  if (config.mutate) config.mutate(root, archiveRoot)
  const sourceCommit = git(root, ["rev-parse", "HEAD"])
  const sourceAssetBase = `https://github.com/waffle-computer/kernel/releases/download/${fromTag}`
  const licenseGate = {
    schema: "waffle-license-gate/1" as const,
    baseStrictPermissive: true,
    allowCopyleftFamilies: [] as string[],
    verified: true as const,
  }
  const proofPackages: Record<string, { spdx: unknown; correspondingSource: unknown }> = {}
  const orderedSources: { filename: string; sha256: string }[] = []
  const selectedPackages = config.subsetChildOnly ? [child] : [child, base]
  const packages = selectedPackages.map((item) => {
    const archive = resolve(archiveRoot, item.filename)
    cpSync(archive, resolve(assets, item.filename))
    const dir = item.sourceDirectory.replace(/^packages\//, "")
    const pkgRoot = resolve(root, item.sourceDirectory)
    const spdx = collectPackageSpdxClosure({
      repoRoot: root,
      packageName: item.name,
      packageDirectory: dir,
      sourceRoot: pkgRoot,
      packedRoot: pkgRoot,
      manifest: item.packageJson,
      artifacts: item.artifacts,
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    })
    const correspondingSource = buildCorrespondingSourceArchive({
      repoRoot: root,
      packageName: item.name,
      sourceDirectory: item.sourceDirectory,
      sourceCommit,
      sourceTree: item.sourceTree,
      packedRoot: pkgRoot,
      spdx,
      artifacts: item.artifacts,
      destinationDir: schema === 3 ? assets : sourceProofDir,
      assetBase: sourceAssetBase,
      upstreamPayloads: item.artifacts.length > 0 ? wasmUpstreamPayloads : [],
    })
    proofPackages[item.name] = { spdx, correspondingSource }
    orderedSources.push(correspondingSource)
    return {
      ...item,
      ...(schema === 2 || schema === 3 ? sourceMetadata : {}),
      ...(schema === 3 ? { spdx, correspondingSource } : {}),
      bytes: readFileSync(archive).length,
      sha256: sha256(archive),
    }
  })
  const manifest = {
    schema: `waffle-program-release/${schema}`,
    operation: "release",
    tag: fromTag,
    version: "0.0.13",
    sourceCommit,
    dirty: false,
    tagState: "tagged",
    assetBase: sourceAssetBase,
    runtime: {
      name: "@waffle-os/runtime",
      ...sourceMetadata,
      version: "0.0.105",
      url: sourceRuntimeUrl,
      bytes: 1,
      sha256: "old-runtime",
    },
    ...(schema === 3 ? { licenseGate } : {}),
    order: packages.map((item) => item.name),
    packages,
    installCheck: { registry: "none", requests: [], imports: [], wasm: [], runtimeRoots: 1 },
  }
  const manifestPath = resolve(assets, "program-release.json")
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(
    resolve(assets, "SHA256SUMS"),
    packages.map((item) => `${item.sha256}  ${item.filename}\n`).join(""),
  )
  const writeSourceProofFiles = (manifestDigest: string) => {
    if (schema === 3) {
      writeFileSync(resolve(assets, "SOURCE-SHA256SUMS"), formatSourceSums(orderedSources))
      return
    }
    writeFileSync(resolve(sourceProofDir, "SOURCE-SHA256SUMS"), formatSourceSums(orderedSources))
    writeFileSync(
      resolve(sourceProofDir, "source-proof.json"),
      `${JSON.stringify(
        {
          schema: "waffle-rebind-source-proof/1",
          fromTag,
          fromManifestSha256: manifestDigest,
          sourceCommit,
          licenseGate,
          packages: proofPackages,
        },
        null,
        2,
      )}\n`,
    )
  }
  const initialManifestSha = sha256(manifestPath)
  writeSourceProofFiles(initialManifestSha)
  const runtimeRoot = resolve(root, "runtime")
  mkdirSync(runtimeRoot, { recursive: true })
  writeFileSync(
    resolve(runtimeRoot, "package.json"),
    JSON.stringify(
      {
        name: "@waffle-os/runtime",
        version: "0.0.106",
        waffleHostInterface: config.targetHostInterface ?? 1,
        type: "module",
        exports: { ".": "./index.js" },
      },
      null,
      2,
    ) + "\n",
  )
  writeFileSync(resolve(runtimeRoot, "index.js"), "export const runtime = true;\n")
  const runtimeArchive = resolve(runtimeRoot, "waffle-0.0.106.tgz")
  pack(runtimeRoot, runtimeArchive)
  const out = resolve(root, "out")
  const fixtureOptions: RebindOptions = {
    root: acceptanceRoot,
    fromTag,
    fromManifestSha256: initialManifestSha,
    tag: targetTag,
    repository: "waffle-computer/kernel",
    runtime: { url: targetRuntimeUrl, sha256: sha256(runtimeArchive), tarball: runtimeArchive },
    hostInterface: config.targetHostInterface ?? 1,
    historicalRoot: root,
    acceptance,
    out,
    requireTag: false,
    fromAssets: assets,
    ...(schema !== 3 && !config.omitSourceProof ? { sourceProof: sourceProofDir } : {}),
    commandTimeoutMs: 60_000,
  }
  return {
    root,
    acceptanceRoot,
    assets,
    sourceProofDir,
    archiveRoot,
    manifestPath,
    runtimeArchive,
    out,
    writeSourceProofFiles,
    options: fixtureOptions,
  }
}

function updateSourceMetadata(fixture: ReturnType<typeof createFixture>) {
  const manifest = JSON.parse(readFileSync(fixture.manifestPath, "utf8"))
  for (const item of manifest.packages) {
    const archive = resolve(fixture.assets, item.filename)
    item.bytes = readFileSync(archive).length
    item.sha256 = sha256(archive)
  }
  writeFileSync(fixture.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(
    resolve(fixture.assets, "SHA256SUMS"),
    manifest.packages
      .map((item: { sha256: string; filename: string }) => `${item.sha256}  ${item.filename}\n`)
      .join(""),
  )
  const nextSha = sha256(fixture.manifestPath)
  fixture.writeSourceProofFiles(nextSha)
  fixture.options = { ...fixture.options, fromManifestSha256: nextSha }
}

function repackSourceArchive(
  fixture: ReturnType<typeof createFixture>,
  name: string,
  edit: (root: string) => void,
) {
  const filename = assetFilename(name, "0.0.13")
  const slug = name.replace(/^@/, "").replaceAll("/", "-")
  const extracted = resolve(fixture.root, `mutate-${slug}`)
  execFileSync("tar", ["-xzf", resolve(fixture.assets, filename), "-C", fixture.root])
  const packageRoot = resolve(fixture.root, "package")
  edit(packageRoot)
  const archive = resolve(fixture.archiveRoot, `${slug}-mutated.tgz`)
  pack(packageRoot, archive)
  cpSync(archive, resolve(fixture.assets, filename))
  rmSync(packageRoot, { recursive: true, force: true })
  rmSync(extracted, { recursive: true, force: true })
  updateSourceMetadata(fixture)
}

function assertPayloadsPreserved(
  fixture: ReturnType<typeof createFixture>,
  manifest: Awaited<ReturnType<typeof buildRebind>>,
) {
  for (const item of manifest.packages) {
    const original = resolve(fixture.assets, item.original!.filename)
    const rebound = resolve(fixture.out, "assets", item.filename)
    const originalFiles = execFileSync("tar", ["-tzf", original], { encoding: "utf8" }).split("\n")
    expect(execFileSync("tar", ["-tzf", rebound], { encoding: "utf8" }).split("\n")).toEqual(
      originalFiles,
    )
    for (const file of originalFiles.filter((name) => name && name !== "package/package.json")) {
      expect(execFileSync("tar", ["-xzOf", rebound, file])).toEqual(
        execFileSync("tar", ["-xzOf", original, file]),
      )
    }
  }
}

afterEach(async () => {
  const dir = scratch
  scratch = ""
  if (!dir) return
  await rm(dir, { recursive: true, force: true })
}, 60_000)

describe("program peer rebind", () => {
  test("rebinds with distinct historical checker and matching acceptance roots", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture()
    const refuseFetch = Object.assign(
      () => {
        throw new Error("Runtime network fetch is forbidden for the local-artifact fixture")
      },
      { preconnect: globalThis.fetch.preconnect },
    )
    const runtimeFetch = spyOn(globalThis, "fetch").mockImplementation(refuseFetch)
    let manifest
    try {
      manifest = await buildRebind(fixture.options)
      expect(runtimeFetch).not.toHaveBeenCalled()
    } finally {
      runtimeFetch.mockRestore()
    }
    expect(manifest.schema).toBe("waffle-program-release/3")
    expect(manifest.operation).toBe("peer-rebind")
    expect(manifest.licenseGate.verified).toBe(true)
    expect(manifest.rebind?.sourceProof?.kind).toBe("verified-source-proof")
    expect(manifest.runtime.waffleHostInterface).toBe(hostInterface)
    expect(manifest.installCheck.runtimeLockEntries).toBe(1)
    expect(manifest.installCheck.hostInterfaces).toHaveLength(2)
    expect(manifest.version).toBe("0.0.14")
    expect(manifest.runtime.version).toBe("0.0.106")
    expect(manifest.sourceCommit).toBe(git(fixture.root, ["rev-parse", "HEAD"]))
    expect(manifest.rebind?.from.manifestSha256).toBe(fixture.options.fromManifestSha256)
    expect(manifest.rebind?.toolCommit).toBe(git(repository, ["rev-parse", "HEAD"]))
    expect(manifest.rebind?.toolDirty).toBe(git(repository, ["status", "--porcelain"]) !== "")
    expect(manifest.rebind?.toolCommit).not.toBe(git(fixture.acceptanceRoot, ["rev-parse", "HEAD"]))
    expect(manifest.installCheck.runtimeRoots).toBe(1)
    expect(manifest.packages.map((item) => item.version)).toEqual(["0.0.14", "0.0.14"])
    expect(manifest.packages[0]?.changedFiles).toEqual(["package.json"])
    expect(manifest.packages[0]?.original?.version).toBe("0.0.13")
    expect(manifest.rebind?.historicalChecker.toolsTree).toBe(
      git(fixture.root, ["rev-parse", "HEAD:tools"]),
    )
    expect(readdirNames(fixture.out)).toEqual(["assets"])
    const baseJson = JSON.parse(
      execFileSync(
        "tar",
        ["-xzOf", resolve(fixture.out, "assets/waffle-os-base-0.0.14.tgz"), "package/package.json"],
        { encoding: "utf8" },
      ),
    )
    expect(baseJson.dependencies["@waffle-os/runtime"]).toBeUndefined()
    expect(baseJson.peerDependencies["@waffle-os/runtime"]).toBe("*")
    expect(baseJson.waffleHostInterface).toBe(1)
    expect(baseJson.dependencies["waffle-child"]).toContain("programs-v0.0.14")
    expect(baseJson.version).toBe("0.0.14")
    assertPayloadsPreserved(fixture, manifest)
    expect(manifest.rebind?.acceptance?.commit).not.toBe(manifest.sourceCommit)
    expect(manifest.rebind?.acceptance?.sha256).not.toBe(
      sha256(resolve(fixture.root, "tools/acceptance.ts")),
    )
    expect(manifest.installCheck.acceptance?.source).toEqual(manifest.rebind?.acceptance)
    const saved = JSON.parse(
      readFileSync(resolve(fixture.out, "assets/program-release.json"), "utf8"),
    )
    expect(saved.rebind.acceptance).toEqual(manifest.rebind?.acceptance)
    expect(manifest.rebind?.runtimeInput).toMatchObject({
      kind: "local-artifact",
      provisional: true,
    })
    expect(manifest.installCheck.acceptance?.output).toBe("accepted local runtime bytes")
    expect(manifest.rebind?.acceptance).toEqual({
      script: "tools/acceptance.ts",
      commit: git(fixture.acceptanceRoot, ["rev-parse", "HEAD"]),
      sha256: sha256(resolve(fixture.acceptanceRoot, "tools/acceptance.ts")),
      sources: ["tools/acceptance-helper.ts", "tools/acceptance.ts"].map((path) => ({
        path,
        sha256: sha256(resolve(fixture.acceptanceRoot, path)),
      })),
    })
  }, 60_000)

  test.each([
    "entry",
    "import",
    "untracked",
    "outside",
    "symlink",
    "false-root",
    "empty-root",
  ] as const)(
    "rejects acceptance source with %s identity violation",
    async (violation) => {
      scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
      const fixture = createFixture()
      const helper = resolve(fixture.acceptanceRoot, "tools/acceptance-helper.ts")
      const entry = resolve(fixture.acceptanceRoot, "tools/acceptance.ts")
      const outside = resolve(scratch, "external.ts")
      writeFileSync(outside, "export function accept() {}\n")
      if (violation === "entry") writeFileSync(entry, 'console.log("unchecked");\n')
      if (violation === "import") writeFileSync(helper, "export function accept() {}\n")
      if (violation === "untracked") {
        git(fixture.acceptanceRoot, ["rm", "--cached", helper])
        git(fixture.acceptanceRoot, [
          "-c",
          "user.name=fixture",
          "-c",
          "user.email=fixture@invalid",
          "commit",
          "-qm",
          "untracked helper",
        ])
      }
      if (violation === "outside") {
        writeFileSync(entry, 'import {accept} from "../../external.ts"; accept();\n')
        commit(fixture.acceptanceRoot, "outside import")
      }
      if (violation === "symlink") {
        rmSync(helper)
        symlinkSync(outside, helper)
        commit(fixture.acceptanceRoot, "outside symlink")
      }
      let options = fixture.options
      if (violation === "false-root") options = { ...options, root: fixture.root }
      if (violation === "empty-root") options = { ...options, root: "" }
      await expect(buildRebind(options)).rejects.toThrow(
        /Acceptance source (identity differs|is not a tracked regular file|escapes its source root)/,
      )
      expect(readdirNames(fixture.out)).toEqual(["assets"])
    },
    60_000,
  )

  test.each(["import", "require"] as const)(
    "rejects runtime-computed %s before unchecked module executes",
    async (kind) => {
      scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
      const fixture = createFixture()
      const marker = resolve(scratch, "unchecked-executed")
      const outside = resolve(scratch, "unchecked.ts")
      writeFileSync(
        outside,
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran"); export const value = 1;\n`,
      )
      const entry = resolve(fixture.acceptanceRoot, "tools/acceptance.ts")
      const load = kind === "import" ? "await import(path)" : "require(path)"
      writeFileSync(entry, `const path = ${JSON.stringify(outside)}; ${load};\n`)
      commit(fixture.acceptanceRoot, "computed module load")
      await expect(buildRebind(fixture.options)).rejects.toThrow(
        /Acceptance module path must be a string literal/,
      )
      expect(existsSync(marker)).toBe(false)
    },
    60_000,
  )

  test("literal dynamic imports remain source-bound without matching comment or string text", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture()
    const entry = resolve(fixture.acceptanceRoot, "tools/acceptance.ts")
    writeFileSync(
      entry,
      'const text = "import(unchecked) require(unchecked)"; /* import(unchecked) */\nconst helper = await import("./acceptance-helper.ts"); helper.accept();\n',
    )
    commit(fixture.acceptanceRoot, "literal module load")
    const manifest = await buildRebind(fixture.options)
    expect(manifest.installCheck.acceptance?.output).toBe("accepted local runtime bytes")
    expect(manifest.rebind?.acceptance?.sources.map((source) => source.path)).toEqual([
      "tools/acceptance-helper.ts",
      "tools/acceptance.ts",
    ])
  }, 60_000)

  test.each([1, 2] as const)(
    "schema-%i rebind authenticates interface 1 before rewriting to 2",
    async (schema) => {
      scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
      const fixture = createFixture({ schema, sourceHostInterface: 1, targetHostInterface: 2 })
      const sourceHash = sha256(fixture.manifestPath)
      const source = JSON.parse(readFileSync(fixture.manifestPath, "utf8"))
      const result = await buildRebind(fixture.options)
      expect(result.runtime.waffleHostInterface).toBe(reboundHostInterface)
      expect(result.rebind?.from.runtime.waffleHostInterface).toBe(hostInterface)
      expect(result.rebind?.from.manifestSha256).toBe(sourceHash)
      expect(sha256(fixture.manifestPath)).toBe(sourceHash)
      expect(result.sourceCommit).toBe(source.sourceCommit)
      expect(result.installCheck.runtimeRoots).toBe(1)
      expect(result.installCheck.runtimeLockEntries).toBe(1)
      expect(result.installCheck.hostInterfaces).toEqual([
        { name: "waffle-child", waffleHostInterface: reboundHostInterface },
        { name: "@waffle-os/base", waffleHostInterface: reboundHostInterface },
      ])
      expect(result.packages.map((item) => item.artifacts)).toEqual(
        source.packages.map((item: { artifacts: unknown }) => item.artifacts),
      )
      expect(result.packages.map((item) => item.guests)).toEqual(
        source.packages.map((item: { guests: unknown }) => item.guests),
      )
      expect(result.packages.map((item) => item.sourceTree)).toEqual(
        source.packages.map((item: { sourceTree: string }) => item.sourceTree),
      )
      assertPayloadsPreserved(fixture, result)
    },
    60_000,
  )

  test.each([1, 2] as const)(
    "schema-%i rejects source metadata matching target but not source runtime",
    async (schema) => {
      scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
      const fixture = createFixture({ schema, sourceHostInterface: 1, targetHostInterface: 2 })
      repackSourceArchive(fixture, "waffle-child", (root) => {
        const path = resolve(root, "package.json")
        const metadata = JSON.parse(readFileSync(path, "utf8"))
        metadata.waffleHostInterface = 2
        writeFileSync(path, `${JSON.stringify(metadata, null, 2)}\n`)
      })
      await expect(buildRebind(fixture.options)).rejects.toThrow(
        schema === 1
          ? /requires waffleHostInterface 2, runtime provides 1/
          : /source metadata differs/,
      )
    },
  )

  test("schema-2 refuses a release member inconsistent with its source runtime", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture({ schema: 2, targetHostInterface: 2 })
    const source = JSON.parse(readFileSync(fixture.manifestPath, "utf8"))
    source.packages[0].waffleHostInterface = 2
    writeFileSync(fixture.manifestPath, `${JSON.stringify(source, null, 2)}\n`)
    updateSourceMetadata(fixture)
    await expect(buildRebind(fixture.options)).rejects.toThrow(
      /requires waffleHostInterface 2, runtime provides 1/,
    )
  })

  test("schema-2 refuses a requested output interface that differs from the target archive", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture({ schema: 2, targetHostInterface: 2 })
    await expect(buildRebind({ ...fixture.options, hostInterface: 1 })).rejects.toThrow(
      /rebind requirement requires waffleHostInterface 1, runtime provides 2/,
    )
  })

  test("schema-1 migration is explicit and requires source-bound acceptance and a matching integer", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture()
    await expect(buildRebind({ ...fixture.options, acceptance: undefined })).rejects.toThrow(
      /Schema-1 migration requires source-bound --acceptance/,
    )
    await expect(
      buildRebind({
        ...fixture.options,
        hostInterface: 2,
        out: resolve(fixture.root, "mismatch-out"),
      }),
    ).rejects.toThrow(/requires waffleHostInterface 2, runtime provides 1/)
    await expect(
      buildRebind({
        ...fixture.options,
        hostInterface: 0,
        out: resolve(fixture.root, "invalid-interface-out"),
      }),
    ).rejects.toThrow(/positive safe integer/)
  })

  test("schema-1 refuses an explicit integer inconsistent with its source runtime", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture({ sourceHostInterface: 1 })
    repackSourceArchive(fixture, "waffle-child", (root) => {
      const path = resolve(root, "package.json")
      const manifest = JSON.parse(readFileSync(path, "utf8"))
      manifest.waffleHostInterface = 2
      writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
    })
    await expect(buildRebind(fixture.options)).rejects.toThrow(
      /requires waffleHostInterface 2, runtime provides 1/,
    )
  })

  test("schema-1 refuses an explicit integer without an authenticated source runtime integer", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture({ sourceHostInterface: 1, targetHostInterface: 2 })
    const source = JSON.parse(readFileSync(fixture.manifestPath, "utf8"))
    delete source.runtime.waffleHostInterface
    writeFileSync(fixture.manifestPath, `${JSON.stringify(source, null, 2)}\n`)
    updateSourceMetadata(fixture)
    await expect(buildRebind(fixture.options)).rejects.toThrow(
      /source runtime.*positive safe integer/,
    )
  })

  test("schema-2 source metadata cannot use the schema-1 migration exception", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture()
    const manifest = JSON.parse(readFileSync(fixture.manifestPath, "utf8"))
    manifest.schema = "waffle-program-release/2"
    manifest.runtime.waffleHostInterface = 1
    writeFileSync(fixture.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    updateSourceMetadata(fixture)
    await expect(buildRebind(fixture.options)).rejects.toThrow(/positive safe integer/)
  })

  test("a historical checker or policy refusal stops migration", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture({ checker: 'throw new Error("historical policy refusal");\n' })
    await expect(buildRebind(fixture.options)).rejects.toThrow()
    expect(readdirNames(fixture.out)).toEqual(["assets"])
    expect(readdirNames(resolve(fixture.out, "assets"))).toEqual([])
  })

  test("changed artifact bytes are refused even when archive pins are updated", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture()
    repackSourceArchive(fixture, "waffle-child", (root) => {
      const file = resolve(root, "dist/tool.wasm")
      const bytes = readFileSync(file)
      bytes[0] = 1
      writeFileSync(file, bytes)
    })
    await expect(buildRebind(fixture.options)).rejects.toThrow(/artifact hash differs/)
  })

  test("refuses a wrong source manifest hash", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture()
    await expect(
      buildRebind({ ...fixture.options, fromManifestSha256: "0".repeat(64) }),
    ).rejects.toThrow(/Source manifest hash differs/)
  })

  test("uses the supplied runtime archive and rejects wrong hash or package version", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture()
    const manifest = await buildRebind(fixture.options)
    expect(manifest.runtime.sha256).toBe(sha256(fixture.runtimeArchive))
    await expect(
      buildRebind({
        ...fixture.options,
        out: resolve(fixture.root, "wrong-hash-out"),
        runtime: { ...fixture.options.runtime, sha256: "0".repeat(64) },
      }),
    ).rejects.toThrow(/Runtime asset hash differs/)

    const missingInterfaceRuntime = resolve(scratch, "missing-interface-runtime")
    mkdirSync(missingInterfaceRuntime, { recursive: true })
    writeFileSync(
      resolve(missingInterfaceRuntime, "package.json"),
      JSON.stringify(
        {
          name: "@waffle-os/runtime",
          version: "0.0.106",
          type: "module",
          exports: { ".": "./index.js" },
        },
        null,
        2,
      ) + "\n",
    )
    writeFileSync(resolve(missingInterfaceRuntime, "index.js"), "export const runtime = true;\n")
    const missingInterfaceArchive = resolve(missingInterfaceRuntime, "waffle-0.0.106.tgz")
    pack(missingInterfaceRuntime, missingInterfaceArchive)
    await expect(
      buildRebind({
        ...fixture.options,
        out: resolve(fixture.root, "missing-interface-out"),
        runtime: {
          url: targetRuntimeUrl,
          sha256: sha256(missingInterfaceArchive),
          tarball: missingInterfaceArchive,
        },
      }),
    ).rejects.toThrow(/positive safe integer/)

    const wrongRuntime = resolve(fixture.root, "wrong-runtime")
    mkdirSync(wrongRuntime, { recursive: true })
    writeFileSync(
      resolve(wrongRuntime, "package.json"),
      JSON.stringify(
        {
          name: "@waffle-os/runtime",
          version: "0.0.105",
          waffleHostInterface: 1,
          type: "module",
          exports: { ".": "./index.js" },
        },
        null,
        2,
      ) + "\n",
    )
    writeFileSync(resolve(wrongRuntime, "index.js"), "export const runtime = false;\n")
    const wrongArchive = resolve(wrongRuntime, "waffle-0.0.105.tgz")
    pack(wrongRuntime, wrongArchive)
    await expect(
      buildRebind({
        ...fixture.options,
        out: resolve(fixture.root, "wrong-version-out"),
        runtime: { url: targetRuntimeUrl, sha256: sha256(wrongArchive), tarball: wrongArchive },
      }),
    ).rejects.toThrow(/Runtime URL names 0.0.106, its package is 0.0.105/)
  }, 60_000)

  test("refuses a target runtime older than the source runtime, and a published one at its version", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture()
    for (const version of ["0.0.104", "0.0.105"]) {
      const archive = packRuntime(resolve(scratch, `published-${version}`), version)
      await expect(
        buildRebind({
          ...fixture.options,
          out: resolve(fixture.root, `published-${version}-out`),
          runtime: { url: runtimeReleaseUrl(version), sha256: sha256(archive), tarball: archive },
        }),
      ).rejects.toThrow(`target runtime ${version} is not newer than source runtime 0.0.105`)
    }

    const candidateCommit = "c".repeat(40)
    const candidate = (version: string) => {
      const archive = packRuntime(
        resolve(scratch, `candidate-${version}`),
        version,
        candidateCommit,
      )
      return {
        url: pathToFileURL(archive).href,
        sha256: sha256(archive),
        tarball: archive,
        candidateSourceCommit: candidateCommit,
      }
    }
    await expect(
      buildRebind({
        ...fixture.options,
        out: resolve(fixture.root, "candidate-older-out"),
        runtime: candidate("0.0.104"),
      }),
    ).rejects.toThrow("target runtime 0.0.104 is not newer than source runtime 0.0.105")
    const manifest = await buildRebind({
      ...fixture.options,
      out: resolve(fixture.root, "candidate-same-out"),
      runtime: candidate("0.0.105"),
    })
    expect(manifest.runtime.version).toBe("0.0.105")
    expect(manifest.runtime.input).toEqual({
      kind: "local-candidate",
      sourceCommit: candidateCommit,
    })
  }, 60_000)

  test("runtime checksum and publication metadata never change program archive bytes", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture()
    const candidate = await buildRebind(fixture.options)
    const source = resolve(fixture.root, "runtime/index.js")
    writeFileSync(
      source,
      'export const runtime = true;\nexport const workflowMarker = "actual draft bytes";\n',
    )
    const actualArchive = resolve(fixture.root, "runtime/actual.tgz")
    pack(dirname(source), actualArchive)
    const final = await buildRebind({
      ...fixture.options,
      out: resolve(fixture.root, "published-out"),
      runtime: {
        ...fixture.options.runtime,
        tarball: actualArchive,
        sha256: sha256(actualArchive),
      },
      runtimePublished: true,
    })
    expect(final.runtime.sha256).not.toBe(candidate.runtime.sha256)
    expect(final.packages.map((item) => item.sha256)).toEqual(
      candidate.packages.map((item) => item.sha256),
    )
    expect(final.rebind?.runtimeInput.provisional).toBe(false)
  }, 60_000)

  test("refuses changed tracked bytes and unexplained files", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const tracked = createFixture()
    repackSourceArchive(tracked, "waffle-child", (root) =>
      writeFileSync(resolve(root, "index.js"), "changed\n"),
    )
    await expect(buildRebind(tracked.options)).rejects.toThrow(/changed tracked index.js/)

    const extra = createFixture()
    repackSourceArchive(extra, "@waffle-os/base", (root) => {
      const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
      manifest.files.push("extra.txt")
      writeFileSync(resolve(root, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`)
      writeFileSync(resolve(root, "extra.txt"), "extra\n")
    })
    await expect(buildRebind(extra.options)).rejects.toThrow(/unexplained file extra.txt/)
  }, 60_000)

  test("refuses a missing artifact and a failed identity repack", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const missing = createFixture()
    repackSourceArchive(missing, "waffle-child", (root) => rmSync(resolve(root, "dist/tool.wasm")))
    await expect(buildRebind(missing.options)).rejects.toThrow(/missing artifact dist\/tool.wasm/)

    const failed = createFixture()
    execFileSync("tar", [
      "-xzf",
      resolve(failed.assets, "waffle-os-base-0.0.13.tgz"),
      "-C",
      failed.root,
    ])
    const raw = resolve(failed.archiveRoot, "raw.tgz")
    execFileSync("tar", ["-czf", raw, "-C", failed.root, "package"])
    cpSync(raw, resolve(failed.assets, "waffle-os-base-0.0.13.tgz"))
    rmSync(resolve(failed.root, "package"), { recursive: true, force: true })
    updateSourceMetadata(failed)
    await expect(buildRebind(failed.options)).rejects.toThrow(/identity repack differs/)
  }, 60_000)

  test("refuses an old URL, a dirty historical root, and a tag naming another commit", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const oldUrl = createFixture()
    repackSourceArchive(oldUrl, "@waffle-os/base", (root) => {
      const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
      manifest.metadata = `programs-v0.0.13/${manifest.name}`
      writeFileSync(resolve(root, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`)
    })
    await expect(buildRebind(oldUrl.options)).rejects.toThrow(/kept its old program URL/)

    const dirty = createFixture()
    writeFileSync(resolve(dirty.root, "dirty.txt"), "dirty\n")
    await expect(buildRebind(dirty.options)).rejects.toThrow(/Historical root is dirty/)

    const wrongTag = createFixture()
    const tree = git(wrongTag.root, ["rev-parse", "HEAD^{tree}"])
    const otherCommit = execFileSync(
      "git",
      ["-C", wrongTag.root, "commit-tree", tree, "-p", "HEAD"],
      {
        encoding: "utf8",
        input: "different tag commit\n",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "fixture",
          GIT_AUTHOR_EMAIL: "fixture@invalid",
          GIT_COMMITTER_NAME: "fixture",
          GIT_COMMITTER_EMAIL: "fixture@invalid",
        },
      },
    ).trim()
    git(wrongTag.root, ["tag", targetTag, otherCommit])
    await expect(buildRebind(wrongTag.options)).rejects.toThrow(/names .* not historical/)
  }, 60_000)

  test("keeps updater fields and historical source identity on a tagged rebind", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture()
    git(fixture.root, ["tag", targetTag])
    const result = await buildRebind({ ...fixture.options, requireTag: true })
    expect(result.schema).toBe("waffle-program-release/3")
    expect(result.tagState).toBe("tagged")
    expect(result.dirty).toBe(false)
    const base = result.packages.find((item) => item.name === "@waffle-os/base")
    expect(base).toMatchObject({
      version: "0.0.14",
      sourceDirectory: "packages/base",
      sourceTree: git(fixture.root, ["rev-parse", "HEAD:packages/base"]),
      url: "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.14/waffle-os-base-0.0.14.tgz",
    })
    expect(result.sourceCommit).toBe(git(fixture.root, ["rev-parse", "HEAD"]))
  }, 60_000)

  test("rejects a historical HEAD that differs from the original source", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture()
    git(fixture.root, [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "new head",
    ])
    await expect(buildRebind(fixture.options)).rejects.toThrow(/Historical HEAD differs/)
  })

  test("shared lockfile check rejects nested duplicate waffle resolutions", () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    writeFileSync(
      resolve(scratch, "bun.lock"),
      JSON.stringify({
        packages: {
          waffle: ["waffle@" + targetRuntimeUrl],
          "child/waffle": ["waffle@" + sourceRuntimeUrl],
        },
      }),
    )
    expect(() => assertLockfile(scratch, new Map([["waffle", targetRuntimeUrl]]))).toThrow(
      /one waffle lock entry/,
    )
  })

  test("schema-2 prepared release fixtures use the same strict install verification", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const runtime = await prepareRuntimeFixture(scratch, "0.0.106")
    const root = preparedFixture(scratch, "prepared-source")
    const checker = resolve(root, "tools/program-package.ts")
    mkdirSync(dirname(checker), { recursive: true })
    writeFileSync(
      checker,
      'import assert from "node:assert/strict";\nassert.notEqual(process.cwd(), import.meta.dirname + "/..");\n',
    )
    commit(root, "historical fixture checker")
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
    git(root, ["tag", fromTag])
    const oldUrl = runtimeReleaseUrl(runtime.version)
    const fromOut = resolve(scratch, "normal-release")
    const normal = await buildRelease({
      root,
      tag: fromTag,
      version: "0.0.13",
      families: ["base"],
      out: fromOut,
      runtime: { url: oldUrl, sha256: runtime.sha256, tarball: runtime.archive },
    })
    expect(normal.operation).toBe("release")
    const nextRuntime = resolve(scratch, "next-runtime")
    mkdirSync(nextRuntime)
    execFileSync("tar", ["-xzf", runtime.archive, "-C", nextRuntime, "--strip-components=1"])
    const nextManifest = JSON.parse(readFileSync(resolve(nextRuntime, "package.json"), "utf8"))
    const nextVersion = "0.0.107"
    nextManifest.version = nextVersion
    writeFileSync(
      resolve(nextRuntime, "package.json"),
      JSON.stringify(nextManifest, null, 2) + "\n",
    )
    const nextArchive = resolve(scratch, `waffle-${nextVersion}.tgz`)
    pack(nextRuntime, nextArchive)
    const result = await buildRebind({
      root: repository,
      historicalRoot: root,
      repository: "waffle-computer/kernel",
      fromTag,
      fromManifestSha256: sha256(resolve(fromOut, "assets/program-release.json")),
      fromAssets: fromOut,
      tag: targetTag,
      out: resolve(scratch, "rebuilt-metadata"),
      hostInterface: runtimeHostInterface,
      runtime: {
        url: runtimeReleaseUrl(nextVersion),
        sha256: sha256(nextArchive),
        tarball: nextArchive,
      },
      requireTag: false,
      commandTimeoutMs: 60_000,
    })
    expect(result.packages.map((item) => item.guests)).toEqual(
      normal.packages.map((item) => item.guests),
    )
    type Artifacts = { readonly path: string; readonly bytes: number; readonly sha256: string }
    type Manifest = {
      readonly packages: readonly { readonly name: string; readonly artifacts: Artifacts[] }[]
    }
    const symbolArtifacts = (manifest: Manifest) =>
      manifest.packages
        .find((item) => item.name === "@waffle-os/coreutils")
        ?.artifacts.filter((artifact) => artifact.path.includes("-symbols."))
    const opted = symbolArtifacts(normal)
    expect(opted?.map((artifact) => artifact.path)).toEqual([
      "dist/echo-symbols.json",
      "dist/echo-symbols.ts",
    ])
    expect(symbolArtifacts(result)).toEqual(opted)
    expect(result.schema).toBe("waffle-program-release/3")
    expect(result.rebind?.sourceProof?.kind).toBe("release-manifest")
    expect(result.installCheck.runtimeRoots).toBe(1)
    expect(result.runtime.version).toBe(nextVersion)
    expect(result.runtime.waffleHostInterface).toBe(runtimeHostInterface)
    expect(result.packages.every((item) => item.waffleHostInterface === runtimeHostInterface)).toBe(
      true,
    )
    for (const item of result.packages) {
      verifyCorrespondingSourceArchive(
        resolve(scratch, "rebuilt-metadata/assets", item.correspondingSource.filename),
        item.name,
        item.correspondingSource,
        item.artifacts,
        item.spdx,
      )
    }
  }, 180_000)

  test.each([1, 2] as const)(
    "rejects pre-gate schema-%i history without equivalent verified source proof",
    async (schema) => {
      scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
      const fixture = createFixture({ schema, omitSourceProof: true })
      await expect(buildRebind(fixture.options)).rejects.toThrow(
        /Pre-gate source release.*lacks verified corresponding source proof/,
      )
      expect(existsSync(resolve(fixture.out, "assets/program-release.json"))).toBe(false)
    },
    60_000,
  )

  test("rejects tampered original corresponding source on schema-3 rebind without writing a receipt", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture({ schema: 3 })
    const manifest = JSON.parse(readFileSync(fixture.manifestPath, "utf8"))
    const sourceFile = resolve(fixture.assets, manifest.packages[0].correspondingSource.filename)
    const bytes = Buffer.from(readFileSync(sourceFile))
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff
    writeFileSync(sourceFile, bytes)
    await expect(buildRebind(fixture.options)).rejects.toThrow(
      /corresponding source SHA-256 differs/,
    )
    expect(existsSync(resolve(fixture.out, "assets/program-release.json"))).toBe(false)
  }, 60_000)

  test("rejects manifest-only pre-gate --source-proof even with recomputed hashes", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture({ schema: 2 })
    const proofPath = resolve(fixture.sourceProofDir, "source-proof.json")
    const proof = JSON.parse(readFileSync(proofPath, "utf8"))
    const childEntry = proof.packages["waffle-child"]
    const childReceipt = childEntry.correspondingSource
    const realManifest = verifyCorrespondingSourceArchive(
      resolve(fixture.sourceProofDir, childReceipt.filename),
      "waffle-child",
      childReceipt,
      childReceipt.artifacts,
      childEntry.spdx,
    )
    const strippedManifest: CorrespondingSourceManifest = {
      ...realManifest,
      patches: [],
      buildInputs: [],
      licenseFiles: [],
      dependencyArchives: [],
      cargoVendorConfig: null,
      transformerReceipt: null,
      upstreamPayloads: [],
    }
    const strippedManifestBytes = Buffer.from(`${JSON.stringify(strippedManifest, null, 2)}\n`)
    const fakeTar = createDeterministicTarGz([
      { path: "source-manifest.json", bytes: strippedManifestBytes, mode: 0o644 },
    ])
    const fakeSha = createHash("sha256").update(fakeTar).digest("hex")
    const fakeFilename = sourceArchiveFilename("waffle-child", fakeSha)
    writeFileSync(resolve(fixture.sourceProofDir, fakeFilename), fakeTar)
    childEntry.correspondingSource = {
      ...childReceipt,
      filename: fakeFilename,
      url: `https://github.com/waffle-computer/kernel/releases/download/${fromTag}/${fakeFilename}`,
      bytes: fakeTar.length,
      sha256: fakeSha,
      manifestSha256: createHash("sha256").update(strippedManifestBytes).digest("hex"),
    }
    writeFileSync(proofPath, `${JSON.stringify(proof, null, 2)}\n`)
    const orderedSources = [
      proof.packages["waffle-child"].correspondingSource,
      proof.packages["@waffle-os/base"].correspondingSource,
    ]
    writeFileSync(
      resolve(fixture.sourceProofDir, "SOURCE-SHA256SUMS"),
      formatSourceSums(orderedSources),
    )
    await expect(buildRebind(fixture.options)).rejects.toThrow(
      /corresponding source has no build inputs/,
    )
    expect(existsSync(resolve(fixture.out, "assets/program-release.json"))).toBe(false)
  }, 60_000)

  test("shared runtime checker rejects two physical runtimes", () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const consumer = resolve(scratch, "consumer")
    mkdirSync(resolve(consumer, "node_modules/@waffle-os/runtime"), { recursive: true })
    mkdirSync(resolve(consumer, "node_modules/child/node_modules/@waffle-os/runtime"), {
      recursive: true,
    })
    const packageJson = JSON.stringify({ name: "waffle", version: "0.0.106" })
    writeFileSync(resolve(consumer, "node_modules/@waffle-os/runtime/package.json"), packageJson)
    writeFileSync(
      resolve(consumer, "node_modules/child/node_modules/@waffle-os/runtime/package.json"),
      packageJson,
    )
    expect(() => assertOnePhysicalRuntime(consumer, "0.0.106", hostInterface)).toThrow(
      /one physical waffle runtime/,
    )
  })

  test("schema-3 rebind accepts a release archived before the tools shared the Wasm format module", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture({ schema: 3, preSharedFormatTools: "stubbed" })
    expect(existsSync(resolve(fixture.root, "tools/wasm-format.ts"))).toBe(false)
    const rebound = await buildRebind(fixture.options)
    expect(rebound.schema).toBe("waffle-program-release/3")
    expect(rebound.packages).toHaveLength(2)
  }, 60_000)

  test("a Wasm source archive whose tools import the Wasm format module but lack it is refused", () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    expect(() => createFixture({ schema: 3, preSharedFormatTools: "dangling" })).toThrow(
      /missing required Wasm build input tools\/wasm-format\.ts/,
    )
  }, 60_000)

  test("schema-3 rebind succeeds for a single-family subset release of a @waffle-os/base member", async () => {
    scratch = mkdtempSync(resolve(tmpdir(), "waffle-program-rebind-test-"))
    const fixture = createFixture({ schema: 3, subsetChildOnly: true })
    const rebound = await buildRebind(fixture.options)
    expect(rebound.schema).toBe("waffle-program-release/3")
    expect(rebound.packages).toHaveLength(1)
    expect(rebound.packages[0]?.name).toBe("waffle-child")
    expect(rebound.packages[0]?.spdx.inBaseClosure).toBe(true)
  }, 60_000)
})

function readdirNames(path: string) {
  return execFileSync("find", [path, "-mindepth", "1", "-maxdepth", "1", "-printf", "%f\\n"], {
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .filter(Boolean)
    .sort()
}

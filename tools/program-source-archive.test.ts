import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { cappedWasiFixture } from "../packages/python/scripts/wasi-artifact-fixture.ts"
import { collectPackageSpdxClosure } from "./program-license-closure.ts"
import { wasiLibcNotices } from "./program-notices.ts"
import { readWasiLibcPin } from "./wasi-libc-install.ts"
import {
  buildCorrespondingSourceArchive,
  createDeterministicTarGz,
  ensurePinnedUpstreamPayloads,
  familyRunsPreparingStep,
  importedToolPaths,
  prepareExtractedOfflineBuild,
  preparingStepInputs,
  readDeterministicTarGz,
  readDeterministicTarGzEntries,
  reconstructFromSourceArchive,
  sourceArchiveFilename,
  wasmBuildToolsAt,
  verifyCorrespondingSourceArchive,
  verifyCorrespondingSourceBytes,
  type CorrespondingSourceManifest,
  type CorrespondingSourceReceipt,
  type TarEntry,
} from "./program-source-archive.ts"
import { preparedReference } from "./program-preparation.ts"
import { wafflifyPreparation } from "./program-wafflify.ts"

const repository = resolve(import.meta.dirname, "..")
let scratch = ""

beforeAll(() => {
  mkdirSync(resolve(repository, ".build"), { recursive: true })
  scratch = mkdtempSync(resolve(repository, ".build/source-archive-test-"))
})

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true })
}, 60_000)

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root].concat(args), { encoding: "utf8" }).trim()
}

/**
 * Build Git's shipped files in an extracted source archive, with the checkout's esbuild as the
 * compiler, since the archive holds sources and not the compiler.
 */
function rebuildGitFromArchive(
  gitDir: string,
  root: string,
  artifacts: readonly { readonly path: string }[],
): Record<string, Buffer> {
  const pkg = resolve(root, "repo/packages/git")
  symlinkSync(
    realpathSync(resolve(gitDir, "node_modules/esbuild")),
    resolve(pkg, "node_modules/esbuild"),
  )
  execFileSync("node", ["scripts/build-git.ts"], { cwd: pkg, timeout: 120_000 })
  execFileSync("node", ["scripts/git-notices.ts"], { cwd: pkg, timeout: 120_000 })
  return Object.fromEntries(artifacts.map(({ path }) => [path, readFileSync(resolve(pkg, path))]))
}

/** Re-seal a source archive after a test edits its entries and manifest, as a forger would. */
function resealSourceArchive(
  entries: Map<string, Buffer>,
  manifest: CorrespondingSourceManifest,
  receipt: CorrespondingSourceReceipt,
): { readonly outer: Buffer; readonly receipt: CorrespondingSourceReceipt } {
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)
  entries.set("source-manifest.json", manifestBytes)
  const outer = createDeterministicTarGz(
    Array.from(entries, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
  )
  const sha = sha256(outer)
  const filename = sourceArchiveFilename(manifest.packageName, sha)
  return {
    outer,
    receipt: {
      ...receipt,
      filename,
      url: `${receipt.url.slice(0, receipt.url.lastIndexOf("/") + 1)}${filename}`,
      bytes: outer.length,
      sha256: sha,
      manifestSha256: sha256(manifestBytes),
    },
  }
}

function withoutBuildInput(
  entries: ReadonlyMap<string, Buffer>,
  manifest: CorrespondingSourceManifest,
  receipt: CorrespondingSourceReceipt,
  path: string,
) {
  const stripped = new Map(entries)
  expect(stripped.delete(`repo/${path}`)).toBe(true)
  const buildInputs = manifest.buildInputs.filter((item) => item.path !== path)
  return resealSourceArchive(stripped, { ...manifest, buildInputs }, receipt)
}

describe("content-addressed corresponding source archive", () => {
  test("rejects a corrupt mirror and rebuilds bit-for-bit from a verified source archive", async () => {
    const repo = resolve(scratch, "fixture-repo")
    const pkgDir = resolve(repo, "packages/demo")
    mkdirSync(resolve(pkgDir, "patches"), { recursive: true })
    mkdirSync(resolve(pkgDir, "scripts"), { recursive: true })
    mkdirSync(resolve(pkgDir, "src"), { recursive: true })

    const upstreamFile = Buffer.from("line-1\noriginal-body\n", "utf8")
    const upstreamTar = createDeterministicTarGz([
      { path: "upstream-1.0/main.txt", bytes: upstreamFile, mode: 0o644 },
    ])
    const upstreamSha = sha256(upstreamTar)
    const sourceUrl = "https://example.invalid/demo/upstream-1.0.tar.gz"

    const patchText = [
      "--- a/main.txt",
      "+++ b/main.txt",
      "@@ -1,2 +1,2 @@",
      " line-1",
      "-original-body",
      "+patched-wasi-body",
      "",
    ].join("\n")
    writeFileSync(resolve(pkgDir, "patches/wasi.patch"), patchText)
    const patchSha = sha256(patchText)

    const mitLicense =
      "MIT License\n\nCopyright (c) 2026 Shaul Lavo\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\n"
    writeFileSync(resolve(pkgDir, "LICENSE"), mitLicense)
    writeFileSync(
      resolve(pkgDir, "package.json"),
      JSON.stringify({ name: "@waffle-os/demo", version: "0.0.0", license: "MIT" }, null, 2) + "\n",
    )
    writeFileSync(
      resolve(pkgDir, "sources.lock.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          upstream: {
            name: "demo-upstream",
            version: "1.0.0",
            repository: "https://example.invalid/demo",
            revision: "1".repeat(40),
            archive: sourceUrl,
            archiveSha256: upstreamSha,
            license: "MIT",
          },
          patch: { path: "patches/wasi.patch", sha256: patchSha },
        },
        null,
        2,
      ) + "\n",
    )
    writeFileSync(
      resolve(pkgDir, "scripts/build.ts"),
      "export function transform(input: string) { return `BUILT:${input}`; }\n",
    )
    writeFileSync(resolve(pkgDir, "src/index.ts"), "export const demo = true;\n")

    git(repo, ["init", "-q"])
    git(repo, ["add", "-A"])
    git(repo, [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@invalid",
      "commit",
      "-qm",
      "fixture",
    ])
    const commit = git(repo, ["rev-parse", "HEAD"])
    const tree = git(repo, ["rev-parse", "HEAD:packages/demo"])
    const cacheDir = resolve(scratch, "demo-cache")
    const readCache = () =>
      ensurePinnedUpstreamPayloads(repo, commit, "packages/demo", [], {
        cacheDir,
        download: false,
      })
    await expect(readCache()).rejects.toThrow(/missing verified upstream payload/i)
    mkdirSync(cacheDir)
    const upstreamPath = resolve(cacheDir, upstreamSha)
    writeFileSync(upstreamPath, "corrupt payload")
    await expect(readCache()).rejects.toThrow(/missing verified upstream payload/i)
    const corruptMirror = "https://first.example.invalid/upstream-1.0.tar.gz"
    const verifiedMirror = "https://second.example.invalid/upstream-1.0.tar.gz"
    const requested: string[] = []
    await ensurePinnedUpstreamPayloads(repo, commit, "packages/demo", [], {
      cacheDir,
      mirrors: new Map([[sourceUrl, [corruptMirror, verifiedMirror]]]),
      async download(url) {
        requested.push(url)
        return new Response(
          url === verifiedMirror ? new Uint8Array(upstreamTar) : "corrupt payload",
        )
      },
    })
    expect(requested).toEqual([corruptMirror, verifiedMirror])
    expect(sha256(readFileSync(upstreamPath))).toBe(upstreamSha)

    const builtBytes = Buffer.from("BUILT:line-1\npatched-wasi-body\n", "utf8")
    const packed = resolve(scratch, "demo-packed")
    mkdirSync(resolve(packed, "dist"), { recursive: true })
    writeFileSync(resolve(packed, "LICENSE"), mitLicense)
    writeFileSync(resolve(packed, "dist/demo.out"), builtBytes)

    const artifacts = [
      { path: "dist/demo.out", bytes: builtBytes.length, sha256: sha256(builtBytes) },
    ]
    const spdx = collectPackageSpdxClosure({
      repoRoot: repo,
      packageName: "@waffle-os/demo",
      packageDirectory: "demo",
      sourceRoot: pkgDir,
      packedRoot: packed,
      manifest: JSON.parse(readFileSync(resolve(pkgDir, "package.json"), "utf8")),
      artifacts,
      inBaseClosure: false,
      allowCopyleftFamilies: new Set(),
    })

    const outA = resolve(scratch, "out-a")
    const outB = resolve(scratch, "out-b")
    const buildOpts = {
      repoRoot: repo,
      packageName: "@waffle-os/demo",
      sourceDirectory: "packages/demo",
      sourceCommit: commit,
      sourceTree: tree,
      packedRoot: packed,
      spdx,
      artifacts,
      assetBase: "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99",
      upstreamPayloads: await readCache(),
    }

    const receiptA = buildCorrespondingSourceArchive({ ...buildOpts, destinationDir: outA })
    const receiptB = buildCorrespondingSourceArchive({ ...buildOpts, destinationDir: outB })

    expect(receiptA).toEqual(receiptB)
    expect(receiptA.filename).toBe(sourceArchiveFilename("@waffle-os/demo", receiptA.sha256))
    const archivePath = resolve(outA, receiptA.filename)
    expect(readFileSync(archivePath)).toEqual(readFileSync(resolve(outB, receiptB.filename)))

    // Independent reconstruction in an isolated directory using ONLY the extracted source archive.
    reconstructFromSourceArchive(
      archivePath,
      "@waffle-os/demo",
      receiptA,
      artifacts,
      (extractedRoot) => {
        const work = resolve(extractedRoot, "reconstruct-work")
        mkdirSync(work, { recursive: true })
        execFileSync("tar", [
          "-xzf",
          resolve(extractedRoot, "upstream/upstream-1.0.tar.gz"),
          "-C",
          work,
        ])
        const upstreamDir = resolve(work, "upstream-1.0")
        execFileSync(
          "git",
          ["apply", resolve(extractedRoot, "repo/packages/demo/patches/wasi.patch")],
          { cwd: upstreamDir, env: { ...process.env, GIT_CEILING_DIRECTORIES: work } },
        )
        const patched = readFileSync(resolve(upstreamDir, "main.txt"), "utf8")
        return { "dist/demo.out": Buffer.from(`BUILT:${patched}`, "utf8") }
      },
    )

    // Negative gate: tampered artifact hash fails readback.
    expect(() =>
      verifyCorrespondingSourceArchive(archivePath, "@waffle-os/demo", receiptA, [
        { path: "dist/demo.out", bytes: builtBytes.length, sha256: "0".repeat(64) },
      ]),
    ).toThrow(/artifact bindings differ/)

    // Negative gate: tampered archive bytes fail readback.
    const tampered = resolve(scratch, receiptA.filename)
    const badBytes = Buffer.from(readFileSync(archivePath))
    badBytes[badBytes.length - 1] = (badBytes[badBytes.length - 1] ?? 0) ^ 0xff
    writeFileSync(tampered, badBytes)
    expect(() =>
      verifyCorrespondingSourceArchive(tampered, "@waffle-os/demo", receiptA, artifacts),
    ).toThrow(/corresponding source SHA-256 differs/)

    // Negative gate: manifest-only archive with recomputed manifestSha256 and archiveSha256 is rejected.
    const realManifest = verifyCorrespondingSourceArchive(
      archivePath,
      "@waffle-os/demo",
      receiptA,
      artifacts,
      spdx,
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
    const manifestOnlyTar = createDeterministicTarGz([
      { path: "source-manifest.json", bytes: strippedManifestBytes, mode: 0o644 },
    ])
    const manifestOnlySha = sha256(manifestOnlyTar)
    const manifestOnlyReceipt: CorrespondingSourceReceipt = {
      ...receiptA,
      filename: sourceArchiveFilename("@waffle-os/demo", manifestOnlySha),
      url: `https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/demo", manifestOnlySha)}`,
      bytes: manifestOnlyTar.length,
      sha256: manifestOnlySha,
      manifestSha256: sha256(strippedManifestBytes),
    }
    expect(() =>
      verifyCorrespondingSourceBytes(
        manifestOnlyTar,
        "@waffle-os/demo",
        manifestOnlyReceipt,
        artifacts,
        spdx,
      ),
    ).toThrow(/corresponding source has no build inputs/)
    expect(() =>
      verifyCorrespondingSourceBytes(
        manifestOnlyTar,
        "@waffle-os/demo",
        manifestOnlyReceipt,
        artifacts,
        spdx,
        { repoRoot: repo, sourceDirectory: "packages/demo" },
      ),
    ).toThrow(/corresponding source has no build inputs/)
  })

  test("real git corresponding-source archive packs the 40 bundled npm packages, rebuilds the shipped bundles from them and rejects spoofed nested tarballs", () => {
    const gitDir = resolve(repository, "packages/git")
    const packed = resolve(scratch, "git-source-packed")
    mkdirSync(packed, { recursive: true })
    cpSync(resolve(gitDir, "LICENSE"), resolve(packed, "LICENSE"))
    const commit = git(repository, ["rev-parse", "HEAD"])
    const tree = git(repository, ["rev-parse", "HEAD:packages/git"])
    const manifest = JSON.parse(readFileSync(resolve(gitDir, "package.json"), "utf8"))
    const spdx = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/git",
      packageDirectory: "git",
      sourceRoot: gitDir,
      packedRoot: packed,
      manifest,
      artifacts: [],
      inBaseClosure: false,
      allowCopyleftFamilies: new Set(["git"]),
    })
    const declared: string[] = JSON.parse(
      readFileSync(resolve(gitDir, "package-artifacts.json"), "utf8"),
    ).files
    const artifacts = declared.toSorted().map((path) => {
      const bytes = readFileSync(resolve(gitDir, path))
      return { path, bytes: bytes.length, sha256: sha256(bytes) }
    })
    expect(artifacts.length).toBe(4)
    const outDir = resolve(scratch, "git-source-out")
    const receipt = buildCorrespondingSourceArchive({
      repoRoot: repository,
      packageName: "@waffle-os/git",
      sourceDirectory: "packages/git",
      sourceCommit: commit,
      sourceTree: tree,
      packedRoot: packed,
      manifest,
      spdx,
      artifacts,
      destinationDir: outDir,
      assetBase: "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99",
    })
    const archivePath = resolve(outDir, receipt.filename)
    const verified = verifyCorrespondingSourceArchive(
      archivePath,
      "@waffle-os/git",
      receipt,
      artifacts,
      spdx,
      {
        repoRoot: repository,
        sourceDirectory: "packages/git",
      },
    )
    const npmArchives = verified.dependencyArchives.filter((item) => item.ecosystem === "npm")
    expect(npmArchives.length).toBe(40)

    // Of a bundled package, the archive holds only what the build reads, its manifests among
    // them: not isomorphic-git's UMD bundle or source maps, whose code includes clean-git-ref
    // and crc-32.
    const outer = readDeterministicTarGz(readFileSync(archivePath))
    const isomorphicGit = npmArchives.find((item) => item.name === "isomorphic-git")!
    expect(
      Array.from(readDeterministicTarGz(outer.get(isomorphicGit.path)!).keys()).sort(),
    ).toEqual(
      [
        "LICENSE.md",
        "http/node/package.json",
        "http/web/package.json",
        "index.cjs",
        "index.js",
        "managers/index.cjs",
        "managers/index.js",
        "models/index.cjs",
        "models/index.js",
        "package.json",
      ].map((file) => `isomorphic-git-1.44.5/${file}`),
    )

    // The archive holds upstream isomorphic-git, not the patched copy the bundles were built
    // from, and its build scripts rebuild all four shipped files from it, outside this checkout.
    reconstructFromSourceArchive(archivePath, "@waffle-os/git", receipt, artifacts, (root) =>
      rebuildGitFromArchive(gitDir, root, artifacts),
    )

    // Negative gate: replacing a nested npm .tar.gz with spoofed package.json and recomputing all outer hashes fails closed.
    const entries = readDeterministicTarGz(readFileSync(archivePath))
    const targetDep = npmArchives[0]!
    const slug = targetDep.path.slice("deps/npm/".length, -".tar.gz".length)
    const spoofedNested = createDeterministicTarGz([
      {
        path: `${slug}/package.json`,
        bytes: Buffer.from(
          JSON.stringify({ name: "spoofed-pkg", version: "9.9.9", license: "MIT" }),
        ),
        mode: 0o644,
      },
    ])
    entries.set(targetDep.path, spoofedNested)
    const forgedManifest: CorrespondingSourceManifest = {
      ...verified,
      dependencyArchives: verified.dependencyArchives.map((item) =>
        item.path === targetDep.path
          ? { ...item, bytes: spoofedNested.length, sha256: sha256(spoofedNested) }
          : item,
      ),
    }
    const forgedManifestBytes = Buffer.from(`${JSON.stringify(forgedManifest, null, 2)}\n`)
    entries.set("source-manifest.json", forgedManifestBytes)
    const forgedOuter = createDeterministicTarGz(
      Array.from(entries, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
    )
    const forgedSha = sha256(forgedOuter)
    const forgedReceipt: CorrespondingSourceReceipt = {
      ...receipt,
      filename: sourceArchiveFilename("@waffle-os/git", forgedSha),
      url: `https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/git", forgedSha)}`,
      bytes: forgedOuter.length,
      sha256: forgedSha,
      manifestSha256: sha256(forgedManifestBytes),
    }
    expect(() =>
      verifyCorrespondingSourceBytes(forgedOuter, "@waffle-os/git", forgedReceipt, artifacts, spdx),
    ).toThrow(/nested npm name mismatch/)

    // The archived isomorphic-git entry files still carry ZenFS's LGPL-3.0-or-later path.join,
    // so the archive carries LGPL-3.0's and GPL-3.0's texts, and refuses to verify without them.
    expect(
      (verified.sourceLicenseTexts ?? []).map(({ path, sha256, spdx: ids }) => [path, sha256, ids]),
    ).toEqual([
      [
        "licenses/source/LGPL-3.0.txt",
        "e3a994d82e644b03a792a930f574002658412f62407f5fee083f2555c5f23118",
        ["LGPL-3.0-only", "LGPL-3.0-or-later"],
      ],
      [
        "licenses/source/GPL-3.0.txt",
        "3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986",
        ["GPL-3.0-only", "GPL-3.0-or-later"],
      ],
    ])
    // Readback binds the texts to the pins in the archived source-licenses.json, with or without
    // a checkout: dropping GPL-3.0 alone, or replacing it with other bytes, fails even when the
    // manifest and every outer hash are rewritten to match.
    const checkout = { repoRoot: repository, sourceDirectory: "packages/git" }
    const gplPath = "licenses/source/GPL-3.0.txt"
    const withoutGpl = readDeterministicTarGz(readFileSync(archivePath))
    withoutGpl.delete(gplPath)
    const dropped = resealSourceArchive(
      withoutGpl,
      {
        ...verified,
        sourceLicenseTexts: verified.sourceLicenseTexts!.filter((text) => text.path !== gplPath),
      },
      receipt,
    )
    const alteredGpl = Buffer.concat([outer.get(gplPath)!, Buffer.from("\n")])
    const altered = resealSourceArchive(
      readDeterministicTarGz(readFileSync(archivePath)).set(gplPath, alteredGpl),
      {
        ...verified,
        sourceLicenseTexts: verified.sourceLicenseTexts!.map((text) =>
          text.path === gplPath
            ? { ...text, bytes: alteredGpl.length, sha256: sha256(alteredGpl) }
            : text,
        ),
      },
      receipt,
    )
    for (const forged of [dropped, altered]) {
      for (const context of [undefined, checkout]) {
        expect(() =>
          verifyCorrespondingSourceBytes(
            forged.outer,
            "@waffle-os/git",
            forged.receipt,
            artifacts,
            spdx,
            context,
          ),
        ).toThrow(/manifest\.sourceLicenseTexts differs from source-licenses\.json/)
      }
    }

    // Every licence marker in a comment of an archived npm script needs a licence the closure or
    // a source licence text covers; a marker in a string, or a free-form @license notice, is not
    // one. Each case adds one file to the archived isomorphic-git.
    const withScripts = (files: Record<string, string>) => {
      const nested = readDeterministicTarGz(outer.get(isomorphicGit.path)!)
      for (const [file, text] of Object.entries(files))
        nested.set(`isomorphic-git-1.44.5/${file}`, Buffer.from(text))
      const repacked = createDeterministicTarGz(
        Array.from(nested, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
      )
      const forged = resealSourceArchive(
        readDeterministicTarGz(readFileSync(archivePath)).set(isomorphicGit.path, repacked),
        {
          ...verified,
          dependencyArchives: verified.dependencyArchives.map((item) =>
            item.path === isomorphicGit.path
              ? { ...item, bytes: repacked.length, sha256: sha256(repacked) }
              : item,
          ),
        },
        receipt,
      )
      return () =>
        verifyCorrespondingSourceBytes(
          forged.outer,
          "@waffle-os/git",
          forged.receipt,
          artifacts,
          spdx,
        )
    }
    const apache = "SPDX-License-Identifier: Apache-2.0"
    const marked = {
      "extra/spaced.cjs": `/* ${apache} */\nmodule.exports = 1;\n`,
      "extra/spaced.mjs": `// ${apache}\nexport default 1;\n`,
      "extra/typed.ts": `// ${apache}\nexport const one: number = 1;\n`,
      "extra/compact.min.js": "/*!SPDX-License-Identifier:Apache-2.0*/var a=1;",
      "extra/tagged.js": "/** @license Apache-2.0 */\nexport default 1;\n",
      "extra/division.js": "obj.while()/2/*!SPDX-License-Identifier:Apache-2.0*/;\n",
    }
    for (const [file, text] of Object.entries(marked)) {
      expect(withScripts({ [file]: text })).toThrow(
        new RegExp(
          `${file.replaceAll(".", "\\.")} carries code marked Apache-2\\.0, and the archive has no licence text for it`,
        ),
      )
    }
    expect(
      withScripts({ "extra/beerware.js": "/*! @license Beerware */\nexport default 1;\n" }),
    ).toThrow(/extra\/beerware\.js carries code marked Beerware: no permitted SPDX branch/)
    expect(withScripts({ "extra/broken.js": "export const = ;\n" })).toThrow(
      /extra\/broken\.js does not parse, so its licence comments cannot be read/,
    )
    expect(
      withScripts({
        "extra/string.js": `export const marker = "${apache}";\n`,
        "extra/notice.js": "/*! @license React v17.0.2 */\nexport default 1;\n",
        "extra/versioned-notice.js": "/*! @license React-17.0.2 */\nexport default 1;\n",
        "extra/regex.js": `if(x){}/[/*] ${apache}*/.test(x);\n`,
        "extra/text.jsx": `export const p = <p>// ${apache}</p>;\n`,
      })(),
    ).toMatchObject({ packageName: "@waffle-os/git" })
  }, 60_000)

  test("real sed corresponding-source archive retains locales and vendored Cargo crates and rejects spoofed nested crates", async () => {
    const sedDir = resolve(repository, "packages/sed")
    const packed = resolve(scratch, "sed-source-packed")
    mkdirSync(resolve(packed, "dist"), { recursive: true })
    cpSync(resolve(sedDir, "LICENSE"), resolve(packed, "LICENSE"))

    const fullRebuild =
      process.env.WAFFLE_VERIFY_OFFLINE_REBUILDS === "1" ||
      process.env.WAFFLE_VERIFY_OFFLINE_SED_REBUILD === "1"
    const sedWasmPath = resolve(sedDir, "dist/sed.wasm")
    const wasmBytes =
      fullRebuild && existsSync(sedWasmPath)
        ? readFileSync(sedWasmPath)
        : Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)
    writeFileSync(resolve(packed, "dist/sed.wasm"), wasmBytes)
    writeFileSync(
      resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"),
      `# sed notices\nMIT\n${wasiLibcNotices()}`,
    )
    const noticeBytes = readFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"))
    const artifacts = [
      { path: "dist/sed.wasm", bytes: wasmBytes.length, sha256: sha256(wasmBytes) },
      {
        path: "dist/THIRD_PARTY_NOTICES.txt",
        bytes: noticeBytes.length,
        sha256: sha256(noticeBytes),
      },
    ]
    const commit = git(repository, ["rev-parse", "HEAD"])
    const tree = git(repository, ["rev-parse", "HEAD:packages/sed"])
    const pkgManifest = JSON.parse(readFileSync(resolve(sedDir, "package.json"), "utf8"))
    const spdx = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/sed",
      packageDirectory: "sed",
      sourceRoot: sedDir,
      packedRoot: packed,
      manifest: pkgManifest,
      artifacts,
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    })
    const sedUpstreamPayloads = await ensurePinnedUpstreamPayloads(
      repository,
      commit,
      "packages/sed",
      [],
      { download: false },
    )
    const outDir = resolve(scratch, "sed-source-out")
    const receipt = buildCorrespondingSourceArchive({
      repoRoot: repository,
      packageName: "@waffle-os/sed",
      sourceDirectory: "packages/sed",
      sourceCommit: commit,
      sourceTree: tree,
      packedRoot: packed,
      manifest: pkgManifest,
      spdx,
      artifacts,
      destinationDir: outDir,
      assetBase: "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99",
      upstreamPayloads: sedUpstreamPayloads,
    })

    const archivePath = resolve(outDir, receipt.filename)
    const extracted = resolve(scratch, "sed-offline-extracted")
    const { repoRoot, wasiLibcArchive, manifest } = prepareExtractedOfflineBuild(
      archivePath,
      "@waffle-os/sed",
      receipt,
      artifacts,
      extracted,
      { repoRoot: repository, sourceDirectory: "packages/sed" },
    )
    expect(wasiLibcArchive).toBeDefined()
    const inputPaths = new Set(manifest.buildInputs.map((item) => item.path))
    expect(inputPaths.has("tools/program-locales/prepare.ts")).toBe(true)
    expect(inputPaths.has("tools/program-locales/rustc-wrapper.ts")).toBe(true)
    expect(inputPaths.has("packages/sed/Cargo.lock")).toBe(true)
    expect(manifest.cargoVendorConfig?.path).toBe("deps/cargo/config.toml")
    expect(
      manifest.dependencyArchives.filter((d) => d.ecosystem === "cargo").length,
    ).toBeGreaterThanOrEqual(60)

    // Negative gate: replacing a nested Cargo crate .tar.gz with bogus content and recomputing outer hashes fails closed.
    const outerEntries = readDeterministicTarGz(readFileSync(archivePath))
    const cargoDep = manifest.dependencyArchives.find((d) => d.ecosystem === "cargo")!
    const cratePrefix = `${cargoDep.name}-${cargoDep.version}`
    const bogusCrate = createDeterministicTarGz([
      {
        path: `${cratePrefix}/Cargo.toml`,
        bytes: Buffer.from('[package]\nname = "bogus"\nversion = "0.0.1"\n'),
        mode: 0o644,
      },
    ])
    outerEntries.set(cargoDep.path, bogusCrate)
    const forgedManifest: CorrespondingSourceManifest = {
      ...manifest,
      dependencyArchives: manifest.dependencyArchives.map((item) =>
        item.path === cargoDep.path
          ? { ...item, bytes: bogusCrate.length, sha256: sha256(bogusCrate) }
          : item,
      ),
    }
    const forgedManifestBytes = Buffer.from(`${JSON.stringify(forgedManifest, null, 2)}\n`)
    outerEntries.set("source-manifest.json", forgedManifestBytes)
    const forgedOuter = createDeterministicTarGz(
      Array.from(outerEntries, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
    )
    const forgedSha = sha256(forgedOuter)
    const forgedReceipt: CorrespondingSourceReceipt = {
      ...receipt,
      filename: sourceArchiveFilename("@waffle-os/sed", forgedSha),
      url: `https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/sed", forgedSha)}`,
      bytes: forgedOuter.length,
      sha256: forgedSha,
      manifestSha256: sha256(forgedManifestBytes),
    }
    expect(() =>
      verifyCorrespondingSourceBytes(forgedOuter, "@waffle-os/sed", forgedReceipt, artifacts, spdx),
    ).toThrow(/nested Cargo\.toml name mismatch/)

    // Prove offline Cargo graph + locale preparation succeed from extracted inputs with an empty CARGO_HOME.
    const emptyCargoHome = resolve(scratch, "empty-cargo-home")
    mkdirSync(emptyCargoHome, { recursive: true })
    const offlineEnv = {
      ...process.env,
      CARGO_HOME: emptyCargoHome,
      WAFFLE_WASI_LIBC_ARCHIVE: wasiLibcArchive!,
      CI_RELEASE_CACHE: "",
      GITHUB_ACTIONS: "true",
      GITHUB_TOKEN: "",
    }
    const metadataRaw = execFileSync(
      "cargo",
      [
        "metadata",
        "--offline",
        "--locked",
        "--format-version",
        "1",
        "--filter-platform",
        "wasm32-wasip1",
        "--manifest-path",
        resolve(repoRoot, "packages/sed/Cargo.toml"),
      ],
      { cwd: repoRoot, env: offlineEnv, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
    )
    const metadata = JSON.parse(metadataRaw) as { packages: unknown[] }
    expect(metadata.packages.length).toBeGreaterThanOrEqual(60)

    execFileSync(
      "node",
      [
        "-e",
        `
          import { verifySedSource } from "./packages/sed/scripts/sed-source.ts";
          import { prepareProgramLocales } from "./tools/program-locales/prepare.ts";
          import { resolve } from "node:path";
          verifySedSource(resolve("packages/sed"));
          prepareProgramLocales({
            root: process.cwd(),
            program: "sed",
            manifest: resolve("packages/sed/Cargo.toml"),
            env: { ...process.env, CARGO_TARGET_DIR: resolve(".build/sed") },
          });
        `,
      ],
      { cwd: repoRoot, env: offlineEnv, stdio: "pipe" },
    )

    if (fullRebuild) {
      execFileSync("node", [resolve(repoRoot, "packages/sed/scripts/build-sed.ts")], {
        cwd: repoRoot,
        env: offlineEnv,
        stdio: "inherit",
        timeout: 300_000,
      })
      const rebuilt = readFileSync(resolve(repoRoot, "packages/sed/dist/sed.wasm"))
      expect(rebuilt.length).toBeGreaterThan(10_000)
      expect(existsSync(resolve(repoRoot, "packages/sed/dist/sed-program.json"))).toBe(true)
    }
  }, 300_000)

  test("real coreutils archive retains root Cargo workspace members, ncurses clear inputs, and rebuilds offline with empty CARGO_HOME", async () => {
    const coreutilsDir = resolve(repository, "packages/coreutils")
    const packed = resolve(scratch, "coreutils-source-packed")
    mkdirSync(resolve(packed, "dist"), { recursive: true })
    for (const rel of [
      "LICENSE",
      "clear/LICENSE.ncurses",
      "crates/du/LICENSE",
      "crates/echo/LICENSE",
      "provenance/LICENSE.uutils",
    ]) {
      mkdirSync(resolve(packed, rel, ".."), { recursive: true })
      cpSync(resolve(coreutilsDir, rel), resolve(packed, rel))
    }
    const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)
    writeFileSync(resolve(packed, "dist/echo.wasm"), wasmBytes)
    writeFileSync(
      resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"),
      `# coreutils notices\nMIT\n${wasiLibcNotices()}`,
    )
    const noticeBytes = readFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"))
    const artifacts = [
      { path: "dist/echo.wasm", bytes: wasmBytes.length, sha256: sha256(wasmBytes) },
      {
        path: "dist/THIRD_PARTY_NOTICES.txt",
        bytes: noticeBytes.length,
        sha256: sha256(noticeBytes),
      },
    ]
    const commit = git(repository, ["rev-parse", "HEAD"])
    const tree = git(repository, ["rev-parse", "HEAD:packages/coreutils"])
    const pkgManifest = JSON.parse(readFileSync(resolve(coreutilsDir, "package.json"), "utf8"))
    const spdx = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/coreutils",
      packageDirectory: "coreutils",
      sourceRoot: coreutilsDir,
      packedRoot: packed,
      manifest: pkgManifest,
      artifacts,
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    })
    const upstreamPayloads = await ensurePinnedUpstreamPayloads(
      repository,
      commit,
      "packages/coreutils",
      [],
      { download: false },
    )
    expect(upstreamPayloads.some((item) => item.name === "ncurses-6.6.tar.gz")).toBe(true)
    const outDir = resolve(scratch, "coreutils-source-out")
    const receipt = buildCorrespondingSourceArchive({
      repoRoot: repository,
      packageName: "@waffle-os/coreutils",
      sourceDirectory: "packages/coreutils",
      sourceCommit: commit,
      sourceTree: tree,
      packedRoot: packed,
      manifest: pkgManifest,
      spdx,
      artifacts,
      destinationDir: outDir,
      assetBase: "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99",
      upstreamPayloads,
    })

    const archivePath = resolve(outDir, receipt.filename)
    const extracted = resolve(scratch, "coreutils-offline-extracted")
    const { repoRoot, wasiLibcArchive, manifest } = prepareExtractedOfflineBuild(
      archivePath,
      "@waffle-os/coreutils",
      receipt,
      artifacts,
      extracted,
      { repoRoot: repository, sourceDirectory: "packages/coreutils" },
    )
    expect(wasiLibcArchive).toBeDefined()
    const inputPaths = new Set(manifest.buildInputs.map((item) => item.path))
    expect(inputPaths.has("Cargo.toml")).toBe(true)
    expect(inputPaths.has("packages/findutils/Cargo.toml")).toBe(true)
    expect(inputPaths.has("packages/program-support/Cargo.toml")).toBe(true)
    expect(inputPaths.has("packages/process-consumer/Cargo.toml")).toBe(true)
    expect(inputPaths.has("packages/coreutils/crates/echo/Cargo.toml")).toBe(true)
    expect(inputPaths.has("packages/coreutils/clear/LICENSE.ncurses")).toBe(true)
    expect(inputPaths.has("packages/coreutils/clear/compat/termios.h")).toBe(false)
    expect(inputPaths.has("packages/coreutils/clear/patches/clear-wasi.patch")).toBe(true)
    const pin = readWasiLibcPin(resolve(repository, "packages/waffle"))
    expect(inputPaths.has("packages/waffle/package.json")).toBe(true)
    expect(inputPaths.has("packages/waffle/scripts/build-wasi-libc.sh")).toBe(true)
    expect(inputPaths.has("packages/waffle/scripts/wasi-libc.json")).toBe(true)
    expect(inputPaths.has("tools/tar-gz.ts")).toBe(true)
    expect(inputPaths.has("tools/ci-release-download.ts")).toBe(true)
    expect(inputPaths.has("tools/wasi-libc-install.ts")).toBe(true)
    expect(manifest.toolchain.wasiSdk?.pinSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(manifest.toolchain.wasiSdk?.fork).toEqual({
      repository: pin.repository,
      tag: pin.tag,
      commit: pin.commit,
      sysrootAsset: pin.sysroots["wasm32-wasip1"].asset,
      sysrootSha256: pin.sysroots["wasm32-wasip1"].sha256,
      sourceAsset: pin.sourceAsset,
      sourceSha256: pin.sourceSha256,
    })
    expect(
      manifest.licenseFiles.some((item) => item.path === "licenses/clear/LICENSE.ncurses"),
    ).toBe(true)
    expect(
      manifest.upstreamPayloads.some((item) => item.path === "upstream/ncurses-6.6.tar.gz"),
    ).toBe(true)
    expect(
      manifest.upstreamPayloads.some((item) => item.path === `upstream/${pin.sourceAsset}`),
    ).toBe(true)
    expect(
      manifest.upstreamPayloads.some(
        (item) => item.path === `upstream/${pin.sysroots["wasm32-wasip1"].asset}`,
      ),
    ).toBe(true)

    // Negative gate: omitting a root Cargo workspace member fails closed even with recomputed hashes.
    const entries = readDeterministicTarGz(readFileSync(archivePath))
    entries.delete("repo/packages/findutils/Cargo.toml")
    const strippedManifest: CorrespondingSourceManifest = {
      ...manifest,
      buildInputs: manifest.buildInputs.filter(
        (item) => item.path !== "packages/findutils/Cargo.toml",
      ),
    }
    const strippedBytes = Buffer.from(`${JSON.stringify(strippedManifest, null, 2)}\n`)
    entries.set("source-manifest.json", strippedBytes)
    const forgedOuter = createDeterministicTarGz(
      Array.from(entries, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
    )
    const forgedSha = sha256(forgedOuter)
    const forgedReceipt: CorrespondingSourceReceipt = {
      ...receipt,
      filename: sourceArchiveFilename("@waffle-os/coreutils", forgedSha),
      url: `https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/coreutils", forgedSha)}`,
      bytes: forgedOuter.length,
      sha256: forgedSha,
      manifestSha256: sha256(strippedBytes),
    }
    expect(() =>
      verifyCorrespondingSourceBytes(
        forgedOuter,
        "@waffle-os/coreutils",
        forgedReceipt,
        artifacts,
        spdx,
      ),
    ).toThrow(/missing Cargo workspace member packages\/findutils\/Cargo\.toml/)

    // Negative gate: tampering manifest.toolchain.wasiSdk.pinSha256 fails closed even with recomputed hashes.
    const tamperedSdkEntries = readDeterministicTarGz(readFileSync(archivePath))
    const tamperedSdkManifest: CorrespondingSourceManifest = {
      ...manifest,
      toolchain: {
        ...manifest.toolchain,
        wasiSdk: {
          ...manifest.toolchain.wasiSdk!,
          pinSha256: "0".repeat(64),
        },
      },
    }
    const tamperedSdkBytes = Buffer.from(`${JSON.stringify(tamperedSdkManifest, null, 2)}\n`)
    tamperedSdkEntries.set("source-manifest.json", tamperedSdkBytes)
    const tamperedSdkOuter = createDeterministicTarGz(
      Array.from(tamperedSdkEntries, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
    )
    const tamperedSdkSha = sha256(tamperedSdkOuter)
    const tamperedSdkReceipt: CorrespondingSourceReceipt = {
      ...receipt,
      filename: sourceArchiveFilename("@waffle-os/coreutils", tamperedSdkSha),
      url: `https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/coreutils", tamperedSdkSha)}`,
      bytes: tamperedSdkOuter.length,
      sha256: tamperedSdkSha,
      manifestSha256: sha256(tamperedSdkBytes),
    }
    expect(() =>
      verifyCorrespondingSourceBytes(
        tamperedSdkOuter,
        "@waffle-os/coreutils",
        tamperedSdkReceipt,
        artifacts,
        spdx,
      ),
    ).toThrow(/wasiSdk\.pinSha256 differs from archived packages\/waffle\/scripts\/wasi-libc\.json/)

    // Prove offline root-workspace Cargo metadata succeeds with an empty CARGO_HOME.
    const emptyCargoHome = resolve(scratch, "coreutils-empty-cargo")
    mkdirSync(emptyCargoHome, { recursive: true })
    const offlineEnv = {
      ...process.env,
      CARGO_HOME: emptyCargoHome,
      WAFFLE_WASI_LIBC_ARCHIVE: wasiLibcArchive!,
      CI_RELEASE_CACHE: "",
      GITHUB_ACTIONS: "true",
      GITHUB_TOKEN: "",
    }
    const metadataRaw = execFileSync(
      "cargo",
      [
        "metadata",
        "--offline",
        "--locked",
        "--format-version",
        "1",
        "--filter-platform",
        "wasm32-wasip1",
        "--manifest-path",
        resolve(repoRoot, "packages/coreutils/Cargo.toml"),
      ],
      { cwd: repoRoot, env: offlineEnv, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    )
    const metadata = JSON.parse(metadataRaw) as { packages: unknown[] }
    expect(metadata.packages.length).toBeGreaterThanOrEqual(80)

    if (process.env.WAFFLE_VERIFY_OFFLINE_REBUILDS === "1") {
      execFileSync("node", [resolve(repoRoot, "packages/coreutils/scripts/build-echo.ts")], {
        cwd: repoRoot,
        env: offlineEnv,
        stdio: "inherit",
        timeout: 300_000,
      })
      const rebuiltEcho = readFileSync(resolve(repoRoot, "packages/coreutils/dist/echo.wasm"))
      expect(rebuiltEcho.length).toBeGreaterThan(10_000)
      expect(existsSync(resolve(repoRoot, "packages/coreutils/dist/echo-program.json"))).toBe(true)
      expect(existsSync(resolve(repoRoot, "packages/coreutils/dist/echo-symbols.json"))).toBe(true)
    }
  }, 300_000)

  test("real opt-in C producer diffutils retains its pinned upstream tarball and rebuilds from extracted inputs", async () => {
    const diffDir = resolve(repository, "packages/diffutils")
    const packed = resolve(scratch, "diffutils-source-packed")
    mkdirSync(resolve(packed, "dist"), { recursive: true })
    cpSync(resolve(diffDir, "LICENSE"), resolve(packed, "LICENSE"))
    cpSync(resolve(diffDir, "LICENSE.gnu"), resolve(packed, "LICENSE.gnu"))
    const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)
    writeFileSync(resolve(packed, "dist/diff.wasm"), wasmBytes)
    writeFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"), wasiLibcNotices())
    const artifacts = [
      { path: "dist/diff.wasm", bytes: wasmBytes.length, sha256: sha256(wasmBytes) },
    ]
    const commit = git(repository, ["rev-parse", "HEAD"])
    const tree = git(repository, ["rev-parse", "HEAD:packages/diffutils"])
    const pkgManifest = JSON.parse(readFileSync(resolve(diffDir, "package.json"), "utf8"))
    const spdx = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/diffutils",
      packageDirectory: "diffutils",
      sourceRoot: diffDir,
      packedRoot: packed,
      manifest: pkgManifest,
      artifacts,
      inBaseClosure: false,
      allowCopyleftFamilies: new Set(["diffutils"]),
    })

    const upstreamPayloads = await ensurePinnedUpstreamPayloads(
      repository,
      commit,
      "packages/diffutils",
      [],
      { download: false },
    )
    expect(upstreamPayloads).toHaveLength(3)
    expect(upstreamPayloads.some((item) => item.name === "diffutils-3.12.tar.xz")).toBe(true)
    const outDir = resolve(scratch, "diffutils-source-out")
    const receipt = buildCorrespondingSourceArchive({
      repoRoot: repository,
      packageName: "@waffle-os/diffutils",
      sourceDirectory: "packages/diffutils",
      sourceCommit: commit,
      sourceTree: tree,
      packedRoot: packed,
      manifest: pkgManifest,
      spdx,
      artifacts,
      destinationDir: outDir,
      assetBase: "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99",
      upstreamPayloads,
    })

    const archivePath = resolve(outDir, receipt.filename)
    const extracted = resolve(scratch, "diffutils-offline-extracted")
    const { repoRoot, upstreamRoot, wasiLibcArchive, manifest } = prepareExtractedOfflineBuild(
      archivePath,
      "@waffle-os/diffutils",
      receipt,
      artifacts,
      extracted,
      { repoRoot: repository, sourceDirectory: "packages/diffutils" },
    )
    expect(wasiLibcArchive).toBeDefined()
    const publishedSysroot = readDeterministicTarGzEntries(
      readFileSync(wasiLibcArchive!),
      "published-wasi-libc-sysroot",
    )
    expect(publishedSysroot.files.size).toBeGreaterThan(100)
    expect(publishedSysroot.directories.size).toBeGreaterThan(0)
    for (const dirPath of publishedSysroot.directories) {
      expect(dirPath === "sysroot" || dirPath.startsWith("sysroot/")).toBe(true)
    }
    expect(manifest.upstreamPayloads.some((p) => p.path === "upstream/diffutils-3.12.tar.xz")).toBe(
      true,
    )

    // Negative gate: forging a diffutils archive without its pinned upstream tarball fails closed even with recomputed hashes.
    const entries = readDeterministicTarGz(readFileSync(archivePath))
    entries.delete("upstream/diffutils-3.12.tar.xz")
    const strippedManifest: CorrespondingSourceManifest = {
      ...manifest,
      upstreamPayloads: manifest.upstreamPayloads.filter(
        (item) => item.path !== "upstream/diffutils-3.12.tar.xz",
      ),
    }
    const strippedBytes = Buffer.from(`${JSON.stringify(strippedManifest, null, 2)}\n`)
    entries.set("source-manifest.json", strippedBytes)
    const forgedOuter = createDeterministicTarGz(
      Array.from(entries, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
    )
    const forgedSha = sha256(forgedOuter)
    const forgedReceipt: CorrespondingSourceReceipt = {
      ...receipt,
      filename: sourceArchiveFilename("@waffle-os/diffutils", forgedSha),
      url: `https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/diffutils", forgedSha)}`,
      bytes: forgedOuter.length,
      sha256: forgedSha,
      manifestSha256: sha256(strippedBytes),
    }
    expect(() =>
      verifyCorrespondingSourceBytes(
        forgedOuter,
        "@waffle-os/diffutils",
        forgedReceipt,
        artifacts,
        spdx,
      ),
    ).toThrow(/missing pinned upstream payload diffutils-3\.12\.tar\.xz/)

    // Verify extracted upstream tarball unpacks and patches cleanly offline.
    const patchCheck = resolve(scratch, "diffutils-patch-check")
    mkdirSync(patchCheck, { recursive: true })
    execFileSync("tar", [
      "-xJf",
      resolve(upstreamRoot, "diffutils-3.12.tar.xz"),
      "--strip-components=1",
      "-C",
      patchCheck,
    ])
    execFileSync("patch", ["--batch", "--forward", "-p1", "-d", patchCheck], {
      input: readFileSync(resolve(repoRoot, "packages/diffutils/patches/gnu-wasi.patch")),
    })

    if (process.env.WAFFLE_VERIFY_OFFLINE_REBUILDS === "1") {
      execFileSync("node", [resolve(repoRoot, "packages/diffutils/scripts/build-diffutils.ts")], {
        cwd: repoRoot,
        env: {
          ...process.env,
          WAFFLE_UPSTREAM_ARCHIVE: resolve(upstreamRoot, "diffutils-3.12.tar.xz"),
          WAFFLE_WASI_LIBC_ARCHIVE: wasiLibcArchive!,
          CI_RELEASE_CACHE: "",
          GITHUB_ACTIONS: "true",
          GITHUB_TOKEN: "",
        },
        stdio: "inherit",
        timeout: 300_000,
      })
      expect(
        readFileSync(resolve(repoRoot, "packages/diffutils/dist/diff.wasm")).length,
      ).toBeGreaterThan(10_000)
      expect(
        readFileSync(resolve(repoRoot, "packages/diffutils/dist/cmp.wasm")).length,
      ).toBeGreaterThan(10_000)
    }
  }, 300_000)

  test("real prepared coreutils checksums pack sealed .sources/checksums, fail closed when absent or tampered, and rebuild offline", async () => {
    const cloneRoot = resolve(scratch, "coreutils-checksums-repo")
    execFileSync("git", ["clone", "--shared", "--quiet", repository, cloneRoot])
    const coreutilsDir = resolve(cloneRoot, "packages/coreutils")
    const packed = resolve(scratch, "coreutils-checksums-packed")
    mkdirSync(resolve(packed, "dist"), { recursive: true })
    for (const rel of [
      "LICENSE",
      "clear/LICENSE.ncurses",
      "crates/du/LICENSE",
      "crates/echo/LICENSE",
      "provenance/LICENSE.uutils",
    ]) {
      mkdirSync(resolve(packed, rel, ".."), { recursive: true })
      cpSync(resolve(coreutilsDir, rel), resolve(packed, rel))
    }
    const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)
    writeFileSync(resolve(packed, "dist/sha256sum.wasm"), wasmBytes)
    writeFileSync(resolve(packed, "dist/sum.wasm"), wasmBytes)
    writeFileSync(
      resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"),
      `# coreutils notices\nMIT\n${wasiLibcNotices()}`,
    )
    const noticeBytes = readFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"))
    const artifacts = [
      { path: "dist/sha256sum.wasm", bytes: wasmBytes.length, sha256: sha256(wasmBytes) },
      { path: "dist/sum.wasm", bytes: wasmBytes.length, sha256: sha256(wasmBytes) },
      {
        path: "dist/THIRD_PARTY_NOTICES.txt",
        bytes: noticeBytes.length,
        sha256: sha256(noticeBytes),
      },
    ]
    const pkgManifest = JSON.parse(readFileSync(resolve(coreutilsDir, "package.json"), "utf8"))

    // Fail closed when checksum artifacts are built without preparing .sources/checksums.
    expect(() =>
      collectPackageSpdxClosure({
        repoRoot: cloneRoot,
        packageName: "@waffle-os/coreutils",
        packageDirectory: "coreutils",
        sourceRoot: coreutilsDir,
        packedRoot: packed,
        manifest: pkgManifest,
        artifacts,
        inBaseClosure: true,
        allowCopyleftFamilies: new Set(),
      }),
    ).toThrow(/missing prepared local target/)

    execFileSync("node", [resolve(coreutilsDir, "scripts/prepare-checksum-source.ts")], {
      cwd: cloneRoot,
      stdio: "pipe",
    })
    const commit = git(cloneRoot, ["rev-parse", "HEAD"])
    const tree = git(cloneRoot, ["rev-parse", "HEAD:packages/coreutils"])
    const spdx = collectPackageSpdxClosure({
      repoRoot: cloneRoot,
      packageName: "@waffle-os/coreutils",
      packageDirectory: "coreutils",
      sourceRoot: coreutilsDir,
      packedRoot: packed,
      manifest: pkgManifest,
      artifacts,
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    })
    expect(spdx.components.some((c) => c.name === "uu_sha256sum")).toBe(true)
    expect(spdx.components.some((c) => c.name === "uu_checksum_common")).toBe(true)
    expect(spdx.category).toBe("permissive")

    const upstreamPayloads = await ensurePinnedUpstreamPayloads(
      cloneRoot,
      commit,
      "packages/coreutils",
      [],
      { download: false },
    )
    const outDir = resolve(scratch, "coreutils-checksums-out")
    const receipt = buildCorrespondingSourceArchive({
      repoRoot: cloneRoot,
      packageName: "@waffle-os/coreutils",
      sourceDirectory: "packages/coreutils",
      sourceCommit: commit,
      sourceTree: tree,
      packedRoot: packed,
      manifest: pkgManifest,
      spdx,
      artifacts,
      destinationDir: outDir,
      assetBase: "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99",
      upstreamPayloads,
    })

    const archivePath = resolve(outDir, receipt.filename)
    const extracted = resolve(scratch, "coreutils-checksums-extracted")
    const { repoRoot, wasiLibcArchive, manifest } = prepareExtractedOfflineBuild(
      archivePath,
      "@waffle-os/coreutils",
      receipt,
      artifacts,
      extracted,
      { repoRoot: cloneRoot, sourceDirectory: "packages/coreutils" },
    )
    expect(wasiLibcArchive).toBeDefined()
    expect(
      manifest.preparedArchives?.some(
        (item) => item.path === "prepared/packages/coreutils/.sources/checksums.tar.gz",
      ),
    ).toBe(true)
    expect(
      existsSync(resolve(repoRoot, "packages/coreutils/.sources/checksums/waffle-source.json")),
    ).toBe(true)

    // Negative gate: omitting prepared/packages/coreutils/.sources/checksums.tar.gz fails closed.
    const entries = readDeterministicTarGz(readFileSync(archivePath))
    entries.delete("prepared/packages/coreutils/.sources/checksums.tar.gz")
    const strippedManifest: CorrespondingSourceManifest = {
      ...manifest,
      preparedArchives: [],
    }
    const strippedBytes = Buffer.from(`${JSON.stringify(strippedManifest, null, 2)}\n`)
    entries.set("source-manifest.json", strippedBytes)
    const forgedOuter = createDeterministicTarGz(
      Array.from(entries, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
    )
    const forgedSha = sha256(forgedOuter)
    const forgedReceipt: CorrespondingSourceReceipt = {
      ...receipt,
      filename: sourceArchiveFilename("@waffle-os/coreutils", forgedSha),
      url: `https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/coreutils", forgedSha)}`,
      bytes: forgedOuter.length,
      sha256: forgedSha,
      manifestSha256: sha256(strippedBytes),
    }
    expect(() =>
      verifyCorrespondingSourceBytes(
        forgedOuter,
        "@waffle-os/coreutils",
        forgedReceipt,
        artifacts,
        spdx,
      ),
    ).toThrow(
      /missing prepared source archive prepared\/packages\/coreutils\/\.sources\/checksums\.tar\.gz/,
    )

    // Negative gate: removing checksums/waffle-source.json from the prepared checksums tarball fails closed.
    const unsealedEntries = readDeterministicTarGz(readFileSync(archivePath))
    const preparedChecksumsPath = "prepared/packages/coreutils/.sources/checksums.tar.gz"
    const nestedChecksums = readDeterministicTarGzEntries(
      unsealedEntries.get(preparedChecksumsPath)!,
      preparedChecksumsPath,
      true,
    )
    expect(nestedChecksums.files.delete("checksums/waffle-source.json")).toBe(true)
    const unsealedTarEntries: TarEntry[] = Array.from(nestedChecksums.files, ([path, bytes]) => ({
      path,
      bytes,
      mode: 0o644,
    })).concat(
      Array.from(nestedChecksums.symlinks, ([path, linkname]) => ({
        path,
        bytes: Buffer.alloc(0),
        mode: 0o777,
        linkname,
      })),
    )
    const unsealedChecksumsTar = createDeterministicTarGz(unsealedTarEntries)
    unsealedEntries.set(preparedChecksumsPath, unsealedChecksumsTar)
    const unsealedManifest: CorrespondingSourceManifest = {
      ...manifest,
      preparedArchives: manifest.preparedArchives?.map((item) =>
        item.path === preparedChecksumsPath
          ? {
              path: item.path,
              bytes: unsealedChecksumsTar.length,
              sha256: sha256(unsealedChecksumsTar),
            }
          : item,
      ),
    }
    const unsealedManifestBytes = Buffer.from(`${JSON.stringify(unsealedManifest, null, 2)}\n`)
    unsealedEntries.set("source-manifest.json", unsealedManifestBytes)
    const unsealedOuter = createDeterministicTarGz(
      Array.from(unsealedEntries, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
    )
    const unsealedSha = sha256(unsealedOuter)
    const unsealedReceipt: CorrespondingSourceReceipt = {
      ...receipt,
      filename: sourceArchiveFilename("@waffle-os/coreutils", unsealedSha),
      url: `https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/coreutils", unsealedSha)}`,
      bytes: unsealedOuter.length,
      sha256: unsealedSha,
      manifestSha256: sha256(unsealedManifestBytes),
    }
    expect(() =>
      verifyCorrespondingSourceBytes(
        unsealedOuter,
        "@waffle-os/coreutils",
        unsealedReceipt,
        artifacts,
        spdx,
      ),
    ).toThrow(/prepared checksums is missing required waffle-source\.json seal/)

    // Negative gate: deleting `inputs` from waffle-source.json cannot bypass sealed input checks.
    const noInputsEntries = readDeterministicTarGz(readFileSync(archivePath))
    const nestedNoInputs = readDeterministicTarGzEntries(
      noInputsEntries.get(preparedChecksumsPath)!,
      preparedChecksumsPath,
      true,
    )
    const parsedSeal = JSON.parse(
      nestedNoInputs.files.get("checksums/waffle-source.json")!.toString("utf8"),
    ) as Record<string, unknown>
    delete parsedSeal.inputs
    nestedNoInputs.files.set(
      "checksums/waffle-source.json",
      Buffer.from(`${JSON.stringify(parsedSeal, null, 2)}\n`),
    )
    const noInputsTar = createDeterministicTarGz(
      Array.from(nestedNoInputs.files, ([path, bytes]) => ({ path, bytes, mode: 0o644 })).concat(
        Array.from(nestedNoInputs.symlinks, ([path, linkname]) => ({
          path,
          bytes: Buffer.alloc(0),
          mode: 0o777,
          linkname,
        })),
      ),
    )
    noInputsEntries.set(preparedChecksumsPath, noInputsTar)
    const noInputsManifest: CorrespondingSourceManifest = {
      ...manifest,
      preparedArchives: manifest.preparedArchives?.map((item) =>
        item.path === preparedChecksumsPath
          ? { path: item.path, bytes: noInputsTar.length, sha256: sha256(noInputsTar) }
          : item,
      ),
    }
    const noInputsManifestBytes = Buffer.from(`${JSON.stringify(noInputsManifest, null, 2)}\n`)
    noInputsEntries.set("source-manifest.json", noInputsManifestBytes)
    const noInputsOuter = createDeterministicTarGz(
      Array.from(noInputsEntries, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
    )
    const noInputsSha = sha256(noInputsOuter)
    const noInputsReceipt: CorrespondingSourceReceipt = {
      ...receipt,
      filename: sourceArchiveFilename("@waffle-os/coreutils", noInputsSha),
      url: `https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/coreutils", noInputsSha)}`,
      bytes: noInputsOuter.length,
      sha256: noInputsSha,
      manifestSha256: sha256(noInputsManifestBytes),
    }
    expect(() =>
      verifyCorrespondingSourceBytes(
        noInputsOuter,
        "@waffle-os/coreutils",
        noInputsReceipt,
        artifacts,
        spdx,
      ),
    ).toThrow(/invalid waffle-source\.json in prepared checksums/)

    // Offline verification with empty CARGO_HOME: sealed checksum source + cargo metadata + locale prep.
    const emptyCargoHome = resolve(scratch, "coreutils-checksums-empty-cargo")
    mkdirSync(emptyCargoHome, { recursive: true })
    const offlineEnv = {
      ...process.env,
      CARGO_HOME: emptyCargoHome,
      WAFFLE_WASI_LIBC_ARCHIVE: wasiLibcArchive!,
      CI_RELEASE_CACHE: "",
      GITHUB_ACTIONS: "true",
      GITHUB_TOKEN: "",
    }
    execFileSync(
      "cargo",
      [
        "metadata",
        "--offline",
        "--locked",
        "--format-version",
        "1",
        "--filter-platform",
        "wasm32-wasip1",
        "--manifest-path",
        resolve(repoRoot, "packages/coreutils/crates/checksums/Cargo.toml"),
      ],
      { cwd: repoRoot, env: offlineEnv, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    )

    if (process.env.WAFFLE_VERIFY_OFFLINE_REBUILDS === "1") {
      execFileSync(
        "node",
        [
          "-e",
          `
            import { execFileSync } from "node:child_process";
            import { resolve } from "node:path";
            import { verifyWasiGuest, wasiBuildEnvironment, wasiTarget } from "./tools/program-build-tools.ts";
            import { programReleaseEnvironment } from "./tools/program-optimize.ts";
            import { prepareProgramLocales, programLocaleCargoCommand } from "./tools/program-locales/prepare.ts";
            import { familyRecipe, releaseDirectory, targetDirectory, workspaceRoot } from "./packages/coreutils/scripts/build-config.ts";
            import { stageFamilyPrograms } from "./packages/coreutils/scripts/build-family.ts";
            import { prepareChecksumSource } from "./packages/coreutils/scripts/prepare-checksum-source.ts";
            const manifest = resolve(workspaceRoot, "packages/coreutils/crates/checksums/Cargo.toml");
            const ownedSource = prepareChecksumSource();
            const env = { ...wasiBuildEnvironment(familyRecipe, ".build/coreutils-checksums"), ...programReleaseEnvironment };
            for (const name of ["sha256sum", "sum"]) {
              const buildEnv = prepareProgramLocales({ root: workspaceRoot, program: name, env, manifest, ownedSource });
              const [command, args] = programLocaleCargoCommand(buildEnv, resolve(workspaceRoot, targetDirectory), name, [
                "build", "--locked", "--release", "--target", wasiTarget, "--manifest-path", manifest, "--bin", name, "-j2",
              ]);
              execFileSync(command, args, { cwd: workspaceRoot, env: buildEnv, stdio: "inherit" });
              verifyWasiGuest(resolve(releaseDirectory, name + ".wasm"));
            }
            stageFamilyPrograms(["sha256sum", "sum"]);
          `,
        ],
        { cwd: repoRoot, env: offlineEnv, stdio: "inherit", timeout: 300_000 },
      )
      expect(
        readFileSync(resolve(repoRoot, "packages/coreutils/dist/sha256sum.wasm")).length,
      ).toBeGreaterThan(10_000)
      expect(
        readFileSync(resolve(repoRoot, "packages/coreutils/dist/sum.wasm")).length,
      ).toBeGreaterThan(10_000)
    }
  }, 300_000)

  test("real prepared ripgrep retains pinned upstream archive, exact prepared Cargo.lock, vendored crates, and rebuilds offline", async () => {
    const cloneRoot = resolve(scratch, "ripgrep-prepared-repo")
    execFileSync("git", ["clone", "--shared", "--quiet", repository, cloneRoot])
    const rgDir = resolve(cloneRoot, "packages/ripgrep")
    const packed = resolve(scratch, "ripgrep-source-packed")
    mkdirSync(resolve(packed, "dist"), { recursive: true })
    cpSync(resolve(rgDir, "LICENSE.integration"), resolve(packed, "LICENSE.integration"))
    const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)
    writeFileSync(resolve(packed, "dist/rg.wasm"), wasmBytes)
    writeFileSync(
      resolve(packed, "dist/rg.NOTICES.txt"),
      `# ripgrep notices\nMIT\n${wasiLibcNotices()}`,
    )
    const noticeBytes = readFileSync(resolve(packed, "dist/rg.NOTICES.txt"))
    const artifacts = [
      { path: "dist/rg.wasm", bytes: wasmBytes.length, sha256: sha256(wasmBytes) },
      { path: "dist/rg.NOTICES.txt", bytes: noticeBytes.length, sha256: sha256(noticeBytes) },
    ]
    const pkgManifest = JSON.parse(readFileSync(resolve(rgDir, "package.json"), "utf8"))

    // Fail closed when rg.wasm is present without prepared .sources/ripgrep Cargo workspace.
    expect(() =>
      collectPackageSpdxClosure({
        repoRoot: cloneRoot,
        packageName: "@waffle-os/ripgrep",
        packageDirectory: "ripgrep",
        sourceRoot: rgDir,
        packedRoot: packed,
        manifest: pkgManifest,
        artifacts,
        inBaseClosure: true,
        allowCopyleftFamilies: new Set(),
      }),
    ).toThrow(/Missing prepared Cargo workspace packages\/ripgrep\/\.sources\/ripgrep\/Cargo\.toml/)

    const commit = git(cloneRoot, ["rev-parse", "HEAD"])
    const tree = git(cloneRoot, ["rev-parse", "HEAD:packages/ripgrep"])
    const upstreamPayloads = await ensurePinnedUpstreamPayloads(
      cloneRoot,
      commit,
      "packages/ripgrep",
      [],
      { download: false },
    )
    expect(upstreamPayloads).toHaveLength(3)
    const rgRecipe = JSON.parse(readFileSync(resolve(rgDir, "build-recipe.json"), "utf8")) as {
      archiveSha256: string
    }
    const rgPayload = upstreamPayloads.find(
      (item) => item.expectedSha256 === rgRecipe.archiveSha256,
    )
    expect(rgPayload).toBeDefined()
    execFileSync("node", [resolve(rgDir, "scripts/build-rg.ts"), "--prepare-only"], {
      cwd: cloneRoot,
      env: { ...process.env, WAFFLE_UPSTREAM_ARCHIVE: rgPayload!.path },
      stdio: "pipe",
    })
    execFileSync(
      "cargo",
      [
        "fetch",
        "--offline",
        "--locked",
        "--manifest-path",
        resolve(rgDir, ".sources/ripgrep/Cargo.toml"),
      ],
      { cwd: cloneRoot, stdio: "pipe" },
    )

    const spdx = collectPackageSpdxClosure({
      repoRoot: cloneRoot,
      packageName: "@waffle-os/ripgrep",
      packageDirectory: "ripgrep",
      sourceRoot: rgDir,
      packedRoot: packed,
      manifest: pkgManifest,
      artifacts,
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    })
    const cargoComponents = spdx.components.filter((c) => c.role === "cargo-dependency")
    expect(cargoComponents.length).toBeGreaterThanOrEqual(30)
    expect(cargoComponents.some((c) => c.name === "ripgrep")).toBe(true)
    expect(spdx.category).toBe("permissive")

    const outDir = resolve(scratch, "ripgrep-source-out")
    const receipt = buildCorrespondingSourceArchive({
      repoRoot: cloneRoot,
      packageName: "@waffle-os/ripgrep",
      sourceDirectory: "packages/ripgrep",
      sourceCommit: commit,
      sourceTree: tree,
      packedRoot: packed,
      manifest: pkgManifest,
      spdx,
      artifacts,
      destinationDir: outDir,
      assetBase: "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99",
      upstreamPayloads,
    })

    const archivePath = resolve(outDir, receipt.filename)
    const extracted = resolve(scratch, "ripgrep-offline-extracted")
    const { repoRoot, upstreamRoot, wasiLibcArchive, manifest } = prepareExtractedOfflineBuild(
      archivePath,
      "@waffle-os/ripgrep",
      receipt,
      artifacts,
      extracted,
      { repoRoot: cloneRoot, sourceDirectory: "packages/ripgrep" },
    )
    expect(wasiLibcArchive).toBeDefined()
    const preparedLockPath = "prepared/packages/ripgrep/.sources/ripgrep/Cargo.lock"
    expect(manifest.preparedFiles?.some((f) => f.path === preparedLockPath)).toBe(true)
    expect(manifest.lockedDependencies.cargoLocks.some((f) => f.path === preparedLockPath)).toBe(
      true,
    )
    expect(
      manifest.upstreamPayloads.some((p) => p.path === "upstream/ripgrep-6892bc2b7efe.tar.gz"),
    ).toBe(true)

    // Negative gate: tampering the prepared Cargo.lock fails pinned upstream archive/lock verification.
    const entries = readDeterministicTarGz(readFileSync(archivePath))
    const tamperedLock = Buffer.concat([
      entries.get(preparedLockPath)!,
      Buffer.from("\n# spoofed\n"),
    ])
    entries.set(preparedLockPath, tamperedLock)
    const tamperedManifest: CorrespondingSourceManifest = {
      ...manifest,
      preparedFiles: manifest.preparedFiles?.map((item) =>
        item.path === preparedLockPath
          ? { path: item.path, bytes: tamperedLock.length, sha256: sha256(tamperedLock) }
          : item,
      ),
      lockedDependencies: {
        ...manifest.lockedDependencies,
        cargoLocks: manifest.lockedDependencies.cargoLocks.map((item) =>
          item.path === preparedLockPath
            ? { path: item.path, bytes: tamperedLock.length, sha256: sha256(tamperedLock) }
            : item,
        ),
      },
    }
    const tamperedManifestBytes = Buffer.from(`${JSON.stringify(tamperedManifest, null, 2)}\n`)
    entries.set("source-manifest.json", tamperedManifestBytes)
    const forgedOuter = createDeterministicTarGz(
      Array.from(entries, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
    )
    const forgedSha = sha256(forgedOuter)
    const forgedReceipt: CorrespondingSourceReceipt = {
      ...receipt,
      filename: sourceArchiveFilename("@waffle-os/ripgrep", forgedSha),
      url: `https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/ripgrep", forgedSha)}`,
      bytes: forgedOuter.length,
      sha256: forgedSha,
      manifestSha256: sha256(tamperedManifestBytes),
    }
    expect(() =>
      verifyCorrespondingSourceBytes(
        forgedOuter,
        "@waffle-os/ripgrep",
        forgedReceipt,
        artifacts,
        spdx,
      ),
    ).toThrow(/prepared lockfile .* differs from pinned upstream archive/)

    // Negative gate: omitting a lock-only vendored crate absent from wasm32-wasip1 spdx.components fails closed.
    expect(spdx.components.some((c) => c.name === "arbitrary")).toBe(false)
    const missingLockCratePath = "deps/cargo/arbitrary-1.4.2.tar.gz"
    const missingCrateEntries = readDeterministicTarGz(readFileSync(archivePath))
    expect(missingCrateEntries.delete(missingLockCratePath)).toBe(true)
    const missingCrateManifest: CorrespondingSourceManifest = {
      ...manifest,
      dependencyArchives: manifest.dependencyArchives.filter(
        (item) => item.path !== missingLockCratePath,
      ),
    }
    const missingCrateManifestBytes = Buffer.from(
      `${JSON.stringify(missingCrateManifest, null, 2)}\n`,
    )
    missingCrateEntries.set("source-manifest.json", missingCrateManifestBytes)
    const missingCrateOuter = createDeterministicTarGz(
      Array.from(missingCrateEntries, ([path, bytes]) => ({ path, bytes, mode: 0o644 })),
    )
    const missingCrateSha = sha256(missingCrateOuter)
    const missingCrateReceipt: CorrespondingSourceReceipt = {
      ...receipt,
      filename: sourceArchiveFilename("@waffle-os/ripgrep", missingCrateSha),
      url: `https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99/${sourceArchiveFilename("@waffle-os/ripgrep", missingCrateSha)}`,
      bytes: missingCrateOuter.length,
      sha256: missingCrateSha,
      manifestSha256: sha256(missingCrateManifestBytes),
    }
    expect(() =>
      verifyCorrespondingSourceBytes(
        missingCrateOuter,
        "@waffle-os/ripgrep",
        missingCrateReceipt,
        artifacts,
        spdx,
      ),
    ).toThrow(/missing lockfile Cargo crate source arbitrary@1\.4\.2/)

    // Offline verification with empty CARGO_HOME: prepare from upstream tarball + cargo metadata.
    const emptyCargoHome = resolve(scratch, "ripgrep-empty-cargo")
    mkdirSync(emptyCargoHome, { recursive: true })
    const offlineEnv = {
      ...process.env,
      CARGO_HOME: emptyCargoHome,
      WAFFLE_UPSTREAM_ARCHIVE: resolve(upstreamRoot, "ripgrep-6892bc2b7efe.tar.gz"),
      WAFFLE_WASI_LIBC_ARCHIVE: wasiLibcArchive!,
      CI_RELEASE_CACHE: "",
      GITHUB_ACTIONS: "true",
      GITHUB_TOKEN: "",
    }
    execFileSync(
      "node",
      [resolve(repoRoot, "packages/ripgrep/scripts/build-rg.ts"), "--prepare-only"],
      {
        cwd: repoRoot,
        env: offlineEnv,
        stdio: "pipe",
      },
    )
    const offlineMeta = JSON.parse(
      execFileSync(
        "cargo",
        [
          "metadata",
          "--offline",
          "--locked",
          "--format-version",
          "1",
          "--filter-platform",
          "wasm32-wasip1",
        ],
        {
          cwd: resolve(repoRoot, "packages/ripgrep/.sources/ripgrep"),
          env: offlineEnv,
          encoding: "utf8",
          maxBuffer: 32 * 1024 * 1024,
        },
      ),
    ) as { packages: unknown[] }
    expect(offlineMeta.packages.length).toBeGreaterThanOrEqual(45)

    if (process.env.WAFFLE_VERIFY_OFFLINE_REBUILDS === "1") {
      execFileSync("node", [resolve(repoRoot, "packages/ripgrep/scripts/build-rg.ts")], {
        cwd: repoRoot,
        env: offlineEnv,
        stdio: "inherit",
        timeout: 300_000,
      })
      expect(
        readFileSync(resolve(repoRoot, "packages/ripgrep/dist/rg.wasm")).length,
      ).toBeGreaterThan(100_000)
      expect(existsSync(resolve(repoRoot, "packages/ripgrep/dist/rg-program.json"))).toBe(true)
      expect(
        readFileSync(resolve(repoRoot, "packages/ripgrep/dist/rg.NOTICES.txt"), "utf8"),
      ).toContain("# Ripgrep third-party notices")
    }
  }, 300_000)

  test("PAX tar round-trip preserves >100-byte multi-byte UTF-8 paths, symlinks, and consecutive dots", () => {
    const longUtf8File = `root/${"é".repeat(40)}/${"a".repeat(60)}/foo..bar.txt`
    const longUtf8Symlink = `root/${"ü".repeat(40)}/${"b".repeat(60)}/link`
    const longUtf8Target = `../${"é".repeat(40)}/${"a".repeat(60)}/foo..bar.txt`
    const payload = Buffer.from("utf8-pax-body\n", "utf8")
    const archive = createDeterministicTarGz([
      { path: longUtf8File, bytes: payload, mode: 0o644 },
      { path: longUtf8Symlink, bytes: Buffer.alloc(0), mode: 0o777, linkname: longUtf8Target },
    ])
    const parsed = readDeterministicTarGzEntries(archive, "utf8-pax", true)
    expect(parsed.files.get(longUtf8File)).toEqual(payload)
    expect(parsed.symlinks.get(longUtf8Symlink)).toBe(longUtf8Target)
  })

  test("tool imports are derived transitively from the archived sources", () => {
    const sources = new Map([
      ["tools/a.ts", 'import { b } from "./b.ts";\nimport x from "node:fs";\n'],
      ["tools/b.ts", 'export { c } from "./c.ts";\nimport "../packages/waffle/p.ts";\n'],
      ["tools/c.ts", "export const c = 1;\n"],
      ["tools/lazy.ts", 'const { e } = await import("./e.ts");\nawait import("node:fs");\n'],
      ["tools/e.ts", "export const e = 1;\n"],
      ["tools/computed.ts", "await import(`./${name}.ts`);\n"],
      ["tools/unrelated.ts", 'import "./d.ts";\n'],
    ])
    const read = (path: string) => {
      const text = sources.get(path)
      return text === undefined ? undefined : Buffer.from(text)
    }
    expect(importedToolPaths(["tools/a.ts", "packages/waffle/package.json"], read)).toEqual([
      "tools/b.ts",
      "tools/c.ts",
    ])
    expect(importedToolPaths(["tools/c.ts"], read)).toEqual([])
    expect(importedToolPaths(["tools/lazy.ts"], read)).toEqual(["tools/e.ts"])
    expect(() => importedToolPaths(["tools/computed.ts"], read)).toThrow(
      /non-literal dynamic import/,
    )
  })

  test("the preparing step's inputs are derived from its module graph, never listed", () => {
    const sources = new Map([
      [
        "tools/program-wafflify.ts",
        'import { x } from "./runtime-source.ts";\nconst a = require("../packages/waffle/a.ts");\n',
      ],
      ["tools/runtime-source.ts", "export const x = 1;\n"],
      [
        "packages/waffle/a.ts",
        'import { b } from "./b.js";\nimport type { T } from "./t.js";\nexport { b };\n',
      ],
      ["packages/waffle/b.ts", "export const b = 1;\n"],
      ["packages/waffle/t.ts", "export type T = 1;\n"],
      ["packages/waffle/c.ts", 'export * from "./b.js";\n'],
      ["crates/Cargo.toml", '[workspace]\nmembers = ["wafflify", "wafflify-cli"]\n'],
      ["crates/Cargo.lock", ""],
      [
        "packages/f/scripts/build.ts",
        'import { wafflifyPreparation } from "../../../tools/program-wafflify.ts";\n',
      ],
      [
        "packages/g/scripts/build.ts",
        'import { stageProgram } from "../../../tools/program-build-tools.ts";\n',
      ],
    ])
    const read = (path: string) => {
      const text = sources.get(path)
      return text === undefined ? undefined : Buffer.from(text)
    }
    expect(preparingStepInputs(read)).toEqual({
      files: [
        "tools/program-wafflify.ts",
        "tools/runtime-source.ts",
        "packages/waffle/a.ts",
        "packages/waffle/b.ts",
        "packages/waffle/t.ts",
      ],
      workspace: ["crates/Cargo.toml", "crates/Cargo.lock"],
      members: ["crates/wafflify", "crates/wafflify-cli"],
    })
    // A new runtime module the step loads joins the archive without anyone editing a list.
    sources.set(
      "tools/program-wafflify.ts",
      `${sources.get("tools/program-wafflify.ts")}const c = require("../packages/waffle/c.ts");\n`,
    )
    expect(preparingStepInputs(read).files).toContain("packages/waffle/c.ts")
    sources.set("tools/program-wafflify.ts", "const name = 'x';\nconst m = require(name);\n")
    expect(() => preparingStepInputs(read)).toThrow(/non-literal require/)
    // A module the step loads that the tree lacks is still named, so verification reports it.
    sources.set("tools/program-wafflify.ts", 'const m = require("../packages/waffle/gone.ts");\n')
    expect(preparingStepInputs(read).files).toContain("packages/waffle/gone.ts")
    const paths = Array.from(sources.keys())
    expect(familyRunsPreparingStep(paths, "packages/f", read)).toBe(true)
    expect(familyRunsPreparingStep(paths, "packages/g", read)).toBe(false)

    // The real step loads the runtime's receipt parser and profile inference.
    const files = preparingStepInputs((path) => {
      const full = resolve(repository, path)
      return existsSync(full) && statSync(full).isFile() ? readFileSync(full) : undefined
    }).files
    for (const path of [
      "tools/program-preparation.ts",
      "tools/wasm-function-imports.ts",
      "tools/runtime-source.ts",
      "packages/waffle/interrupt/prepared.ts",
      "packages/waffle/interrupt/rewriter-internal.ts",
      "packages/waffle/memory/declarations.ts",
      "packages/waffle/core/interrupt-profile.ts",
    ])
      expect(files).toContain(path)
  })

  test("a tracked link among the build tools is archived as the bytes of its target and the tools load from the extracted archive", async () => {
    const repo = resolve(scratch, "linked-tool-repo")
    mkdirSync(resolve(repo, "packages/sample"), { recursive: true })
    mkdirSync(resolve(repo, "packages/waffle/memory"), { recursive: true })
    mkdirSync(resolve(repo, "tools"), { recursive: true })
    const manifest = { name: "@waffle-os/sample", version: "0.0.0", license: "MIT" }
    writeFileSync(
      resolve(repo, "packages/sample/package.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    )
    writeFileSync(resolve(repo, "packages/sample/LICENSE"), "MIT\n")
    const canonical = 'export { SharedValue } from "./fixture-value.ts"\n'
    writeFileSync(resolve(repo, "tools/fixture-value.ts"), "export const SharedValue = 42\n")
    writeFileSync(resolve(repo, "packages/waffle/memory/wasm-format.ts"), canonical)
    symlinkSync("../packages/waffle/memory/wasm-format.ts", resolve(repo, "tools/wasm-format.ts"))
    writeFileSync(
      resolve(repo, "tools/program-optimize.ts"),
      'import { SharedValue } from "./wasm-format.ts";\nexport const optimized = SharedValue;\n',
    )
    execFileSync("git", ["init", "-q"], { cwd: repo })
    execFileSync("git", ["config", "user.name", "Waffle Test"], { cwd: repo })
    execFileSync("git", ["config", "user.email", "test@waffle.invalid"], { cwd: repo })
    execFileSync("git", ["add", "."], { cwd: repo })
    execFileSync("git", ["commit", "-q", "-m", "linked tool"], { cwd: repo })
    const commit = git(repo, ["rev-parse", "HEAD"])
    const tree = git(repo, ["rev-parse", "HEAD:packages/sample"])

    const packed = resolve(scratch, "linked-tool-packed")
    mkdirSync(packed, { recursive: true })
    writeFileSync(resolve(packed, "LICENSE"), "MIT\n")
    const spdx = collectPackageSpdxClosure({
      repoRoot: repo,
      packageName: "@waffle-os/sample",
      packageDirectory: "sample",
      sourceRoot: resolve(repo, "packages/sample"),
      packedRoot: packed,
      manifest,
      artifacts: [],
      inBaseClosure: false,
      allowCopyleftFamilies: new Set(),
    })
    const outDir = resolve(scratch, "linked-tool-out")
    const receipt = buildCorrespondingSourceArchive({
      repoRoot: repo,
      packageName: "@waffle-os/sample",
      sourceDirectory: "packages/sample",
      sourceCommit: commit,
      sourceTree: tree,
      packedRoot: packed,
      manifest,
      spdx,
      artifacts: [],
      destinationDir: outDir,
      assetBase: "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99",
    })
    const archive = resolve(outDir, receipt.filename)
    const context = { repoRoot: repo, sourceDirectory: "packages/sample" }
    const verified = verifyCorrespondingSourceArchive(
      archive,
      manifest.name,
      receipt,
      [],
      spdx,
      context,
    )
    const parsed = readDeterministicTarGzEntries(readFileSync(archive), "linked-tool-archive")
    expect(parsed.files.get("repo/tools/wasm-format.ts")?.toString("utf8")).toBe(canonical)
    const extracted = resolve(scratch, "linked-tool-extracted")
    for (const [path, bytes] of parsed.files) {
      if (!path.startsWith("repo/tools/")) continue
      mkdirSync(resolve(extracted, path, ".."), { recursive: true })
      writeFileSync(resolve(extracted, path), bytes)
    }
    const loaded = await import(resolve(extracted, "repo/tools/program-optimize.ts"))
    expect(loaded.optimized).toBe(42)

    const forged = withoutBuildInput(parsed.files, verified, receipt, "tools/fixture-value.ts")
    expect(() =>
      verifyCorrespondingSourceBytes(
        forged.outer,
        manifest.name,
        forged.receipt,
        [],
        spdx,
        context,
      ),
    ).toThrow("omits tracked file tools/fixture-value.ts")
  })

  test("Wasm archives follow tool imports and hash transformer files at the source commit", () => {
    const repo = resolve(scratch, "historical-transformer-repo")
    mkdirSync(resolve(repo, "packages/sample"), { recursive: true })
    for (const path of wasmBuildToolsAt(repository)) {
      cpSync(resolve(repository, path), resolve(repo, path), { dereference: true })
    }
    writeFileSync(
      resolve(repo, "packages/sample/package.json"),
      `${JSON.stringify({ name: "@waffle-os/sample", version: "0.0.0", license: "MIT" }, null, 2)}\n`,
    )
    writeFileSync(resolve(repo, "packages/sample/LICENSE"), "MIT\n")
    writeFileSync(resolve(repo, "tools/program-derivation.ts"), "// derivation\n")
    writeFileSync(resolve(repo, "tools/program-build-tools.ts"), "// historical build-tools v1\n")
    writeFileSync(resolve(repo, "tools/program-optimize.ts"), "// historical optimize v1\n")
    writeFileSync(resolve(repo, "tools/fixture-sibling.ts"), 'export * from "./fixture-leaf.ts"\n')
    writeFileSync(resolve(repo, "tools/fixture-leaf.ts"), "export const value = 42\n")
    writeFileSync(resolve(repo, "tools/unrelated.ts"), "export const unused = true\n")
    execFileSync("git", ["init", "-q"], { cwd: repo })
    execFileSync("git", ["config", "user.name", "Waffle Test"], { cwd: repo })
    execFileSync("git", ["config", "user.email", "test@waffle.invalid"], { cwd: repo })
    execFileSync("git", ["add", "."], { cwd: repo })
    execFileSync("git", ["commit", "-q", "-m", "historical commit"], { cwd: repo })
    const historicalCommit = git(repo, ["rev-parse", "HEAD"])
    const historicalTree = git(repo, ["rev-parse", "HEAD:packages/sample"])

    // Advance HEAD and working tree so transformer files differ from historicalCommit.
    writeFileSync(resolve(repo, "tools/program-build-tools.ts"), "// newer build-tools v2\n")
    writeFileSync(resolve(repo, "tools/program-optimize.ts"), 'import "./fixture-sibling.ts"\n')
    execFileSync("git", ["add", "."], { cwd: repo })
    execFileSync("git", ["commit", "-q", "-m", "newer commit"], { cwd: repo })
    const newerCommit = git(repo, ["rev-parse", "HEAD"])
    writeFileSync(resolve(repo, "tools/fixture-sibling.ts"), 'import "./unrelated.ts"\n')

    const packed = resolve(scratch, "historical-sample-packed")
    mkdirSync(packed, { recursive: true })
    writeFileSync(resolve(packed, "LICENSE"), "MIT\n")
    const wasm = Buffer.from("0061736d01000000", "hex")
    writeFileSync(resolve(packed, "guest.wasm"), wasm)
    writeFileSync(resolve(packed, "THIRD_PARTY_NOTICES.txt"), wasiLibcNotices())
    const artifacts = [{ path: "guest.wasm", bytes: wasm.length, sha256: sha256(wasm) }]
    const pkgManifest = JSON.parse(
      readFileSync(resolve(repo, "packages/sample/package.json"), "utf8"),
    )
    const spdx = collectPackageSpdxClosure({
      repoRoot: repo,
      packageName: "@waffle-os/sample",
      packageDirectory: "sample",
      sourceRoot: resolve(repo, "packages/sample"),
      packedRoot: packed,
      manifest: pkgManifest,
      artifacts,
      inBaseClosure: false,
      allowCopyleftFamilies: new Set(),
    })
    const outDir = resolve(scratch, "historical-transformer-out")
    const options = {
      repoRoot: repo,
      packageName: "@waffle-os/sample",
      sourceDirectory: "packages/sample",
      sourceTree: historicalTree,
      packedRoot: packed,
      manifest: pkgManifest,
      spdx,
      artifacts,
      destinationDir: outDir,
      assetBase: "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99",
    }
    const receipt = buildCorrespondingSourceArchive({ ...options, sourceCommit: historicalCommit })
    const verified = verifyCorrespondingSourceArchive(
      resolve(outDir, receipt.filename),
      "@waffle-os/sample",
      receipt,
      artifacts,
      spdx,
      { repoRoot: repo, sourceDirectory: "packages/sample" },
    )
    expect(verified.toolchain.transformer.buildToolsSha256).toBe(
      sha256("// historical build-tools v1\n"),
    )
    expect(verified.toolchain.transformer.optimizerSourceSha256).toBe(
      sha256("// historical optimize v1\n"),
    )
    expect(verified.buildInputs.map((item) => item.path)).not.toContain("tools/fixture-sibling.ts")

    const newer = buildCorrespondingSourceArchive({ ...options, sourceCommit: newerCommit })
    const bytes = readFileSync(resolve(outDir, newer.filename))
    const current = verifyCorrespondingSourceBytes(
      bytes,
      options.packageName,
      newer,
      artifacts,
      spdx,
    )
    const entries = readDeterministicTarGz(bytes)
    expect(entries.has("repo/tools/unrelated.ts")).toBe(false)
    for (const path of ["tools/fixture-sibling.ts", "tools/fixture-leaf.ts"]) {
      const forged = withoutBuildInput(entries, current, newer, path)
      expect(() =>
        verifyCorrespondingSourceBytes(
          forged.outer,
          options.packageName,
          forged.receipt,
          artifacts,
          spdx,
        ),
      ).toThrow(`missing required Wasm build input ${path}`)
    }
  })

  test("corresponding source verification rejects bogus Cargo/repo/tools license refs and duplicate components", async () => {
    const rewriteSpdxArchive = (
      packageName: string,
      archivePath: string,
      receipt: CorrespondingSourceReceipt,
      mutateSpdx: (
        spdx: CorrespondingSourceManifest["spdx"],
      ) => CorrespondingSourceManifest["spdx"],
    ) => {
      const { files, symlinks } = readDeterministicTarGzEntries(
        readFileSync(archivePath),
        "tamper-fixture",
      )
      const rawManifest = files.get("source-manifest.json")!
      const manifest = JSON.parse(rawManifest.toString("utf8")) as CorrespondingSourceManifest
      const nextSpdx = mutateSpdx(manifest.spdx)
      const nextManifestBytes = Buffer.from(
        `${JSON.stringify({ ...manifest, spdx: nextSpdx }, null, 2)}\n`,
        "utf8",
      )
      const fileEntries: TarEntry[] = Array.from(files, ([path, bytes]) => ({
        path,
        bytes: path === "source-manifest.json" ? nextManifestBytes : bytes,
        mode: 0o644,
      }))
      const symlinkEntries: TarEntry[] = Array.from(symlinks, ([path, linkname]) => ({
        path,
        bytes: Buffer.alloc(0),
        mode: 0o777,
        linkname,
      }))
      const rebuilt = createDeterministicTarGz(fileEntries.concat(symlinkEntries))
      const nextSha = sha256(rebuilt)
      const nextFilename = sourceArchiveFilename(packageName, nextSha)
      const nextReceipt: CorrespondingSourceReceipt = {
        ...receipt,
        filename: nextFilename,
        url: receipt.url.replace(receipt.filename, nextFilename),
        bytes: rebuilt.length,
        sha256: nextSha,
        manifestSha256: sha256(nextManifestBytes),
      }
      return { rebuilt, nextReceipt, nextSpdx }
    }

    // 1. Cargo dependency license refs (cargo/..., packages/..., tools/licenses/...) and duplicates.
    const sedDir = resolve(repository, "packages/sed")
    const sedPacked = resolve(scratch, "sed-ref-check-packed")
    mkdirSync(resolve(sedPacked, "dist"), { recursive: true })
    cpSync(resolve(sedDir, "LICENSE"), resolve(sedPacked, "LICENSE"))
    const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)
    writeFileSync(resolve(sedPacked, "dist/sed.wasm"), wasmBytes)
    writeFileSync(resolve(sedPacked, "dist/THIRD_PARTY_NOTICES.txt"), wasiLibcNotices())
    const noticeBytes = readFileSync(resolve(sedPacked, "dist/THIRD_PARTY_NOTICES.txt"))
    const sedArtifacts = [
      { path: "dist/sed.wasm", bytes: wasmBytes.length, sha256: sha256(wasmBytes) },
      {
        path: "dist/THIRD_PARTY_NOTICES.txt",
        bytes: noticeBytes.length,
        sha256: sha256(noticeBytes),
      },
    ]
    const commit = git(repository, ["rev-parse", "HEAD"])
    const sedTree = git(repository, ["rev-parse", "HEAD:packages/sed"])
    const sedManifest = JSON.parse(readFileSync(resolve(sedDir, "package.json"), "utf8"))
    const sedSpdx = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/sed",
      packageDirectory: "sed",
      sourceRoot: sedDir,
      packedRoot: sedPacked,
      manifest: sedManifest,
      artifacts: sedArtifacts,
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    })
    const sedUpstreamPayloads = await ensurePinnedUpstreamPayloads(
      repository,
      commit,
      "packages/sed",
      [],
      { download: false },
    )
    const sedOutDir = resolve(scratch, "sed-ref-check-out")
    const sedReceipt = buildCorrespondingSourceArchive({
      repoRoot: repository,
      packageName: "@waffle-os/sed",
      sourceDirectory: "packages/sed",
      sourceCommit: commit,
      sourceTree: sedTree,
      packedRoot: sedPacked,
      manifest: sedManifest,
      spdx: sedSpdx,
      artifacts: sedArtifacts,
      destinationDir: sedOutDir,
      assetBase: "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99",
      upstreamPayloads: sedUpstreamPayloads,
    })
    const sedArchive = resolve(sedOutDir, sedReceipt.filename)
    const externalCrate = sedSpdx.components.find(
      (item) =>
        item.role === "cargo-dependency" &&
        item.licenseTexts.some((text) =>
          text.path.startsWith(`cargo/${item.name}-${item.version}/`),
        ),
    )!
    const localCrate = sedSpdx.components.find(
      (item) =>
        item.role === "cargo-dependency" &&
        item.licenseTexts.some((text) => text.path.startsWith("packages/")),
    )!
    const pinnedCrate = sedSpdx.components.find(
      (item) =>
        item.role === "cargo-dependency" &&
        item.licenseTexts.some((text) => text.path.startsWith("tools/licenses/")),
    )!
    const verifyTamperedSed = (
      mutateSpdx: (
        spdx: CorrespondingSourceManifest["spdx"],
      ) => CorrespondingSourceManifest["spdx"],
    ) => {
      const { rebuilt, nextReceipt, nextSpdx } = rewriteSpdxArchive(
        "@waffle-os/sed",
        sedArchive,
        sedReceipt,
        mutateSpdx,
      )
      return verifyCorrespondingSourceBytes(
        rebuilt,
        "@waffle-os/sed",
        nextReceipt,
        sedArtifacts,
        nextSpdx,
      )
    }

    const replaceRefs = (
      spdx: CorrespondingSourceManifest["spdx"],
      targetName: string,
      licenseTexts: { path: string; sha256: string }[],
    ) => ({
      ...spdx,
      components: spdx.components.map((item) =>
        item.role === "cargo-dependency" && item.name === targetName
          ? { ...item, licenseTexts }
          : item,
      ),
    })

    expect(() =>
      verifyTamperedSed((spdx) =>
        replaceRefs(spdx, externalCrate.name, [
          {
            path: `cargo/${externalCrate.name}-${externalCrate.version}/MISSING.txt`,
            sha256: "0".repeat(64),
          },
        ]),
      ),
    ).toThrow(/corresponding source missing .* license text cargo\//)

    expect(() =>
      verifyTamperedSed((spdx) =>
        replaceRefs(spdx, externalCrate.name, [
          { path: externalCrate.licenseTexts[0]!.path, sha256: "0".repeat(64) },
        ]),
      ),
    ).toThrow(/corresponding source .* license hash differs: cargo\//)

    expect(() =>
      verifyTamperedSed((spdx) =>
        replaceRefs(spdx, localCrate.name, [
          {
            path: `cargo/${localCrate.name}-${localCrate.version}/MISSING.txt`,
            sha256: "0".repeat(64),
          },
        ]),
      ),
    ).toThrow(/corresponding source missing .* license text cargo\//)

    expect(() =>
      verifyTamperedSed((spdx) =>
        replaceRefs(spdx, localCrate.name, [
          { path: "packages/sed/MISSING.txt", sha256: "0".repeat(64) },
        ]),
      ),
    ).toThrow(/corresponding source missing .* license text packages\/sed\/MISSING\.txt/)

    expect(() =>
      verifyTamperedSed((spdx) =>
        replaceRefs(spdx, localCrate.name, [
          { path: localCrate.licenseTexts[0]!.path, sha256: "0".repeat(64) },
        ]),
      ),
    ).toThrow(/corresponding source .* license hash differs: packages\//)

    expect(() =>
      verifyTamperedSed((spdx) =>
        replaceRefs(spdx, pinnedCrate.name, [
          { path: "tools/licenses/MISSING.txt", sha256: "0".repeat(64) },
        ]),
      ),
    ).toThrow(/corresponding source missing .* license text tools\/licenses\/MISSING\.txt/)

    expect(() =>
      verifyTamperedSed((spdx) =>
        replaceRefs(spdx, pinnedCrate.name, [
          { path: pinnedCrate.licenseTexts[0]!.path, sha256: "0".repeat(64) },
        ]),
      ),
    ).toThrow(/corresponding source .* license hash differs: tools\/licenses\//)

    expect(() =>
      verifyTamperedSed((spdx) => ({
        ...spdx,
        components: [
          {
            ...externalCrate,
            licenseTexts: [
              {
                path: `cargo/${externalCrate.name}-${externalCrate.version}/BOGUS.txt`,
                sha256: "0".repeat(64),
              },
            ],
          },
        ].concat(spdx.components),
      })),
    ).toThrow(/duplicate SPDX component cargo-dependency:/)

    // 2. Duplicate npm-dependency component cannot hide an earlier bad license ref.
    const gitDir = resolve(repository, "packages/git")
    const gitPacked = resolve(scratch, "git-dup-check-packed")
    mkdirSync(gitPacked, { recursive: true })
    cpSync(resolve(gitDir, "LICENSE"), resolve(gitPacked, "LICENSE"))
    const gitTree = git(repository, ["rev-parse", "HEAD:packages/git"])
    const gitManifest = JSON.parse(readFileSync(resolve(gitDir, "package.json"), "utf8"))
    const gitSpdx = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/git",
      packageDirectory: "git",
      sourceRoot: gitDir,
      packedRoot: gitPacked,
      manifest: gitManifest,
      artifacts: [],
      inBaseClosure: false,
      allowCopyleftFamilies: new Set(["git"]),
    })
    const gitOutDir = resolve(scratch, "git-dup-check-out")
    const gitReceipt = buildCorrespondingSourceArchive({
      repoRoot: repository,
      packageName: "@waffle-os/git",
      sourceDirectory: "packages/git",
      sourceCommit: commit,
      sourceTree: gitTree,
      packedRoot: gitPacked,
      manifest: gitManifest,
      spdx: gitSpdx,
      artifacts: [],
      destinationDir: gitOutDir,
      assetBase: "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99",
    })
    const gitArchive = resolve(gitOutDir, gitReceipt.filename)
    const npmDep = gitSpdx.components.find((item) => item.role === "npm-dependency")!
    const { rebuilt, nextReceipt, nextSpdx } = rewriteSpdxArchive(
      "@waffle-os/git",
      gitArchive,
      gitReceipt,
      (spdx) => ({
        ...spdx,
        components: [
          {
            ...npmDep,
            licenseTexts: [
              { path: `npm/${npmDep.name}-${npmDep.version}/MISSING.txt`, sha256: "0".repeat(64) },
            ],
          },
        ].concat(spdx.components),
      }),
    )
    expect(() =>
      verifyCorrespondingSourceBytes(rebuilt, "@waffle-os/git", nextReceipt, [], nextSpdx),
    ).toThrow(/duplicate SPDX component npm-dependency:/)
  }, 60_000)

  test("prepared-source license verification resolves internal directory symlinks and checks hashes", async () => {
    const sedDir = resolve(repository, "packages/sed")
    const sedPacked = resolve(scratch, "sed-dir-symlink-packed")
    mkdirSync(resolve(sedPacked, "dist"), { recursive: true })
    cpSync(resolve(sedDir, "LICENSE"), resolve(sedPacked, "LICENSE"))
    const wasmBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)
    writeFileSync(resolve(sedPacked, "dist/sed.wasm"), wasmBytes)
    writeFileSync(resolve(sedPacked, "dist/THIRD_PARTY_NOTICES.txt"), wasiLibcNotices())
    const noticeBytes = readFileSync(resolve(sedPacked, "dist/THIRD_PARTY_NOTICES.txt"))
    const sedArtifacts = [
      { path: "dist/sed.wasm", bytes: wasmBytes.length, sha256: sha256(wasmBytes) },
      {
        path: "dist/THIRD_PARTY_NOTICES.txt",
        bytes: noticeBytes.length,
        sha256: sha256(noticeBytes),
      },
    ]
    const commit = git(repository, ["rev-parse", "HEAD"])
    const sedTree = git(repository, ["rev-parse", "HEAD:packages/sed"])
    const sedManifest = JSON.parse(readFileSync(resolve(sedDir, "package.json"), "utf8"))
    const sedSpdx = collectPackageSpdxClosure({
      repoRoot: repository,
      packageName: "@waffle-os/sed",
      packageDirectory: "sed",
      sourceRoot: sedDir,
      packedRoot: sedPacked,
      manifest: sedManifest,
      artifacts: sedArtifacts,
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    })
    const sedUpstreamPayloads = await ensurePinnedUpstreamPayloads(
      repository,
      commit,
      "packages/sed",
      [],
      { download: false },
    )
    const sedOutDir = resolve(scratch, "sed-dir-symlink-out")
    const sedReceipt = buildCorrespondingSourceArchive({
      repoRoot: repository,
      packageName: "@waffle-os/sed",
      sourceDirectory: "packages/sed",
      sourceCommit: commit,
      sourceTree: sedTree,
      packedRoot: sedPacked,
      manifest: sedManifest,
      spdx: sedSpdx,
      artifacts: sedArtifacts,
      destinationDir: sedOutDir,
      assetBase: "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99",
      upstreamPayloads: sedUpstreamPayloads,
    })
    const sedArchive = resolve(sedOutDir, sedReceipt.filename)
    const { files, symlinks } = readDeterministicTarGzEntries(
      readFileSync(sedArchive),
      "prepared-dir-symlink",
    )
    const manifest = JSON.parse(
      files.get("source-manifest.json")!.toString("utf8"),
    ) as CorrespondingSourceManifest
    const localCrate = manifest.spdx.components.find(
      (item) =>
        item.role === "cargo-dependency" &&
        item.licenseTexts.some((text) => text.path.startsWith("packages/")),
    )!
    const licenseBody = Buffer.from("Prepared crate MIT license text\n", "utf8")
    const licenseSha = sha256(licenseBody)
    const preparedTar = createDeterministicTarGz([
      { path: "..vendor/real-docs/LICENSE", bytes: licenseBody, mode: 0o644 },
      {
        path: "..vendor/docs-link",
        bytes: Buffer.alloc(0),
        mode: 0o777,
        linkname: "real-docs",
      },
    ])
    const preparedPath = "prepared/packages/sed/..vendor.tar.gz"
    const refPath = "packages/sed/..vendor/docs-link/LICENSE"

    const buildWithRefSha = (refSha: string) => {
      const nextSpdx: CorrespondingSourceManifest["spdx"] = {
        ...manifest.spdx,
        components: manifest.spdx.components.map((item) =>
          item.role === "cargo-dependency" && item.name === localCrate.name
            ? { ...item, licenseTexts: [{ path: refPath, sha256: refSha }] }
            : item,
        ),
      }
      const nextManifest: CorrespondingSourceManifest = {
        ...manifest,
        spdx: nextSpdx,
        preparedArchives: (manifest.preparedArchives ?? []).concat([
          { path: preparedPath, bytes: preparedTar.length, sha256: sha256(preparedTar) },
        ]),
      }
      const nextManifestBytes = Buffer.from(`${JSON.stringify(nextManifest, null, 2)}\n`, "utf8")
      const entries: TarEntry[] = Array.from(files, ([path, bytes]) => ({
        path,
        bytes: path === "source-manifest.json" ? nextManifestBytes : bytes,
        mode: 0o644,
      }))
        .concat([{ path: preparedPath, bytes: preparedTar, mode: 0o644 }])
        .concat(
          Array.from(symlinks, ([path, linkname]) => ({
            path,
            bytes: Buffer.alloc(0),
            mode: 0o777,
            linkname,
          })),
        )
      const rebuilt = createDeterministicTarGz(entries)
      const nextSha = sha256(rebuilt)
      const nextFilename = sourceArchiveFilename("@waffle-os/sed", nextSha)
      const nextReceipt: CorrespondingSourceReceipt = {
        ...sedReceipt,
        filename: nextFilename,
        url: sedReceipt.url.replace(sedReceipt.filename, nextFilename),
        bytes: rebuilt.length,
        sha256: nextSha,
        manifestSha256: sha256(nextManifestBytes),
      }
      return { rebuilt, nextReceipt, nextSpdx }
    }

    const valid = buildWithRefSha(licenseSha)
    verifyCorrespondingSourceBytes(
      valid.rebuilt,
      "@waffle-os/sed",
      valid.nextReceipt,
      sedArtifacts,
      valid.nextSpdx,
    )

    const mismatched = buildWithRefSha("0".repeat(64))
    expect(() =>
      verifyCorrespondingSourceBytes(
        mismatched.rebuilt,
        "@waffle-os/sed",
        mismatched.nextReceipt,
        sedArtifacts,
        mismatched.nextSpdx,
      ),
    ).toThrow(
      /corresponding source .* license hash differs: packages\/sed\/\.\.vendor\/docs-link\/LICENSE/,
    )
  }, 60_000)

  test("cold offline reconstruction rebuilds a real libc-linked C guest byte-for-byte with network disabled", async () => {
    const sdkPath =
      process.env.WASI_SDK_PATH ??
      (existsSync("/work/cache/wasi-sdk-34.0-x86_64-linux/VERSION")
        ? "/work/cache/wasi-sdk-34.0-x86_64-linux"
        : "")
    expect(existsSync(resolve(sdkPath, "bin/clang"))).toBe(true)

    const commit = git(repository, ["rev-parse", "HEAD"])
    const payloads = await ensurePinnedUpstreamPayloads(repository, commit, "packages/sed", [], {
      download: false,
    })
    const pin = readWasiLibcPin(resolve(repository, "packages/waffle"))
    const sysrootPayload = payloads.find(
      (item) => item.expectedSha256 === pin.sysroots["wasm32-wasip1"].sha256,
    )
    expect(sysrootPayload).toBeDefined()

    // Build the reference C guest against the pinned prebuilt sysroot.
    const refWork = resolve(scratch, "c-guest-ref")
    const refSysroot = resolve(refWork, "sysroot")
    const refScratch = resolve(refWork, "scratch")
    mkdirSync(refScratch, { recursive: true })
    execFileSync(
      "bash",
      [resolve(repository, "packages/waffle/scripts/build-wasi-libc.sh"), refSysroot],
      {
        cwd: repository,
        env: {
          ...process.env,
          WASI_SDK_PATH: sdkPath,
          WASI_LIBC_SCRATCH_ROOT: refScratch,
          WAFFLE_WASI_LIBC_ARCHIVE: sysrootPayload!.path,
          CI_RELEASE_CACHE: "",
          GITHUB_ACTIONS: "true",
          GITHUB_TOKEN: "",
        },
        stdio: "pipe",
      },
    )
    const guestSource = readFileSync(
      resolve(repository, "packages/waffle/tests/fixtures/command-cwd-guest.c"),
      "utf8",
    )
    const compileGuest = (sourceFile: string, sysrootDir: string, outWasm: string) => {
      execFileSync(
        resolve(sdkPath, "bin/clang"),
        [
          "--target=wasm32-wasip1",
          `--sysroot=${sysrootDir}`,
          "-Oz",
          `-ffile-prefix-map=${resolve(sourceFile, "..")}=/guest`,
          `-ffile-prefix-map=${sysrootDir}=/sysroot`,
          "-Wl,--build-id=none",
          sourceFile,
          resolve(sysrootDir, "lib/wasm32-wasip1/waffle-command-cwd.o"),
          "-o",
          outWasm,
        ],
        {
          env: { ...process.env, SOURCE_DATE_EPOCH: "0", LC_ALL: "C", TZ: "UTC" },
          stdio: "pipe",
        },
      )
    }
    const refC = resolve(refWork, "guest.c")
    const refWasmPath = resolve(refWork, "guest.wasm")
    writeFileSync(refC, guestSource)
    compileGuest(refC, refSysroot, refWasmPath)
    const refWasmBytes = readFileSync(refWasmPath)

    // Create a self-contained git repo with the real Waffle pin/installer + this C guest.
    const repo = resolve(scratch, "c-guest-repo")
    const pkgDir = resolve(repo, "packages/c-guest")
    mkdirSync(resolve(pkgDir, "src"), { recursive: true })
    mkdirSync(resolve(pkgDir, "dist"), { recursive: true })
    for (const rel of wasmBuildToolsAt(repository).concat(["packages/waffle/LICENSE"])) {
      mkdirSync(resolve(repo, rel, ".."), { recursive: true })
      cpSync(resolve(repository, rel), resolve(repo, rel), { dereference: true })
    }
    cpSync(resolve(repository, "packages/coreutils/LICENSE"), resolve(pkgDir, "LICENSE"))
    writeFileSync(resolve(pkgDir, "src/guest.c"), guestSource)
    const pkgManifest = {
      name: "@waffle-os/c-guest-fixture",
      version: "0.0.0",
      private: true,
      license: "MIT",
    }
    writeFileSync(resolve(pkgDir, "package.json"), `${JSON.stringify(pkgManifest, null, 2)}\n`)
    writeFileSync(resolve(repo, "package.json"), '{"name":"fixture","private":true}\n')
    git(repo, ["init", "-q"])
    git(repo, ["add", "."])
    git(repo, [
      "-c",
      "user.name=Waffle Test",
      "-c",
      "user.email=test@waffle.invalid",
      "commit",
      "-qm",
      "c-guest fixture",
    ])
    const fixtureCommit = git(repo, ["rev-parse", "HEAD"])
    const fixtureTree = git(repo, ["rev-parse", "HEAD:packages/c-guest"])

    const packed = resolve(scratch, "c-guest-packed")
    mkdirSync(resolve(packed, "dist"), { recursive: true })
    cpSync(resolve(pkgDir, "LICENSE"), resolve(packed, "LICENSE"))
    writeFileSync(resolve(packed, "dist/guest.wasm"), refWasmBytes)
    writeFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"), wasiLibcNotices())
    const noticeBytes = readFileSync(resolve(packed, "dist/THIRD_PARTY_NOTICES.txt"))
    const artifacts = [
      { path: "dist/guest.wasm", bytes: refWasmBytes.length, sha256: sha256(refWasmBytes) },
      {
        path: "dist/THIRD_PARTY_NOTICES.txt",
        bytes: noticeBytes.length,
        sha256: sha256(noticeBytes),
      },
    ]
    const spdx = collectPackageSpdxClosure({
      repoRoot: repo,
      packageName: "@waffle-os/c-guest-fixture",
      packageDirectory: "c-guest",
      sourceRoot: pkgDir,
      packedRoot: packed,
      manifest: pkgManifest,
      artifacts,
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    })
    const outDir = resolve(scratch, "c-guest-archive-out")
    const receipt = buildCorrespondingSourceArchive({
      repoRoot: repo,
      packageName: "@waffle-os/c-guest-fixture",
      sourceDirectory: "packages/c-guest",
      sourceCommit: fixtureCommit,
      sourceTree: fixtureTree,
      packedRoot: packed,
      manifest: pkgManifest,
      spdx,
      artifacts,
      destinationDir: outDir,
      assetBase: "https://github.com/waffle-computer/kernel/releases/download/programs-v0.0.99",
      upstreamPayloads: payloads,
    })
    const archivePath = resolve(outDir, receipt.filename)

    // Cold offline reconstruction with empty caches and network disabled.
    reconstructFromSourceArchive(
      archivePath,
      "@waffle-os/c-guest-fixture",
      receipt,
      artifacts,
      (extractedRoot, _manifest, ctx) => {
        expect(ctx.wasiLibcArchive).toBeDefined()
        const coldSysroot = resolve(extractedRoot, "cold-sysroot")
        const coldScratch = resolve(extractedRoot, "cold-scratch")
        const coldDist = resolve(extractedRoot, "cold-dist")
        mkdirSync(coldScratch, { recursive: true })
        mkdirSync(coldDist, { recursive: true })
        const extractedRepo = resolve(extractedRoot, "repo")
        execFileSync(
          "bash",
          [resolve(extractedRepo, "packages/waffle/scripts/build-wasi-libc.sh"), coldSysroot],
          {
            cwd: extractedRepo,
            env: {
              ...process.env,
              WASI_SDK_PATH: sdkPath,
              WASI_LIBC_SCRATCH_ROOT: coldScratch,
              WAFFLE_WASI_LIBC_ARCHIVE: ctx.wasiLibcArchive!,
              CI_RELEASE_CACHE: "",
              GITHUB_ACTIONS: "true",
              GITHUB_TOKEN: "",
            },
            stdio: "pipe",
          },
        )
        const rebuiltWasm = resolve(coldDist, "guest.wasm")
        compileGuest(
          resolve(extractedRepo, "packages/c-guest/src/guest.c"),
          coldSysroot,
          rebuiltWasm,
        )
        return {
          "dist/guest.wasm": readFileSync(rebuiltWasm),
          "dist/THIRD_PARTY_NOTICES.txt": Buffer.from(wasiLibcNotices()),
        }
      },
    )
  }, 60_000)
  test("a preparing family's archive carries the wafflify step, its runtime source and the CLI's vendored crates", async () => {
    const commit = git(repository, ["rev-parse", "HEAD"])
    const payloads = await ensurePinnedUpstreamPayloads(repository, commit, "packages/sed", [], {
      download: false,
    })
    const readTree = (path: string) => {
      const full = resolve(repository, path)
      return existsSync(full) && statSync(full).isFile() ? readFileSync(full) : undefined
    }
    const inputs = preparingStepInputs(readTree)
    const crateFiles = git(repository, ["ls-files", "--"].concat(inputs.members)).split("\n")

    // A self-contained repository whose family build imports the step and ships one prepared guest.
    const repo = resolve(scratch, "preparing-repo")
    const pkgDir = resolve(repo, "packages/prep-guest")
    const copied = wasmBuildToolsAt(repository).concat(
      ["packages/waffle/LICENSE", "rust-toolchain.toml"],
      inputs.files,
      inputs.workspace,
      crateFiles,
    )
    for (const rel of new Set(copied)) {
      mkdirSync(resolve(repo, rel, ".."), { recursive: true })
      cpSync(resolve(repository, rel), resolve(repo, rel), { dereference: true })
    }
    mkdirSync(resolve(pkgDir, "scripts"), { recursive: true })
    mkdirSync(resolve(pkgDir, "src"), { recursive: true })
    cpSync(resolve(repository, "packages/coreutils/LICENSE"), resolve(pkgDir, "LICENSE"))
    writeFileSync(
      resolve(pkgDir, "scripts/prepare.ts"),
      'export { preparedReference } from "../../../tools/program-preparation.ts";\n' +
        'export { wafflifyPreparation } from "../../../tools/program-wafflify.ts";\n',
    )
    writeFileSync(resolve(pkgDir, "src/guest.wasm"), cappedWasiFixture)
    const pkgManifest = {
      name: "@waffle-os/prep-guest-fixture",
      version: "0.0.0",
      private: true,
      license: "MIT",
    }
    writeFileSync(resolve(pkgDir, "package.json"), `${JSON.stringify(pkgManifest, null, 2)}\n`)
    writeFileSync(resolve(repo, "package.json"), '{"name":"fixture","private":true}\n')
    git(repo, ["init", "-q"])
    git(repo, ["add", "."])
    git(repo, [
      "-c",
      "user.name=Waffle Test",
      "-c",
      "user.email=test@waffle.invalid",
      "commit",
      "-qm",
      "preparing fixture",
    ])

    const step = wafflifyPreparation.prepare(cappedWasiFixture)
    const packed = resolve(scratch, "preparing-packed")
    mkdirSync(resolve(packed, "dist"), { recursive: true })
    cpSync(resolve(pkgDir, "LICENSE"), resolve(packed, "LICENSE"))
    const outputs: Record<string, Uint8Array> = {
      "dist/guest.wasm": step.bytes,
      "dist/guest-prepared.ts": Buffer.from(preparedReference("guest", step.operation.receipt)),
      "dist/THIRD_PARTY_NOTICES.txt": Buffer.from(wasiLibcNotices()),
    }
    for (const [path, bytes] of Object.entries(outputs)) writeFileSync(resolve(packed, path), bytes)
    const artifacts = Object.entries(outputs).map(([path, bytes]) => ({
      path,
      bytes: bytes.length,
      sha256: sha256(bytes),
    }))
    const spdx = collectPackageSpdxClosure({
      repoRoot: repo,
      packageName: pkgManifest.name,
      packageDirectory: "prep-guest",
      sourceRoot: pkgDir,
      packedRoot: packed,
      manifest: pkgManifest,
      artifacts,
      inBaseClosure: true,
      allowCopyleftFamilies: new Set(),
    })
    const outDir = resolve(scratch, "preparing-archive-out")
    const receipt = buildCorrespondingSourceArchive({
      repoRoot: repo,
      packageName: pkgManifest.name,
      sourceDirectory: "packages/prep-guest",
      sourceCommit: git(repo, ["rev-parse", "HEAD"]),
      sourceTree: git(repo, ["rev-parse", "HEAD:packages/prep-guest"]),
      packedRoot: packed,
      manifest: pkgManifest,
      spdx,
      artifacts,
      destinationDir: outDir,
      assetBase: "https://github.com/ShaulLavo/waffle/releases/download/programs-v0.0.99",
      upstreamPayloads: payloads,
    })
    const archivePath = resolve(outDir, receipt.filename)
    const entries = readDeterministicTarGz(readFileSync(archivePath))
    const manifest = JSON.parse(
      entries.get("source-manifest.json")!.toString("utf8"),
    ) as CorrespondingSourceManifest
    const inputPaths = new Set(manifest.buildInputs.map((item) => item.path))
    for (const path of inputs.files.concat(inputs.workspace, ["crates/wafflify-cli/src/main.rs"]))
      expect(inputPaths.has(path), path).toBe(true)
    expect(manifest.cargoVendorConfig).not.toBeNull()
    expect(
      manifest.dependencyArchives.some(
        (item) => item.ecosystem === "cargo" && item.name === "wasmparser",
      ),
    ).toBe(true)
    // The CLI is a build tool: its crates never join the program's license closure.
    expect(spdx.components.some((item) => item.name === "wasmparser")).toBe(false)

    // Each preparing input is required: an archive without it fails even when resealed.
    const verifyWithout = (path: string) => {
      const forged = readDeterministicTarGz(readFileSync(archivePath))
      forged.delete(`repo/${path}`)
      const { outer, receipt: forgedReceipt } = resealSourceArchive(
        forged,
        {
          ...manifest,
          buildInputs: manifest.buildInputs.filter((item) => item.path !== path),
          lockedDependencies: {
            ...manifest.lockedDependencies,
            cargoLocks: manifest.lockedDependencies.cargoLocks.filter((item) => item.path !== path),
          },
        },
        receipt,
      )
      return () =>
        verifyCorrespondingSourceBytes(outer, pkgManifest.name, forgedReceipt, artifacts, spdx)
    }
    expect(verifyWithout("tools/program-wafflify.ts")).toThrow(/missing the preparing step/)
    expect(verifyWithout("tools/program-preparation.ts")).toThrow("tools/program-preparation.ts")
    for (const path of [
      "tools/runtime-source.ts",
      "packages/waffle/memory/declarations.ts",
      "crates/Cargo.lock",
      "crates/wafflify-cli/Cargo.toml",
    ])
      expect(verifyWithout(path)).toThrow(`missing preparing-step input ${path}`)
    const wasmparser = manifest.dependencyArchives.find((item) => item.name === "wasmparser")!
    const withoutCrate = readDeterministicTarGz(readFileSync(archivePath))
    withoutCrate.delete(wasmparser.path)
    const crateForgery = resealSourceArchive(
      withoutCrate,
      {
        ...manifest,
        dependencyArchives: manifest.dependencyArchives.filter((item) => item !== wasmparser),
      },
      receipt,
    )
    expect(() =>
      verifyCorrespondingSourceBytes(
        crateForgery.outer,
        pkgManifest.name,
        crateForgery.receipt,
        artifacts,
        spdx,
      ),
    ).toThrow(/missing lockfile Cargo crate source wasmparser@.* from crates\/Cargo\.lock/)

    // Build the CLI from the archive alone, offline with an empty CARGO_HOME, and reproduce the
    // processed bytes and receipt module with the archived step under Node. Like the other
    // offline rebuilds, it runs only when asked.
    if (process.env.WAFFLE_VERIFY_OFFLINE_REBUILDS !== "1") return
    reconstructFromSourceArchive(
      archivePath,
      pkgManifest.name,
      receipt,
      artifacts,
      (extractedRoot, _manifest, ctx) => {
        const cargoHome = resolve(extractedRoot, "empty-cargo-home")
        const target = resolve(extractedRoot, "cli-target")
        mkdirSync(cargoHome, { recursive: true })
        execFileSync(
          "cargo",
          ["build", "--offline", "--locked", "--release", "-p", "wafflify-cli"],
          {
            cwd: resolve(ctx.repoRoot, "crates"),
            env: { ...process.env, CARGO_HOME: cargoHome, CARGO_TARGET_DIR: target },
            stdio: "pipe",
            timeout: 600_000,
          },
        )
        const pkg = resolve(ctx.repoRoot, "packages/prep-guest")
        const script = `
          import { readFileSync, writeFileSync } from "node:fs";
          const { preparedReference, wafflifyPreparation } = await import(${JSON.stringify(
            pathToFileURL(resolve(pkg, "scripts/prepare.ts")).href,
          )});
          const step = wafflifyPreparation.prepare(readFileSync("src/guest.wasm"));
          writeFileSync("guest.wasm", step.bytes);
          writeFileSync("guest-prepared.ts", preparedReference("guest", step.operation.receipt));
        `
        execFileSync("node", ["--input-type=module", "--eval", script], {
          cwd: pkg,
          env: { ...process.env, WAFFLIFY_EXECUTABLE: resolve(target, "release/wafflify") },
          stdio: "pipe",
        })
        return {
          "dist/guest.wasm": readFileSync(resolve(pkg, "guest.wasm")),
          "dist/guest-prepared.ts": readFileSync(resolve(pkg, "guest-prepared.ts")),
          "dist/THIRD_PARTY_NOTICES.txt": Buffer.from(wasiLibcNotices()),
        }
      },
    )
  }, 900_000)
})

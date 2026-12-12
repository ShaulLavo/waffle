import runtimeManifest from "../packages/waffle/package.json" with { type: "json" }
import {
  preparedFixture as makePreparedFixture,
  prepareRuntimeFixture,
} from "./program-release-fixtures.ts"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { relative, resolve } from "node:path"
import {
  assertGuestsReached,
  auditPackedImports,
  buildRelease,
  loadWorkspace,
  releaseAssetBase,
  staticAssetBase,
  releaseOrder,
  rewriteManifest,
  runtimeReleaseUrl,
  serve,
  type ReleaseManifest,
  type ReleaseOptions,
} from "./program-release.ts"
import { npmProgramReceipt, packPrograms } from "./publish-programs-npm.ts"
import { verifyCorrespondingSourceArchive } from "../tools/program-source-archive.ts"

import { parseHostInterface } from "../packages/waffle/tooling/host-interface.ts"

const hostInterface = parseHostInterface(1, "fixture")
const repository = resolve(import.meta.dirname, "..")
const runtimeHostInterface = parseHostInterface(
  runtimeManifest.waffleHostInterface,
  "runtime fixture",
)
const runtimeVersion: unknown = runtimeManifest.version
if (typeof runtimeVersion !== "string") throw new Error("Runtime fixture needs a package version")
const runtimeUrl = runtimeReleaseUrl(runtimeVersion)
let runtimeSha256 = ""
let runtimeArchive = ""
const baseFamilies = ["coreutils", "findutils", "grep", "sed", "ripgrep", "base"]

/** Raw guests the family's committed artifact recipe admits, sorted. */
function recipeGuests(family: string): string[] {
  const recipe = JSON.parse(
    readFileSync(resolve(repository, "packages", family, "package-artifacts.json"), "utf8"),
  )
  const guests = (recipe.files as string[]).filter((file) => file.endsWith(".wasm"))
  guests.sort()
  return guests
}
const baseGuestCount = baseFamilies.flatMap(recipeGuests).length
const tag = "programs-v0.0.92"
const assetBase = `https://github.com/waffle-computer/kernel/releases/download/${tag}`
const staticOrigin = "https://packages.waffleos.dev/v1/program-releases"

let scratch = ""

beforeAll(async () => {
  mkdirSync(resolve(repository, ".build"), { recursive: true })
  scratch = mkdtempSync(resolve(repository, ".build/program-release-"))
  const fixture = await prepareRuntimeFixture(scratch)
  runtimeArchive = fixture.archive
  runtimeSha256 = fixture.sha256
}, 60_000)

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
}, 60_000)

function git(root: string, args: string[]) {
  return execFileSync("git", ["-C", root].concat(args), { encoding: "utf8" }).trim()
}

function preparedFixture(name: string) {
  return makePreparedFixture(scratch, name)
}

function runtimeTarball() {
  return runtimeArchive
}

function sha256(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function packedGuests(item: ReleaseManifest["packages"][number]) {
  const guests = item.artifacts.filter((file) => file.path.endsWith(".wasm"))
  return guests.map((file) => `node_modules/${item.name}/${file.path}`)
}

function rawArtifacts(item: ReleaseManifest["packages"][number]) {
  return item.artifacts
    .filter((artifact) => artifact.path.endsWith(".wasm"))
    .map((artifact) => ({ item, artifact }))
}

function packedManifest(archive: string) {
  return JSON.parse(
    execFileSync("tar", ["-xzOf", archive, "package/package.json"], { encoding: "utf8" }),
  )
}

describe("base closure", () => {
  let root = ""
  let out = ""
  let named = ""
  let manifest: ReleaseManifest
  let retained = ""
  let receipt: ReturnType<typeof packPrograms>

  beforeAll(async () => {
    named = resolve(scratch, "closure-named")
    mkdirSync(named)
    const previous = process.env.WAFFLE_NAMED_PROGRAMS_DIR
    process.env.WAFFLE_NAMED_PROGRAMS_DIR = named
    try {
      root = preparedFixture("closure")
    } finally {
      if (previous === undefined) delete process.env.WAFFLE_NAMED_PROGRAMS_DIR
      else process.env.WAFFLE_NAMED_PROGRAMS_DIR = previous
    }
    git(root, ["tag", tag])
    out = resolve(scratch, "closure-out")
    manifest = await buildRelease({
      root,
      tag,
      version: "0.0.92",
      runtime: { url: runtimeUrl, sha256: runtimeSha256, tarball: await runtimeTarball() },
      families: ["base"],
      namedProgramsDirectory: named,
      out,
    })
    retained = resolve(out, "npm")
    receipt = packPrograms(resolve(out, "assets"), retained)
  }, 180_000)

  test("runtime fixture packaging preserves its explicit metadata-only network bytes", () => {
    const network = execFileSync("tar", [
      "-xzOf",
      runtimeArchive,
      "package/browser/net/network.wasm",
    ])
    expect(network).toEqual(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]))
  })

  test("orders dependencies before base and records every asset", () => {
    expect(readdirSync(named)).toHaveLength(baseGuestCount)
    expect(manifest.operation).toBe("release")
    expect(manifest.installCheck.runtimeRoots).toBe(1)
    expect(manifest.order.at(-1)).toBe("@waffle-os/base")
    expect(manifest.order.toSorted()).toEqual([
      "@waffle-os/base",
      "@waffle-os/coreutils",
      "@waffle-os/findutils",
      "@waffle-os/grep",
      "@waffle-os/ripgrep",
      "@waffle-os/sed",
    ])
    expect(manifest.schema).toBe("waffle-program-release/3")
    expect(manifest.licenseGate).toEqual({
      schema: "waffle-license-gate/1",
      baseStrictPermissive: true,
      allowCopyleftFamilies: [],
      verified: true,
    })
    expect(manifest.runtime).toMatchObject({
      version: runtimeVersion,
      waffleHostInterface: runtimeHostInterface,
      url: runtimeUrl,
      sha256: runtimeSha256,
    })
    const sums = readFileSync(resolve(out, "assets/SHA256SUMS"), "utf8")
    const sourceSums = readFileSync(resolve(out, "assets/SOURCE-SHA256SUMS"), "utf8")
    for (const item of manifest.packages) {
      const archive = resolve(out, "assets", item.filename)
      expect(item.url).toBe(`${assetBase}/${item.filename}`)
      expect(sha256(archive)).toBe(item.sha256)
      expect(sums).toContain(`${item.sha256}  ${item.filename}\n`)
      expect(item.sourceTree).toBe(git(root, ["rev-parse", `HEAD:${item.sourceDirectory}`]))
      expect(item.spdx.policy).toBe("permissive")
      expect(item.spdx.category).toBe("permissive")
      expect(item.spdx.inBaseClosure).toBe(true)
      expect(item.spdx.selectedBranches).not.toContain("GPL-2.0-only")
      expect(item.correspondingSource.url).toBe(`${assetBase}/${item.correspondingSource.filename}`)
      expect(sourceSums).toContain(
        `${item.correspondingSource.sha256}  ${item.correspondingSource.filename}\n`,
      )
      verifyCorrespondingSourceArchive(
        resolve(out, "assets", item.correspondingSource.filename),
        item.name,
        item.correspondingSource,
        item.artifacts,
        item.spdx,
      )
    }
    expect(manifest.sourceCommit).toBe(git(root, ["rev-parse", "HEAD"]))
    expect(manifest.dirty).toBe(false)
    expect(manifest.tagState).toBe("tagged")
    expect(manifest.assetBase).toBe(assetBase)
  }, 60_000)

  test("refuses a closure with missing named optimizer evidence before writing a receipt", async () => {
    const empty = resolve(scratch, "empty-names")
    mkdirSync(empty)
    const missingOut = resolve(scratch, "missing-names-out")
    await expect(
      buildRelease({
        root,
        tag,
        version: "0.0.92",
        runtime: { url: runtimeUrl, sha256: runtimeSha256, tarball: runtimeArchive },
        families: ["base"],
        namedProgramsDirectory: empty,
        out: missingOut,
      }),
    ).rejects.toThrow(/missing named program/)
    expect(existsSync(resolve(missingOut, "assets/program-release.json"))).toBe(false)
  }, 60_000)

  test("the base closure retains npm archives and passes durable HTTP source readback", async () => {
    expect(readFileSync(resolve(retained, "SHA256SUMS"), "utf8")).toBe(
      receipt.packages.map(({ sha256, filename }) => `${sha256}  ${filename}\n`).join(""),
    )
    for (const item of receipt.packages) {
      expect(packedManifest(resolve(retained, item.filename)).gitHead).toBe(manifest.sourceCommit)
      expect(item.preStripSymbols).toEqual(
        manifest.packages.find((pkg) => pkg.name === item.name)?.preStripSymbols,
      )
    }
    for (const { item, artifact } of receipt.packages.flatMap(rawArtifacts)) {
      const proof = item.preStripSymbols?.[artifact.path]
      expect(proof?.sha256).toBe(artifact.sha256)
      expect(proof?.namedSha256).toMatch(/^[a-f0-9]{64}$/)
      expect(proof?.nameOffset).toBeGreaterThan(0)
    }
    const publisher = resolve(repository, "scripts/publish-programs-npm.ts")
    const requests: string[] = []
    const server = serve([resolve(out, "assets")], requests)
    try {
      const child = Bun.spawn(
        [
          "bun",
          publisher,
          resolve(out, "assets"),
          "--verify-dir",
          retained,
          "--source-readback-base",
          `http://127.0.0.1:${server.port}`,
        ],
        {
          cwd: repository,
          env: { ...process.env, TMPDIR: scratch },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const exitCode = await child.exited
      expect(exitCode, await new Response(child.stderr).text()).toBe(0)
      expect(existsSync(resolve(retained, npmProgramReceipt))).toBe(true)
      expect(requests).toContain("/SOURCE-SHA256SUMS")
      for (const item of manifest.packages) {
        expect(requests).toContain(`/${item.correspondingSource.filename}`)
      }
    } finally {
      await server.stop(true)
    }
  }, 60_000)

  test("copyleft families require explicit opt-in and base closure refuses copyleft opt-in", async () => {
    const copyleftRoot = makePreparedFixture(scratch, "copyleft-gate", ["diffutils"])
    git(copyleftRoot, ["tag", tag])
    await expect(
      buildRelease({
        root: copyleftRoot,
        tag,
        version: "0.0.92",
        runtime: { url: runtimeUrl, sha256: runtimeSha256, tarball: runtimeArchive },
        families: ["diffutils"],
        out: resolve(scratch, "diffutils-denied"),
      }),
    ).rejects.toThrow(/no permitted SPDX branch.*permissive.*GPL-3\.0-or-later/)
    expect(existsSync(resolve(scratch, "diffutils-denied/assets/program-release.json"))).toBe(false)

    const optedOut = resolve(scratch, "diffutils-opted")
    const optedManifest = await buildRelease({
      root: copyleftRoot,
      tag,
      version: "0.0.92",
      runtime: { url: runtimeUrl, sha256: runtimeSha256, tarball: runtimeArchive },
      families: ["diffutils"],
      allowCopyleftFamilies: ["diffutils"],
      out: optedOut,
    })
    expect(optedManifest.licenseGate.allowCopyleftFamilies).toEqual(["diffutils"])
    expect(optedManifest.packages[0]?.spdx.category).toBe("copyleft")
    expect(optedManifest.packages[0]?.spdx.selectedBranches).toContain("GPL-3.0-or-later")
    expect(optedManifest.packages[0]?.spdx.licenseTexts.map((entry) => entry.path)).toContain(
      "LICENSE.gnu",
    )

    await expect(
      buildRelease({
        root: copyleftRoot,
        tag,
        version: "0.0.92",
        runtime: { url: runtimeUrl, sha256: runtimeSha256, tarball: runtimeArchive },
        families: ["base"],
        allowCopyleftFamilies: ["grep"],
        out: resolve(scratch, "base-copyleft-denied"),
      }),
    ).rejects.toThrow(/Copyleft opt-in is forbidden.*@waffle-os\/base/)
  }, 120_000)

  test("a mismatched existing npm receipt stops the release preflight", () => {
    const publisher = resolve(repository, "scripts/publish-programs-npm.ts")
    const existing = resolve(out, "existing-npm-receipt.json")
    writeFileSync(existing, "{}\n")
    const result = Bun.spawnSync(
      [
        "bun",
        publisher,
        resolve(out, "assets"),
        "--verify-dir",
        retained,
        "--existing-receipt",
        existing,
      ],
      {
        cwd: repository,
        env: { ...process.env, TMPDIR: scratch },
      },
    )
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr.toString()).toContain(`Existing npm receipt differs for ${tag}`)
  }, 60_000)

  test("an interrupted draft cannot resume with different npm receipt bytes", () => {
    const publisher = resolve(repository, "scripts/publish-programs-npm.ts")
    const result = Bun.spawnSync(
      [
        "bun",
        publisher,
        resolve(out, "assets"),
        "--verify-dir",
        retained,
        "--existing-receipt-sha256",
        "0".repeat(64),
      ],
      { cwd: repository, env: { ...process.env, TMPDIR: scratch } },
    )
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr.toString()).toContain(`Draft receipt SHA-256 differs for ${tag}`)
  }, 60_000)

  test("records both compressed companions for every raw Wasm artifact", () => {
    const raw = manifest.packages.flatMap(rawArtifacts)
    expect(raw).toHaveLength(baseGuestCount)
    for (const { item, artifact } of raw) {
      const gzip = item.artifacts.find((candidate) => candidate.path === `${artifact.path}.gz`)
      const brotli = item.artifacts.find((candidate) => candidate.path === `${artifact.path}.br`)
      expect(gzip).toBeDefined()
      expect(brotli).toBeDefined()
      if (!gzip || !brotli) continue
      expect(gzip.bytes).toBeGreaterThan(0)
      expect(brotli.bytes).toBeGreaterThan(0)
      expect(new Set([artifact.sha256, gzip.sha256, brotli.sha256]).size).toBe(3)
    }
    const base = manifest.packages.find((item) => item.name === "@waffle-os/base")
    expect(
      base?.artifacts.filter((artifact) => /\.wasm(?:\.gz|\.br)?$/.test(artifact.path)),
    ).toEqual([])
  })

  test("packed manifests name only immutable asset URLs, never workspace or 0.0.0", () => {
    const urls = new Map(manifest.packages.map((item) => [item.name, item.url]))
    for (const item of manifest.packages) {
      const packed = packedManifest(resolve(out, "assets", item.filename))
      expect(packed.version).toBe("0.0.92")
      expect(packed.devDependencies).toBeUndefined()
      expect(packed.scripts).toBeUndefined()
      const text = JSON.stringify([packed.dependencies, packed.peerDependencies])
      expect(text).not.toContain("workspace:")
      expect(text).not.toContain("0.0.0")
      for (const [name, spec] of Object.entries({
        ...packed.dependencies,
        ...packed.peerDependencies,
      })) {
        expect(spec).toBe(name === "@waffle-os/runtime" ? "*" : urls.get(name))
      }
    }
    const base = packedManifest(resolve(out, "assets", "waffle-os-base-0.0.92.tgz"))
    expect(base.waffleHostInterface).toBe(runtimeHostInterface)
    expect(base.peerDependencies).toEqual({ "@waffle-os/runtime": "*" })
    expect(Object.keys(base.dependencies).toSorted()).toEqual([
      "@waffle-os/coreutils",
      "@waffle-os/findutils",
      "@waffle-os/grep",
      "@waffle-os/ripgrep",
      "@waffle-os/sed",
    ])
  }, 60_000)

  test("real Bun install fetched every asset from the local server and reached every guest", () => {
    const check = manifest.installCheck
    expect(check.registry).toBe("none")
    const served = new Set(check.requests)
    for (const item of manifest.packages) expect(served.has(`/${item.filename}`)).toBe(true)
    expect(served.has(`/runtime-${runtimeVersion}.tgz`)).toBe(true)
    expect(check.imports).toContain("@waffle-os/base")
    const wasm = manifest.packages.flatMap(packedGuests)
    expect(wasm).toHaveLength(baseGuestCount)
    const reached = new Set(check.wasm.map((item) => item.path))
    for (const path of wasm) expect(reached.has(path)).toBe(true)
    const guests = new Map(manifest.packages.map((item) => [item.name, item.guests]))
    const coreutilsGuests = recipeGuests("coreutils")
    expect(guests.get("@waffle-os/coreutils")?.descriptor).toEqual(coreutilsGuests)
    const coreutils = manifest.packages.find((item) => item.name === "@waffle-os/coreutils")
    if (!coreutils) throw new Error("coreutils is missing from the release")
    const packedPaths = coreutils.artifacts
      .filter((file) => file.path.endsWith(".wasm"))
      .map((file) => file.path)
    packedPaths.sort()
    expect(packedPaths).toEqual(coreutilsGuests)
    const echo = coreutils.artifacts.find((file) => file.path === "dist/echo.wasm")
    if (!echo) throw new Error("echo is missing from admitted coreutils assets")
    expect(check.wasm).toContainEqual({
      specifier: "@waffle-os/coreutils",
      path: "node_modules/@waffle-os/coreutils/dist/echo.wasm",
      sha256: echo.sha256,
    })
    expect(guests.get("@waffle-os/base")).toEqual({ descriptor: [], staticReference: [] })
  })

  test("echo's symbol sidecar is an admitted artifact behind its own opt-in subpath", () => {
    const coreutils = manifest.packages.find((item) => item.name === "@waffle-os/coreutils")
    if (!coreutils) throw new Error("coreutils is missing from the release")
    const symbolArtifacts = coreutils.artifacts.filter((file) => file.path.includes("-symbols."))
    expect(symbolArtifacts.map((file) => file.path)).toEqual([
      "dist/echo-symbols.json",
      "dist/echo-symbols.ts",
    ])
    const archive = resolve(out, "assets", coreutils.filename)
    const packed = (path: string) => execFileSync("tar", ["-xzOf", archive, `package/${path}`])
    const receipt = JSON.parse(packed("dist/echo-program.json").toString())
    const sidecar = packed("dist/echo-symbols.json")
    expect(receipt.symbols.output).toEqual({
      bytes: sidecar.length,
      sha256: createHash("sha256").update(sidecar).digest("hex"),
    })
    expect(symbolArtifacts[0]?.sha256).toBe(receipt.symbols.output.sha256)
    expect(packed("dist/echo-symbols.ts").toString()).toContain(receipt.symbols.output.sha256)
    expect(manifest.installCheck.imports).toContain("@waffle-os/coreutils/symbols/echo")
    expect(manifest.installCheck.wasm.map((guest) => guest.path)).not.toContain(
      "node_modules/@waffle-os/coreutils/dist/echo-symbols.json",
    )
    const plain = JSON.parse(packed("dist/ls-program.json").toString())
    expect(plain.symbols).toBeUndefined()
  }, 60_000)

  test("a symlinked output directory still proves guest containment in the real install", async () => {
    const linkedRoot = preparedFixture("symlink-output")
    const target = resolve(scratch, "actual-output")
    mkdirSync(target)
    const link = resolve(scratch, "linked-output")
    symlinkSync(target, link)
    const receipt = await buildRelease({
      ...(await fixtureOptions(linkedRoot, "unused-output")),
      out: link,
    })
    expect(new Set(receipt.installCheck.wasm.map((guest) => guest.path)).size).toBe(baseGuestCount)
    for (const guest of receipt.installCheck.wasm)
      expect(guest.path.startsWith("node_modules/")).toBe(true)
  }, 60_000)

  test("a static asset origin moves every family edge and source URL before packing", async () => {
    const originRoot = preparedFixture("static-origin")
    const staticBase = `${staticOrigin}/${tag}`
    const receipt = await buildRelease({
      ...(await fixtureOptions(originRoot, "static-origin")),
      assetOrigin: `${staticOrigin}/`,
    })
    expect(receipt.assetBase).toBe(staticBase)
    const assets = resolve(scratch, "static-origin-out/assets")
    for (const item of receipt.packages) {
      expect(item.url).toBe(`${staticBase}/${item.filename}`)
      expect(item.correspondingSource.url).toBe(
        `${staticBase}/${item.correspondingSource.filename}`,
      )
      const packed = JSON.stringify(packedManifest(resolve(assets, item.filename)))
      expect(packed).not.toContain("/releases/download/")
    }
    const urls = new Map(receipt.packages.map((item) => [item.name, item.url]))
    const written = JSON.parse(readFileSync(resolve(assets, "program-release.json"), "utf8"))
    expect(written).toEqual(JSON.parse(JSON.stringify(receipt)))
    let edges = 0
    for (const item of receipt.packages) {
      const packed = packedManifest(resolve(assets, item.filename))
      for (const [name, url] of Object.entries(item.closureDependencies)) {
        expect(urls.get(name)).toBe(url)
        expect(packed.dependencies[name]).toBe(url)
        edges += 1
      }
    }
    expect(edges).toBe(5)
  }, 60_000)

  test("never mutates the source checkout", () => {
    expect(git(root, ["status", "--porcelain"])).toBe("")
    const source = JSON.parse(readFileSync(resolve(root, "packages/base/package.json"), "utf8"))
    expect(source.version).toBe("0.0.0")
    expect(source.dependencies["@waffle-os/coreutils"]).toBe("workspace:*")
  })
})

describe("refusals", () => {
  const workspace = new Map([
    [
      "@waffle-os/runtime",
      { name: "@waffle-os/runtime", directory: "waffle", root: "/x/waffle", manifest: {} },
    ],
    ["waffle-a", { name: "waffle-a", directory: "a", root: "/x/a", manifest: {} }],
  ])
  const urls = new Map([["@waffle-os/runtime", runtimeUrl]])

  test("the release CLI selects base when --families is omitted", () => {
    const root = preparedFixture("default-family")
    const args = releaseCliArgs(root, resolve(scratch, "default-family-out"))
    // Only selecting base itself trips this check. Require a tag to stop before packing otherwise.
    const result = Bun.spawnSync(args.concat(["--allow-copyleft", "base", "--require-tag"]))
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain("Copyleft opt-in is forbidden for @waffle-os/base")
  }, 60_000)

  test("workspace edge outside the closure", () => {
    const manifest = {
      name: "waffle-b",
      waffleHostInterface: 1,
      peerDependencies: { "@waffle-os/runtime": "*" },
      dependencies: { "waffle-a": "workspace:*" },
    }
    expect(() =>
      rewriteManifest(manifest, "0.0.92", { workspace, urls, runtimeHostInterface: hostInterface }),
    ).toThrow(/outside the release closure/)
  })

  test("unpublished 0.0.0, unknown workspace and local path specs", () => {
    const rewrite = (dependencies: Record<string, string>) =>
      rewriteManifest(
        {
          name: "waffle-b",
          waffleHostInterface: 1,
          peerDependencies: { "@waffle-os/runtime": "*" },
          dependencies,
        },
        "0.0.92",
        {
          workspace,
          urls,
          runtimeHostInterface: hostInterface,
        },
      )
    expect(() => rewrite({ other: "0.0.0" })).toThrow(/unpublished 0\.0\.0/)
    expect(() => rewrite({ other: "workspace:^" })).toThrow(/unresolved workspace edge/)
    expect(() => rewrite({ other: "file:../other" })).toThrow(/local path/)
  })

  test("new releases reject missing and mismatched family metadata", () => {
    const base = {
      name: "waffle-b",
      peerDependencies: { "@waffle-os/runtime": "*" },
    }
    expect(() =>
      rewriteManifest({ ...base, dependencies: { other: "0.0.1" } }, "0.0.92", {
        workspace,
        urls,
        runtimeHostInterface: hostInterface,
      }),
    ).toThrow(/positive safe integer/)
    expect(() =>
      rewriteManifest(
        { ...base, waffleHostInterface: 2, dependencies: { other: "0.0.1" } },
        "0.0.92",
        { workspace, urls, runtimeHostInterface: hostInterface },
      ),
    ).toThrow(/requires waffleHostInterface 2, runtime provides 1/)
  })

  test("peer * on the runtime remains a wildcard placement edge", () => {
    const manifest = {
      name: "waffle-b",
      waffleHostInterface: 1,
      peerDependencies: { "@waffle-os/runtime": "*" },
      devDependencies: { "@waffle-os/runtime": "workspace:*" },
    }
    const result = rewriteManifest(manifest, "0.0.92", {
      workspace,
      urls,
      runtimeHostInterface: hostInterface,
    })
    expect(result.manifest.peerDependencies).toEqual({ "@waffle-os/runtime": "*" })
    expect(result.manifest.devDependencies).toBeUndefined()
    expect(result.stripped).toEqual(["devDependencies"])
  })

  test("missing guests fail admission before packing", async () => {
    const root = preparedFixture("missing-guest")
    rmSync(resolve(root, "packages/grep/dist/grep.wasm"))
    const release = buildRelease({
      root,
      tag,
      version: "0.0.92",
      runtime: { url: runtimeUrl, sha256: runtimeSha256, tarball: await runtimeTarball() },
      families: ["base"],
      out: resolve(scratch, "missing-guest-out"),
    })
    await expect(release).rejects.toThrow(/grep\.wasm|ENOENT/)
  }, 60_000)

  test("a zero-artifact family cannot ship an ignored symbol file", async () => {
    const root = preparedFixture("zero-artifact-symbols")
    writeFileSync(resolve(root, ".git/info/exclude"), "stale-symbols.json.gz\n")
    writeFileSync(resolve(root, "packages/base/src/stale-symbols.json.gz"), "{}")
    expect(git(root, ["status", "--porcelain"])).toBe("")
    const release = buildRelease(await fixtureOptions(root, "zero-artifact-symbols"))
    await expect(release).rejects.toThrow(/not declared: src\/stale-symbols\.json\.gz/)
  }, 60_000)

  test("an undeclared symbol sidecar fails admission before packing", async () => {
    const root = preparedFixture("undeclared-symbols")
    const dist = resolve(root, "packages/coreutils/dist")
    const sidecar = readFileSync(resolve(dist, "echo-symbols.json"))
    writeFileSync(resolve(dist, "ls-symbols.json"), sidecar)
    const release = buildRelease(await fixtureOptions(root, "undeclared-symbols"))
    await expect(release).rejects.toThrow(/not declared: dist\/ls-symbols\.json/)
  }, 60_000)

  test("dirty sources and wrong runtime bytes", async () => {
    const root = preparedFixture("dirty")
    writeFileSync(resolve(root, "packages/sed/README.md"), "edited\n")
    const options = {
      root,
      tag,
      version: "0.0.92",
      runtime: { url: runtimeUrl, sha256: runtimeSha256, tarball: await runtimeTarball() },
      families: ["base"],
      out: resolve(scratch, "dirty-out"),
    }
    await expect(buildRelease(options)).rejects.toThrow(/uncommitted changes/)
    git(root, ["checkout", "--", "packages/sed/README.md"])
    writeFileSync(resolve(root, "packages/waffle/scripts/wasi-libc.json"), "{}\n")
    await expect(buildRelease(options)).rejects.toThrow(/uncommitted changes/)
    git(root, ["checkout", "--", "packages/waffle/scripts/wasi-libc.json"])
    const wrong = { ...options, runtime: { ...options.runtime, sha256: "0".repeat(64) } }
    await expect(buildRelease(wrong)).rejects.toThrow(/Runtime asset hash differs/)
  }, 60_000)

  test("cycles and undeclared runtime imports", () => {
    const root = resolve(scratch, "audit")
    mkdirSync(resolve(root, "src"), { recursive: true })
    writeFileSync(
      resolve(root, "src/index.ts"),
      'import { x } from "left-pad";\nexport const y = x;\n',
    )
    const manifest = { name: "waffle-c", exports: { ".": "./src/index.ts" } }
    expect(() => auditPackedImports(root, manifest)).toThrow(/imports undeclared left-pad/)
    expect(() =>
      auditPackedImports(root, { name: "waffle-c", exports: "./src/missing.ts" }),
    ).toThrow(/not packed/)
    // A package-private `#` import resolves through the package's imports map and is audited.
    mkdirSync(resolve(root, "dist"), { recursive: true })
    writeFileSync(
      resolve(root, "src/index.ts"),
      'import { prepared } from "#prepared/x";\nexport const y = prepared;\n',
    )
    const internal = {
      name: "waffle-c",
      exports: { ".": "./src/index.ts" },
      imports: { "#prepared/*": "./dist/*-prepared.ts" },
    }
    expect(() => auditPackedImports(root, internal)).toThrow(/unpacked module: #prepared\/x/)
    writeFileSync(
      resolve(root, "dist/x-prepared.ts"),
      'import "left-pad";\nexport const prepared = 1;\n',
    )
    expect(() => auditPackedImports(root, internal)).toThrow(
      /x-prepared\.ts imports undeclared left-pad/,
    )
    writeFileSync(resolve(root, "dist/x-prepared.ts"), "export const prepared = 1;\n")
    expect(
      auditPackedImports(root, internal)
        .files.map((file) => relative(root, file))
        .toSorted(),
    ).toEqual(["dist/x-prepared.ts", "src/index.ts"])
    expect(() => auditPackedImports(root, { ...internal, imports: {} })).toThrow(
      /#prepared\/x, which the package's imports map does not name/,
    )
    expect(() =>
      auditPackedImports(root, { ...internal, imports: { "#prepared/*": "../*-prepared.ts" } }),
    ).toThrow(/escapes the package/)
    const cycle = resolve(scratch, "cycle")
    for (const [directory, dependency] of [
      ["p", "waffle-q"],
      ["q", "waffle-p"],
    ] as const) {
      mkdirSync(resolve(cycle, "packages", directory), { recursive: true })
      const package_ = {
        name: `waffle-${directory}`,
        dependencies: { [dependency]: "workspace:*" },
      }
      writeFileSync(resolve(cycle, "packages", directory, "package.json"), JSON.stringify(package_))
    }
    expect(() => releaseOrder(loadWorkspace(cycle), ["p"])).toThrow(/cycle/)
  })
})

async function fixtureOptions(root: string, name: string): Promise<ReleaseOptions> {
  return {
    root,
    tag,
    version: "0.0.92",
    runtime: { url: runtimeUrl, sha256: runtimeSha256, tarball: await runtimeTarball() },
    families: ["base"],
    out: resolve(scratch, `${name}-out`),
  }
}

function commitAll(root: string, message: string) {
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

function releaseCliArgs(root: string, out: string) {
  return ["bun", resolve(import.meta.dirname, "program-release.ts")]
    .concat(["--root", root, "--tag", tag, "--out", out, "--runtime-url", runtimeUrl])
    .concat(["--runtime-sha256", runtimeSha256, "--runtime-tarball", runtimeArchive])
}

/** A disposable acceptance program that records its pid and never finishes. */
function hungAcceptance(name: string) {
  const pidFile = resolve(scratch, `${name}.pid`)
  const script = resolve(scratch, `${name}-acceptance.ts`)
  writeFileSync(
    script,
    `await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));\nawait Bun.sleep(600_000);\n`,
  )
  return { pidFile, script }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function leftoverWork(out: string) {
  return existsSync(out) ? readdirSync(out).filter((name) => name.startsWith(".work-")) : []
}

async function waitForFile(path: string, ms: number) {
  const deadline = Date.now() + ms
  while (!existsSync(path) || !readFileSync(path, "utf8")) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`)
    await Bun.sleep(50)
  }
  return Number(readFileSync(path, "utf8"))
}

async function waitForChildFile(
  path: string,
  cli: Bun.Subprocess<"ignore", "ignore", "pipe">,
  stderrPromise: Promise<string>,
  ms: number,
) {
  let exitCode: number | undefined
  void cli.exited.then((code) => {
    exitCode = code
  })
  const deadline = Date.now() + ms
  while (!existsSync(path) || !readFileSync(path, "utf8")) {
    if (exitCode !== undefined) {
      const stderr = await stderrPromise
      throw new Error(
        `CLI exited with code ${exitCode} before writing ${path}${stderr ? `:\n${stderr}` : ""}`,
      )
    }
    if (Date.now() > deadline) {
      cli.kill("SIGKILL")
      const code = await cli.exited
      const stderr = await stderrPromise
      throw new Error(
        `timed out waiting for ${path} (CLI exited ${code} after SIGKILL)${stderr ? `:\n${stderr}` : ""}`,
      )
    }
    await Bun.sleep(50)
  }
  return Number(readFileSync(path, "utf8"))
}

describe("review r621 refusals", () => {
  test("a family whose exports reach none of its admitted guests", async () => {
    const root = preparedFixture("zero-guests")
    writeFileSync(
      resolve(root, "packages/coreutils/src/index.ts"),
      'export const coreutils = { name: "coreutils", programs: [] };\nexport const coreutilsPrograms = coreutils.programs;\n',
    )
    commitAll(root, "export no guests")
    const release = buildRelease(await fixtureOptions(root, "zero-guests"))
    await expect(release).rejects.toThrow(
      /@waffle-os\/coreutils packs guests no export reaches: dist\/env\.wasm/,
    )
  }, 60_000)

  test("guest reach: descriptors, static references, pure JS and wrong bytes", () => {
    const expected = new Map([
      ["dist/a.wasm", "aa"],
      ["assets/b.wasm", "bb"],
    ])
    const descriptor = [{ file: "dist/a.wasm", sha256: "aa" }]
    expect(assertGuestsReached("p", expected, descriptor, ["assets/b.wasm"])).toEqual({
      descriptor: ["dist/a.wasm"],
      staticReference: ["assets/b.wasm"],
    })
    expect(assertGuestsReached("js", new Map(), [], [])).toEqual({
      descriptor: [],
      staticReference: [],
    })
    expect(() => assertGuestsReached("p", expected, [], [])).toThrow(/no export reaches/)
    expect(() =>
      assertGuestsReached(
        "p",
        expected,
        [{ file: "dist/a.wasm", sha256: "xx" }],
        ["assets/b.wasm"],
      ),
    ).toThrow(/is not admitted/)
  })

  test("family URLs use release tags and runtime inputs use the exact npm tarball", async () => {
    expect(releaseAssetBase("waffle-computer/kernel", tag)).toBe(assetBase)
    expect(runtimeReleaseUrl("0.0.91")).toBe(
      "https://registry.npmjs.org/@waffle-os/runtime/-/runtime-0.0.91.tgz",
    )
    expect(() => releaseAssetBase("https://example.invalid/latest", tag)).toThrow(/owner\/name/)
    expect(() => runtimeReleaseUrl("latest")).toThrow(/not exact/)
    expect(staticAssetBase(`${staticOrigin}//`, tag)).toBe(`${staticOrigin}/${tag}`)
    for (const origin of [
      "http://packages.waffleos.dev/v1/program-releases",
      `${staticOrigin}?v=1`,
      `${staticOrigin}?`,
      `${staticOrigin}#`,
      `${staticOrigin}/%2e%2e`,
      `${staticOrigin}/..`,
      `${staticOrigin}/$&`,
      "https://user:pass@packages.waffleos.dev/v1",
      "https://packages.waffleos.dev:8443/v1",
    ]) {
      expect(() => staticAssetBase(origin, tag)).toThrow(/plain HTTPS URL prefix/)
    }
    expect(() => staticAssetBase(staticOrigin, "../x")).toThrow(/programs-v/)
    const root = preparedFixture("urls")
    const options = await fixtureOptions(root, "urls")
    const withRuntime = (url: string) => ({ ...options, runtime: { ...options.runtime, url } })
    for (const invalid of [
      "https://github.com/waffle-computer/kernel/releases/download/waffle-v0.0.91/waffle-os-runtime-0.0.91.tgz",
      "https://example.invalid/@waffle-os/runtime/-/runtime-0.0.91.tgz",
      "http://registry.npmjs.org/@waffle-os/runtime/-/runtime-0.0.91.tgz",
      "https://registry.npmjs.org/@waffle-os/relay/-/relay-0.0.91.tgz",
      `${runtimeUrl}?latest=1`,
    ]) {
      await expect(buildRelease(withRuntime(invalid))).rejects.toThrow(
        /not an exact npm @waffle-os\/runtime tarball/,
      )
    }
    const older = runtimeReleaseUrl("0.0.90")
    await expect(buildRelease(withRuntime(older))).rejects.toThrow(
      `Runtime URL names 0.0.90, its package is ${runtimeVersion}`,
    )
    await expect(
      buildRelease({ ...options, repository: "example.invalid/latest/x" }),
    ).rejects.toThrow(/owner\/name/)
    await expect(
      buildRelease({ ...options, repository: "waffle-computer/kernel", assetOrigin: staticOrigin }),
    ).rejects.toThrow(/Choose --repository or --asset-origin/)
    expect(leftoverWork(options.out)).toEqual([])
  }, 60_000)

  test("an existing tag must name the packed commit; untagged is an explicit candidate", async () => {
    const root = preparedFixture("tags")
    const options = await fixtureOptions(root, "tags")
    await expect(buildRelease({ ...options, requireTag: true })).rejects.toThrow(/does not exist/)
    git(root, ["tag", tag])
    writeFileSync(resolve(root, "packages/sed/README.md"), "different release source\n")
    commitAll(root, "move source past tag")
    await expect(buildRelease(options)).rejects.toThrow(
      /Tag programs-v0\.0\.92 names [0-9a-f]+, not packed/,
    )
    git(root, ["tag", "-d", tag])
    const candidate = await buildRelease(options)
    expect(candidate.tagState).toBe("untagged-candidate")
  }, 90_000)
})

describe.concurrent("process lifecycle refusals", () => {
  test("a hung child times out, its process group is retired and staging removed", async () => {
    const root = preparedFixture("hung")
    const { pidFile, script } = hungAcceptance("hung")
    const options = {
      ...(await fixtureOptions(root, "hung")),
      families: ["grep"],
      acceptance: script,
      commandTimeoutMs: 8_000,
    }
    await expect(buildRelease(options)).rejects.toThrow(/interrupted or timed out/)
    const pid = await waitForFile(pidFile, 1)
    expect(alive(pid)).toBe(false)
    expect(leftoverWork(options.out)).toEqual([])
  }, 90_000)

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    test(`${signal} to the CLI retires its child before removing staging`, async () => {
      const name = `signal-${signal}`
      const root = preparedFixture(name)
      const { pidFile, script } = hungAcceptance(name)
      const out = resolve(scratch, `${name}-out`)
      const args = releaseCliArgs(root, out).concat(["--families", "grep", "--acceptance", script])
      const cli = Bun.spawn(args, {
        stdout: "ignore",
        stderr: "pipe",
      })
      const stderrPromise = new Response(cli.stderr).text()
      try {
        const pid = await waitForChildFile(pidFile, cli, stderrPromise, 60_000)
        cli.kill(signal)
        expect(await cli.exited).toBe(signal === "SIGTERM" ? 143 : 130)
        expect(await stderrPromise).toContain(`Interrupted by ${signal}`)
        expect(alive(pid)).toBe(false)
        expect(leftoverWork(out)).toEqual([])
      } finally {
        cli.kill("SIGKILL")
      }
    }, 90_000)
  }
})

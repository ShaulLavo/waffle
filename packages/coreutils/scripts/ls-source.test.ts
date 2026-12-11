import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { test } from "node:test"
import provenance from "../vendor/uutils-ls/provenance.json" with { type: "json" }
import { packageRoot, workspaceRoot } from "./build-config.ts"

const vendored = resolve(packageRoot, "vendor/uutils-ls")
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

/** The pinned uutils checkout, found through the git uucore the vendored uu_ls builds against. */
function upstreamCrate(): string {
  const metadata = JSON.parse(
    execFileSync("cargo", ["metadata", "--offline", "--locked", "--format-version", "1"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    }),
  ) as { packages: { name: string; source: string | null; manifest_path: string }[] }
  const pin = `git+${provenance.repository}?rev=${provenance.revision}#${provenance.revision}`
  const uucore = metadata.packages.find((pkg) => pkg.name === "uucore" && pkg.source === pin)
  assert.ok(uucore, "The pinned git uucore is missing from Cargo metadata")
  const ls = metadata.packages.find((pkg) => pkg.name === "uu_ls")
  assert.equal(ls?.source, null, "uu_ls must resolve to the vendored copy")
  assert.equal(dirname(ls.manifest_path), vendored)
  return resolve(dirname(uucore.manifest_path), "../..", provenance.path)
}

test("vendored ls files match their receipt", () => {
  for (const [path, digest] of Object.entries(provenance.files))
    assert.equal(sha256(readFileSync(resolve(vendored, path))), digest, path)
})

test("upstream ls at the pinned revision plus wasi.patch is the vendored source", () => {
  const upstream = upstreamCrate()
  for (const [path, digest] of Object.entries(provenance.upstreamFiles))
    assert.equal(sha256(readFileSync(resolve(upstream, path))), digest, `upstream ${path}`)
  assert.equal(
    sha256(readFileSync(resolve(upstream, "Cargo.toml"))),
    provenance.upstreamManifestSha256,
  )
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-ls-source-"))
  try {
    const sources = Object.keys(provenance.files).filter((path) => path.startsWith("src/"))
    mkdirSync(resolve(scratch, "src"))
    for (const path of Object.keys(provenance.upstreamFiles).filter((p) => p.startsWith("src/")))
      writeFileSync(resolve(scratch, path), readFileSync(resolve(upstream, path)))
    execFileSync("patch", ["-p1", "-s", "-i", resolve(vendored, "wasi.patch")], { cwd: scratch })
    for (const path of sources)
      assert.equal(
        sha256(readFileSync(resolve(scratch, path))),
        sha256(readFileSync(resolve(vendored, path))),
        `patched ${path}`,
      )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

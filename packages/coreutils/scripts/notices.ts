import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { dirname, resolve } from "node:path"
import { readFile, readdir } from "node:fs/promises"
import { generateRustNotices } from "../../../tools/program-notices.ts"
import { prepareChecksumSource } from "./prepare-checksum-source.ts"
import { prepareUtilitiesSource } from "./prepare-utilities-source.ts"
import fileOperations from "../provenance/file-operations.source.json" with { type: "json" }
import clearSource from "../provenance/clear.source.json" with { type: "json" }
import utilitiesSource from "../provenance/utilities.source.json" with { type: "json" }
import envSource from "../provenance/env.source.json" with { type: "json" }
import envProvenance from "../vendor/uutils-env/provenance.json" with { type: "json" }
import lsProvenance from "../vendor/uutils-ls/provenance.json" with { type: "json" }

interface CargoPackage {
  id: string
  name: string
  version: string
  source: string | null
  manifest_path: string
}

interface CargoMetadata {
  packages: CargoPackage[]
}

const root = resolve(import.meta.dirname, "..")
let output =
  "# Third-party notices\n\nGenerated for the coreutils family and its Rust dependency closure.\n\n"

async function include(label: string, directory: string): Promise<void> {
  const names = (await readdir(directory).catch(() => []))
    .filter((name) => /^(license|copying|notice)(\.|-|$)/i.test(name))
    .sort()
  for (const name of names) {
    const text = await readFile(resolve(directory, name), "utf8").catch(() => undefined)
    if (!text) continue
    const normalized = text.replaceAll("\r\n", "\n").replace(/[ \t]+$/gm, "")
    output += `## ${label} / ${name}\n\n${normalized}\n\n`
  }
}

const metadata: CargoMetadata = JSON.parse(
  execFileSync(
    "cargo",
    ["metadata", "--offline", "--locked", "--format-version", "1", "--manifest-path", "Cargo.toml"],
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  ),
)
const upstream = metadata.packages.find(
  (pkg) => pkg.name === "uucore" && pkg.source?.endsWith(`#${fileOperations.revision}`),
)
if (!upstream) throw new Error("Pinned file utility source is missing from Cargo metadata")
const upstreamRoot = resolve(dirname(upstream.manifest_path), "../..")
assert.equal(
  createHash("sha256")
    .update(await readFile(resolve(upstreamRoot, fileOperations.license.path)))
    .digest("hex"),
  fileOperations.license.sha256,
  "Pinned uutils root license digest",
)

assert.equal(envSource.repository, fileOperations.repository)
assert.equal(envSource.revision, fileOperations.revision)
assert.deepEqual(envSource.license, fileOperations.license)
assert.deepEqual(envSource.sharedPackage, fileOperations.sharedPackage)
const envDirectory = resolve(root, "vendor/uutils-env")
for (const [name, pkg] of Object.entries(envSource.packages)) {
  const resolved = metadata.packages.find((entry) => entry.name === name && entry.source === null)
  assert.ok(resolved, `Patched env source is missing from Cargo metadata: ${name}`)
  assert.equal(resolved.version, pkg.version)
  assert.equal(dirname(resolved.manifest_path), envDirectory)
}
/** Each vendored uutils crate is the local package Cargo resolves, at the pinned revision. */
async function verifyVendored(
  name: string,
  directory: string,
  receipt: { repository: string; revision: string; files: Record<string, string> },
) {
  const resolved = metadata.packages.find((entry) => entry.name === name && entry.source === null)
  assert.ok(resolved, `Vendored ${name} is missing from Cargo metadata`)
  assert.equal(dirname(resolved.manifest_path), directory)
  assert.equal(receipt.repository, fileOperations.repository)
  assert.equal(receipt.revision, fileOperations.revision)
  for (const [path, digest] of Object.entries(receipt.files)) {
    const source = await readFile(resolve(directory, path))
    assert.equal(
      createHash("sha256").update(source).digest("hex"),
      digest,
      `Vendored ${name} source digest: ${path}`,
    )
  }
}
await verifyVendored("uu_env", envDirectory, envProvenance)
await verifyVendored("uu_ls", resolve(root, "vendor/uutils-ls"), lsProvenance)
assert.equal(utilitiesSource.repository, fileOperations.repository)
assert.equal(utilitiesSource.revision, fileOperations.revision)
assert.equal(utilitiesSource.license.sha256, fileOperations.license.sha256)
output += `## uutils env source\n\n${envSource.repository} at ${envSource.revision}. Local WASI changes are recorded in vendor/uutils-env/wasi.patch.\n\n`
output += `## uutils ls source\n\n${lsProvenance.repository} at ${lsProvenance.revision}. Local WASI changes are recorded in vendor/uutils-ls/wasi.patch.\n\n`
const clearLicense = await readFile(resolve(root, clearSource.license.localPath))
assert.equal(
  createHash("sha256").update(clearLicense).digest("hex"),
  clearSource.license.sha256,
  "Pinned ncurses license digest",
)
output += `## ${clearSource.upstream.name} ${clearSource.upstream.version} / ${clearSource.license.upstreamPath}\n\nSource archive: ${clearSource.upstream.archive} (SHA-256 ${clearSource.upstream.archiveSha256}).\nLocal WASI adaptations are recorded in ${clearSource.localFiles.patch.path}.\n\n${clearLicense
  .toString("utf8")
  .replaceAll("\r\n", "\n")
  .replace(/[ \t]+$/gm, "")}\n\n`
await include(`uutils coreutils ${fileOperations.revision}`, upstreamRoot)
// The isolated workspaces resolve their patched dependencies from owned sealed sources.
prepareChecksumSource()
prepareUtilitiesSource()
generateRustNotices({
  root,
  packages: [
    "waffle-coreutils",
    "waffle-cut",
    "waffle-tr",
    "waffle-wc",
    "waffle-echo",
    "waffle-date",
  ],
  prefix: output,
  isolated: [
    {
      manifest: resolve(root, "crates/checksums/Cargo.toml"),
      packages: ["waffle-coreutils-checksums"],
    },
    {
      manifest: resolve(root, "crates/utilities/Cargo.toml"),
      packages: ["waffle-coreutils-utilities"],
    },
  ],
})

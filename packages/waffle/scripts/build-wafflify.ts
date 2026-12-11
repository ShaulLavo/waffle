// Repository producer only. The archive carries the result and the checksum verifier.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { WAFFLIFY_MAXIMUM_PAGES } from "../memory/wafflify.js"
import { PAGE_BYTES } from "../memory/charges.js"
import { verifyWafflify } from "../tooling/program-tools-package.js"

const target = "wasm32-unknown-unknown"
const stamp = "interrupt/wafflify.input-hash"

function inputHash(root: string): string {
  const hash = createHash("sha256")
  const inputs = [
    "rust-toolchain.toml",
    "crates/Cargo.toml",
    "crates/Cargo.lock",
    "packages/waffle/scripts/build-wafflify.ts",
    "packages/waffle/memory/wafflify.ts",
    "packages/waffle/memory/charges.ts",
  ]
  for (const member of ["wafflify", "wafflify-cli", "wafflify-wasm"]) {
    const directory = `crates/${member}`
    inputs.push(`${directory}/Cargo.toml`)
    const source = `${directory}/src`
    for (const file of readdirSync(join(root, source), { recursive: true, encoding: "utf8" }))
      if (file.endsWith(".rs")) inputs.push(`${source}/${file}`)
  }
  inputs.sort()
  for (const file of inputs) hash.update(file).update(readFileSync(join(root, file)))
  return hash.digest("hex")
}

function compile(repository: string): string {
  const cwd = join(repository, "crates")
  const output = resolve(cwd, process.env.CARGO_TARGET_DIR ?? "target")
  const maximum = WAFFLIFY_MAXIMUM_PAGES * PAGE_BYTES
  execFileSync(
    "cargo",
    [
      "rustc",
      "--locked",
      "--release",
      "-p",
      "wafflify-wasm",
      "--target",
      target,
      "--target-dir",
      output,
      "--",
      "-C",
      `link-arg=--max-memory=${maximum}`,
      "-C",
      "strip=symbols",
    ],
    { cwd, stdio: "inherit" },
  )
  return join(output, target, "release/wafflify_wasm.wasm")
}

export function buildWafflify(root: string, prebuilt: boolean): void {
  const repository = resolve(root, "../..")
  const digest = inputHash(repository)
  const input = join(root, stamp)
  try {
    if (readFileSync(input, "utf8") !== digest)
      throw new Error("Wafflify artifact input hash does not match this source")
    verifyWafflify(root)
    return
  } catch (error) {
    if (prebuilt) throw error
  }
  const output = compile(repository)
  const checksum = createHash("sha256").update(readFileSync(output)).digest("hex")
  copyFileSync(output, join(root, "interrupt/wafflify.wasm"))
  writeFileSync(join(root, "interrupt/wafflify.sha256"), checksum)
  verifyWafflify(root)
  writeFileSync(input, digest)
}

if (import.meta.main)
  buildWafflify(
    resolve(import.meta.dir, ".."),
    process.argv.includes("--verify") || process.env.WAFFLE_WAFFLIFY_PREBUILT === "1",
  )

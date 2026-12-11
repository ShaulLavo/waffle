import { programReleaseEnvironment } from "../../../tools/program-optimize.ts"
import { mkdirSync } from "node:fs"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  stageProgram,
  verifyWasiGuest,
  wasiBuildEnvironment,
  WASI_THREADS_TARGET,
  wasiTarget,
  type WasiTarget,
  type WasiBuildOptions,
  type WasiBuildRecipe,
} from "../../../tools/program-build-tools.ts"
import {
  familyRecipe,
  packageRoot,
  targetRoot,
  threadGateDirectory,
  targetDirectory,
} from "./build-config.ts"
import { ripgrepNotices } from "./rg-notices.ts"
import { patchRipgrepSource } from "./rg-source.ts"
import { wafflifyPreparation } from "../../../tools/program-wafflify.ts"

const revision = "6892bc2b7efe5909cbbeec8f757ed2c4c76b1d30"
const archiveSha256 = "bc5a3bc1c3d58a192a3c4731c6f2aa159e74b007ce6200d7f6ef05d8fb4e000e"
const source = resolve(packageRoot, ".sources/ripgrep")
const patch = resolve(packageRoot, "patches/ripgrep-wasi.patch")
const receipt = resolve(source, ".bash-web-recipe")
const THREADS_FLAG = "--threads"

export type Execute = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: "inherit" },
) => unknown
export type BuildEnvironment = (
  recipe: WasiBuildRecipe,
  target: string,
  options?: WasiBuildOptions,
) => NodeJS.ProcessEnv

export interface RipgrepBuildOptions {
  readonly target?: WasiTarget
  readonly execute?: Execute
  readonly environment?: BuildEnvironment
  readonly verifier?: typeof verifyWasiGuest
  readonly prepare?: () => Promise<void>
}

async function recipeIdentity() {
  return createHash("sha256")
    .update(revision)
    .update(await readFile(patch))
    .update(await readFile(new URL("./rg-source.ts", import.meta.url)))
    .digest("hex")
}

async function readRipgrepArchiveBytes(): Promise<Uint8Array> {
  const localArchive = process.env.WAFFLE_UPSTREAM_ARCHIVE ?? process.env.RIPGREP_ARCHIVE
  if (localArchive) return new Uint8Array(await readFile(localArchive))
  const response = await fetch(`https://codeload.github.com/BurntSushi/ripgrep/tar.gz/${revision}`)
  if (!response.ok) throw new Error(`ripgrep source download failed: ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

export async function prepareRipgrepSource() {
  const identity = await recipeIdentity()
  if ((await readFile(receipt, "utf8").catch(() => "")) === identity) return
  const bytes = await readRipgrepArchiveBytes()
  assert.equal(createHash("sha256").update(bytes).digest("hex"), archiveSha256)
  const archive = resolve(packageRoot, ".build/ripgrep.tar.gz")
  await mkdir(resolve(packageRoot, ".build"), { recursive: true })
  await writeFile(archive, bytes)
  try {
    await rm(source, { recursive: true, force: true })
    await mkdir(source, { recursive: true })
    execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", source])
    patchRipgrepSource(source, patch)
    await writeFile(receipt, identity)
  } finally {
    await rm(archive, { force: true })
  }
}

export async function buildRipgrep(options: RipgrepBuildOptions = {}) {
  const prepare = options.prepare ?? prepareRipgrepSource
  const execute = options.execute ?? execFileSync
  const environment = options.environment ?? wasiBuildEnvironment
  const verifier = options.verifier ?? verifyWasiGuest
  const target = options.target ?? wasiTarget
  const threaded = target === WASI_THREADS_TARGET
  const recipe = { ...familyRecipe, target }
  const guest = resolve(targetRoot, target, "release/rg.wasm")
  const verification = { commandCwd: "shared", target } as const
  await prepare()
  execute(
    "cargo",
    [
      "build",
      "--locked",
      "--release",
      "--target",
      target,
      "--bin",
      "rg",
      "--no-default-features",
      "-j2",
    ].concat(threaded ? ["--features", "wasi-threads"] : []),
    {
      cwd: source,
      env: {
        ...environment(recipe, targetDirectory, { commandCwd: true }),
        ...programReleaseEnvironment,
        GIT_CEILING_DIRECTORIES: resolve(packageRoot, ".sources"),
      },
      stdio: "inherit",
    },
  )
  verifier(guest, verification)
  return { guest, verification }
}

export async function writeRipgrepNotices() {
  await prepareRipgrepSource()
  const notices = await ripgrepNotices(source, process.env)
  for (const directory of ["dist", "public/programs"]) {
    mkdirSync(resolve(packageRoot, directory), { recursive: true })
    await writeFile(resolve(packageRoot, directory, "rg.NOTICES.txt"), notices)
  }
}

async function stageRipgrep(target: WasiTarget) {
  const { guest, verification } = await buildRipgrep({ target })
  const directories =
    target === WASI_THREADS_TARGET ? [threadGateDirectory] : ["dist", "public/programs"]
  const destinations = directories.map((directory) => resolve(packageRoot, directory, "rg.wasm"))
  for (const path of destinations) mkdirSync(resolve(path, ".."), { recursive: true })
  stageProgram(guest, destinations, verification, undefined, {
    prepare: wafflifyPreparation,
  })
  if (target === wasiTarget) await writeRipgrepNotices()
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.includes("--prepare-only")) {
    await prepareRipgrepSource()
  } else if (process.argv.includes("--notices")) {
    await writeRipgrepNotices()
  } else {
    await stageRipgrep(process.argv.includes(THREADS_FLAG) ? WASI_THREADS_TARGET : wasiTarget)
  }
}

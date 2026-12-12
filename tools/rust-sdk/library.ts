import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFile, cp, mkdir, readdir, symlink } from "node:fs/promises"
import { join } from "node:path"
import { runOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { RUST_NIGHTLY } from "./target.ts"

const sources = "lib/rustlib/src/rust"
const compiler = "574ff7d98bd6d037e5236a8453029173b32631fd"

function rustc(...args: string[]) {
  return execFileSync("rustup", ["run", RUST_NIGHTLY, "rustc"].concat(args), {
    encoding: "utf8",
  }).trim()
}

async function stageCompiler(sdk: string, source: string) {
  const version = rustc("-Vv")
  const host = version.match(/^host: (.+)$/m)?.[1]
  assert.ok(host && version.includes(`commit-hash: ${compiler}`), "unexpected SDK compiler")
  const bin = join(sdk, "bin")
  const lib = join(sdk, "lib")
  const rustlib = join(lib, "rustlib")
  await mkdir(bin, { recursive: true })
  await mkdir(rustlib, { recursive: true })
  await copyFile(join(source, "bin/rustc"), join(bin, "rustc"))
  // rustc finds its own sysroot from the physical driver library, even through a symlink.
  for (const name of await readdir(join(source, "lib"))) {
    if (name === "rustlib") continue
    const path = join(source, "lib", name)
    const destination = join(lib, name)
    if (name.startsWith("librustc_driver")) await copyFile(path, destination)
    else await symlink(path, destination)
  }
  await symlink(join(source, "lib/rustlib", host), join(rustlib, host))
}

export async function stageLibrary(directory: string) {
  const sdk = join(directory, "sdk")
  const source = rustc("--print", "sysroot")
  await stageCompiler(sdk, source)
  const library = join(sdk, sources, "library")
  const libc = join(sdk, sources, "waffle-libc")
  await cp(join(source, sources, "library"), library, { recursive: true })
  await cp(join(library, "vendor/libc-0.2.189"), libc, { recursive: true })
  const patch = (name: string) => join(import.meta.dir, name)
  // If the temporary directory is inside a checkout, Git would silently skip unrelated paths.
  const env = { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: sdk }
  await runOwned(["git", "apply", patch("libc.patch")], { cwd: libc, env })
  await runOwned(["git", "apply", patch("library.patch"), patch("std.patch")], {
    cwd: library,
    env,
  })
  // Calling Cargo through rustup can put the original driver ahead of the staged copy.
  return { cargo: join(source, "bin/cargo"), rustc: join(sdk, "bin/rustc"), libc }
}

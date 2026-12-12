import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, cpSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import {
  compilePythonWasi,
  familyRecipe,
  stagePythonPayload,
  withPythonWorkspace,
  type PythonExecute,
} from "../../packages/python/scripts/build-python.ts"
import { wasiBuildConfiguration, wasiSysrootCommand } from "../program-build-tools.ts"
import { optimizeProgram, programCOptimizationFlags } from "../program-optimize.ts"

import { intrinsic, suspend } from "./guest.ts"

export const program = { Dash: "dash", Python: "python" } as const
export type Program = (typeof program)[keyof typeof program]

const dashUrl = "https://deb.debian.org/debian/pool/main/d/dash/dash_0.5.12.orig.tar.gz"
const dashDigest = "6a474ac46e8b0b32916c4c60df694c82058d3297d8b385b74508030ca4a8f28a"
const forkFlag = "-D_WAFFLE_CONTINUATION_FORK"

function forkObject() {
  const { processObject } = wasiBuildConfiguration(familyRecipe)
  return resolve(dirname(processObject), "waffle-continuation-fork.o")
}

// Only the WASI configure step needs to see fork. The family's normal build
// interpreter, pybuilddir generation, startup audit and inventory checks still run.
const buildPython: PythonExecute = (command, args, options) => {
  const host = args.indexOf("--host-runner")
  if (host < 0) return execFileSync(command, args, options)
  const runner = `${process.execPath} --disable-warning=ExperimentalWarning ${resolve(import.meta.dirname, "guest.ts")} {CHECKOUT} {ARGV0}`
  const env = {
    ...options.env,
    CFLAGS: `${options.env.CFLAGS} ${forkFlag}`,
    LDFLAGS: `${options.env.LDFLAGS} ${forkObject()}`,
  }
  return execFileSync(command, args.with(host + 1, runner), { ...options, env })
}

async function buildDash(work: string, output: string) {
  const cwd = resolve(work, "dash")
  mkdirSync(cwd)
  const response = await fetch(dashUrl)
  assert.ok(response.ok, `dash download failed: ${response.status}`)
  const archive = Buffer.from(await response.arrayBuffer())
  assert.equal(createHash("sha256").update(archive).digest("hex"), dashDigest)
  execFileSync("tar", ["-xz", "--strip-components=1"], { cwd, input: archive })
  const native = resolve(work, "native")
  cpSync(cwd, native, { recursive: true })
  execFileSync("./configure", [], { cwd: native, stdio: "inherit" })
  execFileSync("make", ["-j2"], { cwd: native, stdio: "inherit" })
  copyFileSync(resolve(native, "src/dash"), resolve(output, program.Dash))

  const config = wasiBuildConfiguration(familyRecipe, { commandCwd: true })
  const emulated = ["signal", "process-clocks", "getpid", "mman"]
  const flags = config.cFlags.concat(
    programCOptimizationFlags,
    forkFlag,
    emulated.map((lib) => `-D_WASI_EMULATED_${lib.toUpperCase().replace("-", "_")}`),
  )
  const env = {
    ...process.env,
    CC: `${config.linker} --target=${config.target} --sysroot=${config.sysroot}`,
    CFLAGS: flags.join(" "),
    LDFLAGS: config.cLinkFlags
      .concat(
        config.processObject,
        forkObject(),
        "-Wl,--export=__waffle_fork_arena",
        "-Wl,--max-memory=268435456",
        "-Wl,-z,stack-size=8388608",
        emulated.map((lib) => `-lwasi-emulated-${lib}`),
      )
      .join(" "),
  }
  execFileSync("./configure", [`--host=${config.target}`], { cwd, env, stdio: "inherit" })
  const make = (...args: string[]) => execFileSync("make", args, { cwd, stdio: "inherit" })
  make("-C", "src", "builtins.def", "CFLAGS=-O2")
  make("-C", "src", "builtins.h")
  // Dash always passes NULL for rusage. Use libc's waitpid and the host's existing waitid.
  make("-j2", `CFLAGS=${env.CFLAGS} -Dvfork=fork '-Dwait3(s,f,r)=waitpid(-1,s,f)'`)
  return resolve(cwd, "src/dash")
}

async function compile(work: string, output: string, name: Program) {
  if (name === program.Dash) {
    const [command, args] = wasiSysrootCommand(familyRecipe)
    execFileSync(command, args, { stdio: "inherit" })
    return buildDash(work, output)
  }
  const { guest, initialLib, host } = await compilePythonWasi(work, { execute: buildPython })
  stagePythonPayload(initialLib, host, output)
  return guest
}

export async function buildInputs(output: string, name: Program) {
  await withPythonWorkspace(output, async (work) => {
    const source = await compile(work, output, name)
    optimizeProgram({
      source,
      destination: resolve(output, `${name}.wasm`),
      verify(file) {
        const imports = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(file)))
        assert.ok(
          imports.some((entry) => entry.module === intrinsic && entry.name === suspend),
          `${name} did not link the continuation fork object`,
        )
      },
    })
  })
}

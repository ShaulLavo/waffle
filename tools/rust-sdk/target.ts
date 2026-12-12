import { execFileSync } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { Ajv2020 } from "ajv/dist/2020.js"
import { THREAD_MAX_MEMORY_PAGES } from "../../packages/waffle/memory/platform.ts"
import { PAGE_BYTES } from "../../packages/waffle/memory/wasm-pages.ts"
import { PROGRAM_MAX_MEMORY_BYTES } from "../program-build-tools.ts"
import { DEFAULT_WASI_TARGET, WASI_THREADS_TARGET, type WasiTarget } from "../wasi-libc-install.ts"

export const RUST_NIGHTLY = "nightly-2026-09-15"

const profiles = {
  [DEFAULT_WASI_TARGET]: { stem: "wasm32-unknown-waffle", maxBytes: PROGRAM_MAX_MEMORY_BYTES },
  [WASI_THREADS_TARGET]: {
    stem: "wasm32-unknown-waffle-threads",
    maxBytes: THREAD_MAX_MEMORY_PAGES * PAGE_BYTES,
  },
} as const

function rustcJson(...args: string[]): Record<string, unknown> {
  const command = ["run", RUST_NIGHTLY, "rustc", "-Zunstable-options", "--print"].concat(args)
  return JSON.parse(execFileSync("rustup", command, { encoding: "utf8" }))
}

type TargetSpec = {
  readonly features?: string
  readonly "pre-link-args": { readonly "wasm-lld": readonly string[] }
  readonly "pre-link-objects-fallback"?: unknown
}

function waffleTarget(base: TargetSpec, cTarget: WasiTarget) {
  const linkerArgs = base["pre-link-args"]["wasm-lld"].filter(
    (arg) => !arg.startsWith("--max-memory="),
  )
  linkerArgs.push(`--max-memory=${profiles[cTarget].maxBytes}`)
  // Derive both lists from LLD. The upstream threaded Clang list has a stray comma after --export-memory.
  const driverArgs = linkerArgs.map((arg) => `-Wl,${arg}`)
  driverArgs.push(`--target=${cTarget}`)
  const target = {
    ...base,
    metadata: { description: profiles[cTarget].stem, host_tools: false, std: false, tier: null },
    os: "waffle",
    env: "",
    "target-family": ["unix", "wasm"],
    "entry-name": "__main_argc_argv",
    "main-needs-argc-argv": true,
    features: [base.features, "+exception-handling"].filter(Boolean).join(","),
    "dynamic-linking": false,
    "only-cdylib": false,
    "crt-static-allows-dylibs": false,
    "crt-objects-fallback": "false",
    "no-default-libraries": false,
    linker: "clang",
    "linker-flavor": "wasm-lld-cc",
    "pre-link-args": { "wasm-lld": linkerArgs, "wasm-lld-cc": driverArgs },
  }
  delete target["pre-link-objects-fallback"]
  return target
}

export function assertTargetSchema(spec: unknown): void {
  const validator = new Ajv2020({
    formats: {
      uint16: { type: "number", validate: (value) => value >= 0 && value < 2 ** 16 },
      uint32: { type: "number", validate: (value) => value >= 0 && value < 2 ** 32 },
      uint64: { type: "number", validate: (value) => value >= 0 && value < 2 ** 64 },
    },
  })
  const schema = rustcJson("target-spec-json-schema")
  if (!validator.validate(schema, spec)) throw new Error(validator.errorsText())
}

export async function writeWaffleTarget(directory: string, cTarget: WasiTarget): Promise<string> {
  const base = rustcJson("target-spec-json", "--target", cTarget) as TargetSpec
  const target = waffleTarget(base, cTarget)
  assertTargetSchema(target)
  const path = resolve(directory, `${profiles[cTarget].stem}.json`)
  await mkdir(directory, { recursive: true })
  await writeFile(path, `${JSON.stringify(target, null, 2)}\n`)
  return path
}

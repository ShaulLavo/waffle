// Imported by tooling/ci-paths.test.ts. Check the handoff without a Rust installation.
import { TOML, YAML } from "bun"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { WAFFLIFY_ASSETS } from "../tooling/program-tools-package.ts"

interface Step {
  id?: string
  uses?: string
  if?: string
  run?: string
  with?: Record<string, unknown>
}
interface Job {
  steps: Step[]
}

const repository = resolve(import.meta.dir, "../../..")
const read = (path: string) => readFileSync(resolve(repository, path), "utf8")
const jobsOf = (name: string) =>
  (YAML.parse(read(`.github/workflows/${name}.yml`)) as { jobs: Record<string, Job> }).jobs
const jobs = jobsOf("ci")
const producer = jobs.artifacts!.steps
const release = jobsOf("release").release!.steps
const install = "./.github/actions/wafflify-wasm"
const artifact = "waffle-wafflify-wasm"
const directory = "packages/waffle/interrupt"
const paths = Object.values(WAFFLIFY_ASSETS).map((asset) => `${directory}/${asset}`)
const build = "node packages/waffle/scripts/build-wafflify.ts"
const verify = `${build} --verify`
const prebuilt = `${verify}\necho 'WAFFLE_WAFFLIFY_PREBUILT=1' >> "$GITHUB_ENV"`
const wasm = "wasm32-unknown-unknown"

function exactlyOne(steps: readonly Step[], match: (step: Step) => boolean) {
  const found = steps.filter(match)
  expect(found).toHaveLength(1)
  return found[0]!
}

function cache(steps: readonly Step[]) {
  const key = exactlyOne(steps, (step) => step.id === "wafflify-key")
  expect(key.if).toBeUndefined()
  expect(key.run).toBe(`${build} --cache-key >> "$GITHUB_OUTPUT"`)
  const entry = exactlyOne(
    steps,
    (step) =>
      String(step.with?.path).includes(paths[0]!) &&
      step.uses?.startsWith("actions/cache") === true,
  )
  expect(entry.if).toBeUndefined()
  expect(steps.indexOf(entry)).toBeGreaterThan(steps.indexOf(key))
  expect(entry.with?.key).toBe("${{ steps.wafflify-key.outputs.key }}")
  expect(entry.with?.["restore-keys"]).toBeUndefined()
  expect(String(entry.with?.path).trim().split("\n")).toEqual(paths)
  return entry
}

test("Wafflify has one cold producer and validates both build and cache hit before upload", () => {
  const toolchain = TOML.parse(read("rust-toolchain.toml")) as {
    toolchain: { channel: string; targets: string[] }
  }
  expect(toolchain.toolchain.targets).toContain("wasm32-wasip1")
  expect(toolchain.toolchain.targets).toContain(wasm)
  const rustCache = exactlyOne(jobs.wafflify!.steps, (step) => step.uses === "actions/cache@v4")
  for (const member of ["wafflify", "wafflify-cli", "wafflify-wasm"])
    expect(rustCache.with?.key).toContain(`crates/${member}/**`)
  const entry = cache(producer)
  expect(entry.id).toBe("wafflify-artifact")
  expect(entry.uses).toBe("actions/cache@v4")
  const rust = exactlyOne(producer, (step) => step.with?.targets === wasm)
  expect(rust.with?.toolchain).toBe(toolchain.toolchain.channel)
  expect(rust.if).toBe(
    "steps.network-artifact.outputs.cache-hit != 'true' || steps.wafflify-artifact.outputs.cache-hit != 'true'",
  )
  const compile = exactlyOne(producer, (step) => step.run === build)
  expect(compile.if).toBe("steps.wafflify-artifact.outputs.cache-hit != 'true'")
  const check = exactlyOne(producer, (step) => step.run === verify)
  const upload = exactlyOne(producer, (step) => step.with?.name === artifact)
  expect(check.if).toBeUndefined()
  expect(upload.if).toBeUndefined()
  expect(upload.uses).toBe("actions/upload-artifact@v4")
  expect(upload.with?.path).toBe(entry.with?.path)
  expect(upload.with?.["if-no-files-found"]).toBe("error")
  const order = [entry, rust, compile, check, upload].map((step) => producer.indexOf(step))
  expect(order).toEqual(order.toSorted((a, b) => a - b))
})

test("each package preparation and parity job takes the verified Wafflify group exactly once", () => {
  const action = YAML.parse(read(`${install}/action.yml`)) as { runs: Job }
  const [transfer, check] = action.runs.steps
  expect(action.runs.steps).toHaveLength(2)
  expect(transfer?.uses).toBe("actions/download-artifact@v4")
  expect(transfer?.with).toEqual({ name: artifact, path: directory })
  expect(transfer?.if).toBeUndefined()
  expect(check?.if).toBeUndefined()
  expect(check?.run?.trim()).toBe(prebuilt)
  const consumers = []
  for (const [name, { steps }] of Object.entries(jobs)) {
    const use = steps.findIndex((step) =>
      /prepare:package|network-source-smoke\.ts|wafflify-wasm\.test\.ts/.test(step.run ?? ""),
    )
    const copies = steps.filter((step) => step.uses === install)
    if (name !== "artifacts") {
      expect(
        steps.some((step) => step.with?.name === artifact || step.run === build),
        name,
      ).toBe(false)
    }
    expect(copies, name).toHaveLength(Number(use !== -1))
    if (use === -1) continue
    consumers.push(name)
    expect(copies[0]!.if, name).toBeUndefined()
    const index = steps.indexOf(copies[0]!)
    expect(index, name).toBeLessThan(use)
    const installRoot = steps.findIndex(
      (step) => step.run === "bun install --frozen-lockfile --ignore-scripts",
    )
    if (installRoot !== -1) expect(index, name).toBeLessThan(installRoot)
  }
  expect(consumers).toEqual(["core", "programs", "browser-parallel", "browser-webkit", "wafflify"])
})

test("release restores the same exact Wafflify cache and cannot rebuild during publication", () => {
  const restore = cache(release)
  expect(restore.uses).toBe("actions/cache/restore@v4")
  expect(restore.with?.["fail-on-cache-miss"]).toBe(true)
  const check = exactlyOne(release, (step) => step.run?.trim() === prebuilt)
  expect(check.if).toBeUndefined()
  expect(release.indexOf(check)).toBeGreaterThan(release.indexOf(restore))
  const installRoot = release.findIndex((step) => step.run?.startsWith("bun install"))
  expect(release.indexOf(check)).toBeLessThan(installRoot)
  const publish = exactlyOne(release, (step) => step.uses === "changesets/action/publish@v2")
  expect(publish.with?.script).toContain("bun run release:publish")
  expect(release.indexOf(publish)).toBeGreaterThan(installRoot)
  expect(release.some((step) => step.run === build)).toBe(false)
})

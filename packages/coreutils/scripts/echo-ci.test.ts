import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { Glob, YAML } from "bun"
import { test } from "bun:test"

const root = new URL("../../../", import.meta.url)
function read(path: string) {
  return readFileSync(new URL(path, root), "utf8")
}
function record(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value))
  return value
}
function steps(job: unknown) {
  const value = record(job).steps
  assert.ok(Array.isArray(value))
  return value.map(record)
}
function parse(path: string) {
  return record(YAML.parse(read(path)))
}
const jobs = record(parse(".github/workflows/ci.yml").jobs)

test("echo-only changes select a same-run xargs producer without repeating its unchanged suite", () => {
  const artifactSteps = steps(jobs.artifacts)
  const gateSteps = steps(jobs.programs)
  const paths = artifactSteps.find((step) => step.id === "paths")
  const filters = record(YAML.parse(String(record(paths?.with).filters)))
  const patterns = filters.coreutils
  assert.ok(Array.isArray(patterns))
  for (const path of [
    "Cargo.toml",
    "Cargo.lock",
    "bun.lock",
    "rust-toolchain.toml",
    "packages/coreutils/crates/echo/src/main.rs",
    "packages/coreutils/crates/echo/build.rs",
    "packages/findutils/scripts/xargs-artifact.ts",
    "packages/process-consumer/src/wasi.rs",
    "packages/program-support/src/runtime/wasi.rs",
    "tools/program-build-tools.ts",
    "tools/program-locales/generate.rs",
    "tools/program-locales/sources.json",
    "tools/family-acceptance.ts",
  ])
    assert.ok(
      patterns.some((pattern) => new Glob(String(pattern)).match(path)),
      path,
    )
  const xargsBuild = gateSteps.find((step) => String(step.run ?? "").includes("build:xargs"))
  const xargsQualify = gateSteps.find((step) =>
    String(step.run ?? "").includes("xargs-artifact.ts"),
  )
  const xargsSuite = gateSteps.find(
    (step) => step.run === "bun run --cwd packages/findutils test:xargs:wasi",
  )
  const echoBuild = gateSteps.find((step) => String(step.run ?? "").includes("build:echo"))
  const echoQualify = gateSteps.find((step) => String(step.run ?? "").includes("echo-artifact.ts"))
  assert.ok(xargsBuild && xargsQualify && xargsSuite && echoBuild && echoQualify)
  assert.equal(
    xargsBuild.if,
    "needs.artifacts.outputs.xargs_or_echo == 'true' && steps.findutils-staged.outputs.cache-hit != 'true'",
  )
  assert.equal(xargsQualify.if, "needs.artifacts.outputs.xargs_or_echo == 'true'")
  assert.equal(xargsSuite.if, "needs.artifacts.outputs.findutils == 'true'")
  assert.equal(
    echoBuild.if,
    "needs.artifacts.outputs.coreutils == 'true' && steps.coreutils-staged.outputs.cache-hit != 'true'",
  )
  assert.equal(echoQualify.if, "needs.artifacts.outputs.coreutils == 'true'")
  assert.ok(gateSteps.indexOf(xargsBuild) < gateSteps.indexOf(xargsQualify))
  assert.ok(gateSteps.indexOf(xargsQualify) < gateSteps.indexOf(echoBuild))
  assert.ok(gateSteps.indexOf(echoBuild) < gateSteps.indexOf(echoQualify))
  assert.equal(
    record(echoQualify.env).ECHO_XARGS_ARTIFACT,
    "${{ github.workspace }}/.build/xargs-process-input",
  )
  assert.ok(String(xargsQualify.run).includes("xargs-artifact.ts .build/xargs-process-input"))
  const echoUpload = gateSteps.find(
    (step) =>
      step.uses === "actions/upload-artifact@v4" &&
      record(step.with).path === ".build/echo-artifact",
  )
  assert.ok(echoUpload)
  assert.equal(echoUpload.if, "needs.artifacts.outputs.coreutils == 'true'")
  assert.equal(
    record(echoUpload.with).name,
    "echo-process-${{ github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}",
  )
  assert.equal(record(echoUpload.with)["if-no-files-found"], "error")
  assert.ok(gateSteps.indexOf(echoQualify) < gateSteps.indexOf(echoUpload))
})

test("the xargs and echo artifact checks verify the exact same-run inputs", () => {
  const source = read("packages/findutils/scripts/xargs-artifact.ts")
  for (const check of [
    "GITHUB_SHA",
    "GITHUB_RUN_ID",
    "GITHUB_RUN_ATTEMPT",
    "dirty producer inputs",
    "assert.deepEqual(actual, expected",
    'verifyWasiGuest(path, { commandCwd: "shared" })',
    "wasiLibcBuildInputs",
  ])
    assert.ok(source.includes(check), check)
  const echoSource = read("packages/coreutils/scripts/echo-artifact.ts")
  assert.ok(echoSource.includes("waffleLibcInputPaths"))
  assert.ok(!source.includes("preopen-scan.patch"))
  assert.ok(!echoSource.includes("preopen-scan.patch"))
})

test("the singular libc cache comes from one action and native compilation stays one lane", () => {
  const gateSteps = steps(jobs.programs)
  // The programs job restores the patched libc through the one action that owns its key.
  assert.ok(gateSteps.some((step) => step.uses === "./.github/actions/wasi-libc-cache"))
  const native = gateSteps.filter((step) => {
    const command = String(step.run).replace(/^bash scripts\/with-build-cache\.sh /, "")
    return command.startsWith("cargo test ") && !/--target(?:=|\s+)wasm(?:32|64)-/.test(command)
  })
  assert.equal(native.length, 1)
  assert.equal(String(native[0]?.run).split("-p waffle-echo").length, 2)
})

test("echo source, pin and copied upstream license are current and explicit", () => {
  const provenance = record(JSON.parse(read("packages/coreutils/provenance/echo.source.json")))
  const pin = "07763857f6b9a547742a994b58aef0ccd036198b"
  assert.equal(provenance.revision, pin)
  assert.equal(read("packages/coreutils/crates/echo/Cargo.toml").split(pin).length, 3)
  assert.equal(
    createHash("sha256").update(read("packages/coreutils/crates/echo/LICENSE")).digest("hex"),
    record(provenance.license).sha256,
  )
  assert.ok(!read("packages/coreutils/crates/echo/src/main.rs").includes("args_os"))
})

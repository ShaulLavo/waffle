// Opt-in native differential. Build once with "node tools/wafflify-differential.ts build DIR".
// Run against this checkout's CLI with "node tools/wafflify-differential.ts test DIR".
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  closeSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { gzipSync } from "node:zlib"
import { wafflifyExecutable } from "./program-wafflify.ts"
import { buildInputs, program, type Program } from "./wafflify-differential/build.ts"
import { control, execute, intrinsic, suspend } from "./wafflify-differential/guest.ts"
import { dashRows, pythonRows, type Row } from "./wafflify-differential/rows.ts"

const [command, dir, selected] = process.argv.slice(2)
// The Wasmtime test reads the dash control results directly from stdout.
const dashOnly = selected === program.Dash
const log = dashOnly ? console.error : console.log

// These short ASCII names have single-byte lengths. Change just the module
// name, with no change to section sizes, indices, function bodies or data.
// Require a unique encoding and verify the import list after the change.
function renameImport(bytes: Buffer<ArrayBuffer>, from: string, to: string, field: string) {
  assert.equal(from.length, to.length)
  const before = WebAssembly.Module.imports(new WebAssembly.Module(bytes))
  const key = Buffer.concat([
    Buffer.of(from.length),
    Buffer.from(from),
    Buffer.of(field.length),
    Buffer.from(field),
  ])
  const at = bytes.indexOf(key)
  assert.ok(at >= 0 && at === bytes.lastIndexOf(key), `Expected one ${from}.${field}`)
  bytes.write(to, at + 1)
  const index = before.findIndex((entry) => entry.module === from && entry.name === field)
  assert.ok(index >= 0)
  before[index]!.module = to
  assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(bytes)), before)
}

function prepare(bytes: Buffer<ArrayBuffer>, work: string, fork: boolean) {
  const input = resolve(work, "input.wasm")
  const output = resolve(work, "output.wasm")
  writeFileSync(input, bytes)
  const report = JSON.parse(
    execFileSync(wafflifyExecutable(), ["process", input, "-o", output, "--json"], {
      encoding: "utf8",
    }),
  )
  assert.ok(report.interrupt.functions > 0)
  if (fork) assert.ok(report.fork.transformedFunctions > 0 && report.fork.sites > 0)
  if (!fork) assert.equal(report.fork, null)
  const artifact = readFileSync(output)
  log({
    fork,
    bytes: artifact.length,
    gzip: gzipSync(artifact, { level: 9 }).length,
    transformed: report.fork?.transformedFunctions,
    sites: report.fork?.sites,
    splits: report.fork?.splitCopies,
    outlines: report.fork?.outlinedFunctions,
  })
  return new WebAssembly.Module(artifact)
}

function pair(source: string, work: string) {
  const bytes = readFileSync(source)
  const transformed = prepare(bytes, work, true)
  renameImport(bytes, intrinsic, control, suspend)
  return { transformed, plain: prepare(bytes, work, false) }
}

function run(module: WebAssembly.Module, root: string, args: string[]) {
  const out = resolve(root, "../stdout")
  const err = resolve(root, "../stderr")
  const stdout = openSync(out, "w")
  const stderr = openSync(err, "w")
  try {
    const status = execute(module, root, args, stdout, stderr)
    return { status, stdout: readFileSync(out), stderr: readFileSync(err) }
  } finally {
    closeSync(stdout)
    closeSync(stderr)
  }
}

function reportRow(row: Row, expected: ReturnType<typeof run>) {
  const { status, stdout, stderr } = expected
  if (dashOnly) {
    console.log(JSON.stringify([row.args[2], status, Array.from(stdout), Array.from(stderr)]))
    return
  }
  log("ok", row.label, row.stdout === undefined ? stdout.toString().trim() : "")
}

function differential(inputs: string, work: string, name: Program, rows: readonly Row[]) {
  log(name)
  const { plain, transformed } = pair(resolve(inputs, `${name}.wasm`), work)
  const root = (arm: string) => {
    const dir = resolve(work, name, arm)
    mkdirSync(dir, { recursive: true })
    if (name === program.Python) cpSync(resolve(inputs, "python-files"), dir, { recursive: true })
    return dir
  }
  const baseline = root("plain")
  const candidate = root("transformed")
  let passed = 0
  for (const row of rows) {
    try {
      const expected = run(plain, baseline, row.args)
      const actual = run(transformed, candidate, row.args)
      assert.deepEqual(actual, expected)
      assert.equal(expected.status, row.status, expected.stderr.toString())
      if (row.stdout !== undefined) assert.deepEqual(expected.stdout, Buffer.from(row.stdout))
      reportRow(row, expected)
      passed++
    } catch (error) {
      console.error("FAIL", row.label, error)
    }
  }
  log(`${name}: ${passed}/${rows.length} passed`)
  return passed
}

function test(inputs: string) {
  const work = mkdtempSync(resolve(tmpdir(), "wafflify-differential-"))
  try {
    const dash = differential(inputs, work, program.Dash, dashRows)
    assert.ok(dashRows.length >= 48)
    if (dashOnly) return assert.equal(dash, dashRows.length)
    const python = differential(inputs, work, program.Python, pythonRows)
    assert.ok(pythonRows.length > 0)
    assert.equal(dash + python, dashRows.length + pythonRows.length)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

assert.ok(dir, "Pass build or test and a fixture directory")
switch (command) {
  case "build":
    assert.ok(selected === undefined || selected === program.Dash || selected === program.Python)
    for (const name of selected ? [selected] : Object.values(program))
      await buildInputs(resolve(dir), name)
    break
  case "test":
    assert.ok(selected === undefined || dashOnly)
    test(resolve(dir))
    break
  default:
    assert.fail("Expected build or test")
}

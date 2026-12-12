import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  compilePythonWasi,
  familyTargetRoot,
  stagePythonPayload,
  withPythonWorkspace,
} from "./build-python.ts"
import { preparedModuleSuffix, preparedReference } from "../../../tools/program-preparation.ts"
import { wafflifyPreparation } from "../../../tools/program-wafflify.ts"

// Configures, compiles and links python.wasm against the pinned Waffle sysroot, verifies the
// guest, prepares it with the wafflify CLI, and writes it with its prepared receipt module, the
// stdlib manifest and payload tree into OUTPUT, the layout the browser gates serve from
// `assets/`. The assets carry no producer receipt and are not qualified: releases stage a
// qualified artifact with scripts/stage-assets.ts instead.
const [destination, parent] = process.argv.slice(2)
assert.ok(destination, "Usage: node scripts/build-test-assets.ts OUTPUT [WORK_PARENT]")
const output = resolve(destination)
assert.ok(!existsSync(output), `Test asset output already exists: ${output}`)
await withPythonWorkspace(resolve(parent ?? familyTargetRoot), async (work) => {
  const { initialLib, host, guest } = await compilePythonWasi(work)
  mkdirSync(output, { recursive: true })
  try {
    const { bytes, operation } = wafflifyPreparation.prepare(readFileSync(guest))
    writeFileSync(resolve(output, "python.wasm"), bytes)
    writeFileSync(
      resolve(output, `python${preparedModuleSuffix}`),
      preparedReference("python", operation.receipt),
    )
    stagePythonPayload(initialLib, host, output)
  } catch (error) {
    rmSync(output, { recursive: true, force: true })
    throw error
  }
})
console.log(`Linked, verified and wrote unqualified Python test assets to ${output}`)

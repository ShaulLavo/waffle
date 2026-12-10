import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import {
  compilePythonWasi,
  familyTargetRoot,
  stagePythonPayload,
  withPythonWorkspace,
} from "./build-python.ts";

// Configures, compiles and links python.wasm against the pinned Waffle sysroot, verifies the
// guest, and writes it with the stdlib manifest and payload tree into OUTPUT, the layout the
// browser gates serve from `assets/`. The assets carry no producer receipt and are not
// qualified: releases stage a qualified artifact with scripts/stage-assets.ts instead.
const [destination, parent] = process.argv.slice(2);
assert.ok(destination, "Usage: node scripts/build-test-assets.ts OUTPUT [WORK_PARENT]");
const output = resolve(destination);
assert.ok(!existsSync(output), `Test asset output already exists: ${output}`);
await withPythonWorkspace(resolve(parent ?? familyTargetRoot), async (work) => {
  const { initialLib, host, guest } = await compilePythonWasi(work);
  mkdirSync(output, { recursive: true });
  try {
    copyFileSync(guest, resolve(output, "python.wasm"));
    stagePythonPayload(initialLib, host, output);
  } catch (error) {
    rmSync(output, { recursive: true, force: true });
    throw error;
  }
});
console.log(`Linked, verified and wrote unqualified Python test assets to ${output}`);

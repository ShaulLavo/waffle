import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { pythonStartupRouteId } from "./build-python.ts";
import { pythonSource } from "./python-source.ts";
import { verifyPythonReceipt } from "./stage-assets.ts";

test("staging requires an accepted receipt and exact shared command-cwd provenance", () => {
  const parent = resolve(import.meta.dirname, "../.build");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(resolve(parent, "receipt-test-"));
  const put = (source: unknown) => {
    const bytes = JSON.stringify(source);
    writeFileSync(resolve(root, "python-build.json"), bytes);
    return createHash("sha256").update(bytes).digest("hex");
  };
  try {
    const receipt = {
      cpython: pythonSource.revision,
      source: pythonSource,
      appliedPatches: [],
      startupRouteId: pythonStartupRouteId,
      commandCwd: "shared",
      payloadFiles: 2650,
      waffle: "original-producer-runtime",
    };
    const accepted = put(receipt);
    assert.equal(verifyPythonReceipt(root, accepted).waffle, "original-producer-runtime");
    assert.throws(() => verifyPythonReceipt(root, "0".repeat(64)), /receipt SHA-256/);
    const legacyPatch = put({
      ...receipt,
      sourcePatch: { path: "patches/cpython-wasi-cwd.patch", sha256: "wrong" },
    });
    assert.throws(() => verifyPythonReceipt(root, legacyPatch), /Legacy CPython PWD startup patch/);
    const modifiedSource = put({
      ...receipt,
      appliedPatches: [{ path: "patches/extra.patch" }],
    });
    assert.throws(() => verifyPythonReceipt(root, modifiedSource), /unmodified CPython source/);
    const wrongCwd = put({ ...receipt, commandCwd: "none" });
    assert.throws(() => verifyPythonReceipt(root, wrongCwd), /shared command-cwd startup/);
    const pruned = put({ ...receipt, payloadFiles: 2649 });
    assert.throws(() => verifyPythonReceipt(root, pruned), /unpruned/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

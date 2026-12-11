// The first-party preparation step, run through the native `wafflify process` CLI.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { WAFFLIFY_REVISION } from "../packages/waffle/interrupt/prepared.ts";
import { INTERRUPT_REWRITER_REVISION } from "../packages/waffle/interrupt/rewriter-internal.ts";
import { cappedWasiFixture } from "../packages/python/scripts/wasi-artifact-fixture.ts";
import { stageProgram } from "./program-build-tools.ts";
import { validateProgramDerivation } from "./program-derivation.ts";
import { exportedFunctions, namedWasiFixture } from "./program-symbols-fixture.ts";
import {
  assertPreparedRevisions,
  preparedReceiptOf,
  preparedReference,
  wafflifyCacheIdentity,
  wafflifyPreparation,
  type WafflifyProcessOperation,
} from "./program-wafflify.ts";

function scratch(run: (directory: string) => void) {
  const parent = resolve(import.meta.dirname, "../.build");
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(resolve(parent, "wafflify-step-"));
  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function staged(directory: string, input: Uint8Array, emitSymbols = false) {
  const source = resolve(directory, "input.wasm");
  const output = resolve(directory, "dist/program.wasm");
  mkdirSync(resolve(directory, "dist"), { recursive: true });
  writeFileSync(source, input);
  const receipt = stageProgram(source, output, {}, undefined, {
    prepare: wafflifyPreparation,
    emitSymbols,
  });
  const [optimized, strip, step] = receipt.operations;
  assert.ok(optimized && strip && step && receipt.operations.length === 3);
  // The step's operation, as `wafflifyPreparation` records it.
  const prepared = step as WafflifyProcessOperation;
  return { receipt, output, bytes: readFileSync(output), optimized, strip, step: prepared };
}

test("staging prepares the stripped program and publishes its receipt module", () => {
  scratch((directory) => {
    const { receipt, output, bytes, strip, step } = staged(directory, cappedWasiFixture);
    assert.equal(step.operation, wafflifyPreparation.kind);
    assert.equal(step.revision, WAFFLIFY_REVISION);
    assert.equal(step.interruptRevision, INTERRUPT_REWRITER_REVISION);
    assert.deepEqual(step.receipt.source, strip.output);
    assert.deepEqual(step.receipt.output, receipt.output);
    assert.notDeepEqual(receipt.output, strip.output, "instrumentation changes the bytes");
    assert.deepEqual(preparedReceiptOf(receipt), step.receipt);
    validateProgramDerivation(receipt, bytes, undefined, undefined, wafflifyPreparation);
    assert.equal(
      readFileSync(output.replace(/\.wasm$/, "-prepared.ts"), "utf8"),
      preparedReference("program", step.receipt),
    );
  });
});

test("the step's validator refuses another tool, rewriter, receipt or profile", () => {
  scratch((directory) => {
    const { receipt, bytes, optimized, strip, step } = staged(directory, cappedWasiFixture);
    const zero = { bytes: 8, sha256: "0".repeat(64) };
    const changes: readonly [string, Record<string, unknown>, RegExp][] = [
      ["tool revision", { revision: WAFFLIFY_REVISION + 1 }, /Rebuild the program/],
      ["rewriter", { interruptRevision: INTERRUPT_REWRITER_REVISION - 1 }, /rewriter revision/],
      ["receipt source", { receipt: { ...step.receipt, source: zero } }, /receipt source/],
      ["receipt output", { receipt: { ...step.receipt, output: zero } }, /receipt output/],
      [
        "receipt profile",
        { receipt: { ...step.receipt, profile: "supervised-thread" } },
        /profile differs/,
      ],
      ["receipt shape", { receipt: { ...step.receipt, fork: "other" } }, /fork profile/],
    ];
    for (const [description, change, pattern] of changes)
      assert.throws(
        () =>
          validateProgramDerivation(
            { ...receipt, operations: [optimized, strip, { ...step, ...change }] },
            bytes,
            undefined,
            undefined,
            wafflifyPreparation,
          ),
        pattern,
        description,
      );
  });
});

test("a prepared program's symbols bind through the receipt's function map", () => {
  scratch((directory) => {
    const names = ["_start", "outer", "inner_trap"];
    const { receipt, output, bytes } = staged(directory, namedWasiFixture(names), true);
    const sidecar = readFileSync(output.replace(/\.wasm$/, "-symbols.json"));
    validateProgramDerivation(receipt, bytes, undefined, sidecar, wafflifyPreparation);
    const parsed = JSON.parse(sidecar.toString());
    const { functions, source } = preparedReceiptOf(receipt);
    assert.deepEqual(parsed.source, source);
    const sourceOf = (index: number) => {
      const run = functions.find(([first, , count]) => index >= first && index < first + count);
      assert.ok(run, `output function ${index} has a source`);
      return run[1] + index - run[0];
    };
    const exported = exportedFunctions(bytes);
    assert.equal(exported.size, names.length);
    for (const [name, index] of exported)
      assert.equal(
        parsed.names[sourceOf(index) - parsed.importedFunctions],
        names[Number(name.slice(1))],
        name,
      );
  });
});

test("release refuses a packed program prepared under another wafflify revision", () => {
  scratch((directory) => {
    const { receipt, optimized, strip, step } = staged(directory, cappedWasiFixture);
    const derivation = resolve(directory, "dist/program-program.json");
    const write = (value: unknown) => writeFileSync(derivation, JSON.stringify(value));
    assertPreparedRevisions(directory, "fixture");
    const stale = { ...step.receipt, revision: WAFFLIFY_REVISION + 1 };
    write({ ...receipt, operations: [optimized, strip, { ...step, receipt: stale }] });
    assert.throws(
      () => assertPreparedRevisions(directory, "fixture"),
      /dist\/program-program\.json was prepared by wafflify revision \d+, .*Rebuild fixture/,
    );
    write({ ...receipt, operations: [optimized, strip] });
    assert.throws(
      () => assertPreparedRevisions(directory, "fixture"),
      /prepared by wafflify revision none/,
    );
    write(receipt);
    assertPreparedRevisions(directory, "fixture");
  });
});

test("the step loads the runtime's source under Node, as the family builds run it", () => {
  // Node strips types without transforming them, so the runtime modules the step loads must use
  // erasable syntax only.
  const script = `const { wafflifyCacheIdentity } = await import(${JSON.stringify(
    new URL("./program-wafflify.ts", import.meta.url).href,
  )}); console.log(JSON.stringify(wafflifyCacheIdentity()));`;
  const output = execFileSync("node", ["--input-type=module", "--eval", script], {
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(output), wafflifyCacheIdentity());
  assert.deepEqual(wafflifyCacheIdentity(), {
    revision: WAFFLIFY_REVISION,
    interruptRevision: INTERRUPT_REWRITER_REVISION,
  });
});

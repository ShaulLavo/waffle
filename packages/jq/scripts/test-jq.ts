import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { jqCases, type JqCase } from "../tests/jq-cases.ts";
import { runEvaluator } from "../tests/evaluator-command.ts";
import { executeNative, readOracle, type JqObservation } from "../tests/record-jq-oracle.ts";
import { workspaceRoot } from "./build-config.ts";

const root = resolve(import.meta.dirname, "..");
const wasiHarness = resolve(workspaceRoot, "tools/program-wasi-command.ts");
const nativeIndex = process.argv.indexOf("--native");
const native = nativeIndex < 0 ? undefined : process.argv[nativeIndex + 1];
assert.ok(
  process.argv.length === 2 || (native && nativeIndex === 2 && process.argv.length === 4),
  "Use [--native <jq executable>]",
);
const oracle = readOracle();

function executeWasm(fixture: JqCase): JqObservation {
  const env = Object.entries(fixture.env ?? {}).flatMap(([key, value]) => [
    "--env",
    `${key}=${value}`,
  ]);
  const guest = resolve(root, "dist/jq.wasm");
  assert.ok(existsSync(guest), "Build dist/jq.wasm first");
  const result = runEvaluator({
    name: fixture.name,
    executable: process.execPath,
    args: ["--no-warnings=ExperimentalWarning", wasiHarness, "--cwd", "/", "--argv0", "jq"].concat(
      env,
      ["--", guest],
      fixture.args,
    ),
    input: fixture.stdin ?? "",
  });
  assert.equal(result.signal, null, fixture.name);
  assert.ok(typeof result.status === "number", fixture.name);
  return { exit: result.status, stdout: result.stdout, stderr: result.stderr };
}

function checkExact(actual: JqObservation, expected: JqObservation, label: string) {
  assert.equal(actual.exit, expected.exit, `${label}: exit; ${actual.stderr}`);
  assert.equal(actual.stdout, expected.stdout, `${label}: stdout`);
  assert.equal(actual.stderr, expected.stderr, `${label}: stderr`);
}

for (const fixture of jqCases) {
  const expected = oracle.cases[fixture.name];
  assert.ok(expected, `Missing oracle case: ${fixture.name}`);
  const actual = native ? executeNative(native, fixture) : executeWasm(fixture);
  checkExact(actual, expected, fixture.name);
}

console.log(
  `${native ? oracle.nativeVersion : "jq 1.8.2 WASI"}: ${jqCases.length} exact native-oracle cases passed`,
);

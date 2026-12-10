import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  buildNativeProgram,
  materializeTree,
  nativeRecording,
  runNative,
  sha256,
  writeNativeRecording,
} from "../../../tools/native-program-oracle.ts";
import {
  DdDestination,
  ddCases,
  ddIdentity,
  ddInputs,
  ddOutput,
  ddRecordingPath,
  ddSummary,
  type DdCase,
  type DdObservation,
} from "../tests/helpers/dd-cases.ts";
import { prepareUtilitiesSource } from "./prepare-utilities-source.ts";

// Records native uutils dd, built from the same patched source as the guest. Run after changing
// the utilities patch, Cargo.lock, the toolchain or the case matrix.
const packageRoot = resolve(import.meta.dirname, "..");
const workspaceRoot = resolve(packageRoot, "../..");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

prepareUtilitiesSource();
const binary = buildNativeProgram({
  cwd: workspaceRoot,
  cargoArgs: [
    "--manifest-path",
    resolve(packageRoot, "crates/utilities/Cargo.toml"),
    "--bin",
    "dd",
  ],
  targetDirectory: resolve(workspaceRoot, ".build/native-oracle/coreutils"),
  binary: "dd",
});
const inputs = ddInputs();
const scratch = mkdtempSync(resolve(process.env.DD_ORACLE_SCRATCH ?? tmpdir(), "dd-"));

function stdinFor(fixture: DdCase): Uint8Array {
  if (!fixture.piped) return new Uint8Array();
  const input = inputs[fixture.input];
  return typeof input === "string" ? encoder.encode(input) : input;
}

function record(fixture: DdCase): DdCase & DdObservation {
  const output = resolve(scratch, ddOutput);
  rmSync(output, { force: true });
  const run = runNative(binary, fixture.args, scratch, stdinFor(fixture));
  const written = fixture.destination === DdDestination.File ? readFileSync(output) : run.stdout;
  return {
    ...fixture,
    status: run.status,
    outputBytes: written.length,
    outputSha256: sha256(written),
    summary: ddSummary(decoder.decode(run.stderr)),
  };
}

try {
  materializeTree(scratch, inputs);
  const cases = ddCases.map(record);
  writeNativeRecording(ddRecordingPath, nativeRecording(ddIdentity(), cases));
  console.log(`Recorded ${cases.length} native dd cases: ${ddRecordingPath}`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

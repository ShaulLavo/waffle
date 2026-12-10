import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  buildNativeProgram,
  materializeTree,
  nativeRecording,
  runNative,
  writeNativeRecording,
} from "../../../tools/native-program-oracle.ts";
import {
  rgThreadCases,
  rgThreadIdentity,
  rgThreadRecordingPath,
  rgThreadTree,
  sortedLines,
  type RgThreadObservation,
} from "../tests/helpers/rg-thread-cases.ts";
import { prepareRipgrepSource } from "./build-rg.ts";
import { packageRoot } from "./build-config.ts";

// Records native ripgrep, built from the same patched source as the guest, over the generated
// parallel-search tree. Run after changing the patch, the toolchain or the case matrix.
const workspaceRoot = resolve(packageRoot, "../..");
const source = resolve(packageRoot, ".sources/ripgrep");
const output = rgThreadRecordingPath;
const decoder = new TextDecoder();

await prepareRipgrepSource();
const binary = buildNativeProgram({
  cwd: source,
  cargoArgs: ["--bin", "rg", "--no-default-features"],
  targetDirectory: resolve(workspaceRoot, ".build/native-oracle/ripgrep"),
  binary: "rg",
  env: { GIT_CEILING_DIRECTORIES: resolve(packageRoot, ".sources") },
});
const scratch = mkdtempSync(resolve(process.env.RG_ORACLE_SCRATCH ?? tmpdir(), "rg-threads-"));
try {
  materializeTree(scratch, rgThreadTree());
  const cases = rgThreadCases.map((fixture) => {
    const run = runNative(binary, fixture.args, scratch);
    const observation: RgThreadObservation = {
      status: run.status,
      sortedLines: sortedLines(decoder.decode(run.stdout)),
      stderr: decoder.decode(run.stderr),
    };
    return { ...fixture, ...observation };
  });
  writeNativeRecording(output, nativeRecording(rgThreadIdentity(), cases));
  console.log(`Recorded ${cases.length} native ripgrep cases: ${output}`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

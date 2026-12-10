import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  rgThreadCases,
  rgThreadRecording,
  rgThreadRecordingPath,
  rgThreadTree,
  type RgThreadRecording,
} from "../tests/helpers/rg-thread-cases.ts";

const saved = () => JSON.parse(readFileSync(rgThreadRecordingPath, "utf8")) as RgThreadRecording;

test("the native ripgrep recording matches the patched source and the case matrix", () => {
  const recording = rgThreadRecording();
  assert.equal(recording.cases.length, rgThreadCases.length);
  for (const recorded of recording.cases) {
    assert.deepEqual(recorded.sortedLines, recorded.sortedLines.toSorted(), recorded.name);
    assert.equal(recorded.stderr, "", recorded.name);
  }
});

test("the native file list is the generated tree without ignored and hidden files", () => {
  const listed = rgThreadRecording().cases.find(({ name }) => name === "file list");
  assert.ok(listed);
  const visible = Object.keys(rgThreadTree())
    .filter(
      (path) => !path.endsWith(".log") && !path.split("/").some((part) => part.startsWith(".")),
    )
    .map((path) => `./${path}`)
    .sort();
  assert.deepEqual(listed.sortedLines, visible);
});

test("a recording from other sources or another case matrix is refused", () => {
  const changes: Array<(recording: RgThreadRecording) => RgThreadRecording> = [
    (recording) => ({ ...recording, identity: { ...recording.identity, patchSha256: "0" } }),
    (recording) => ({ ...recording, identity: { ...recording.identity, toolchain: "1.0.0" } }),
    (recording) => ({ ...recording, cases: recording.cases.toReversed() }),
    (recording) => ({ ...recording, cases: recording.cases.slice(1) }),
    (recording) => ({
      ...recording,
      cases: recording.cases.map((entry, index) =>
        index === 0 ? { ...entry, args: entry.args.concat(["--sort", "path"]) } : entry,
      ),
    }),
  ];
  for (const change of changes) assert.throws(() => rgThreadRecording(change(saved())));
});

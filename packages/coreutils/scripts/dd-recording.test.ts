import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  ddCases,
  ddInputs,
  ddRecording,
  ddRecordingPath,
  type DdRecording,
} from "../tests/helpers/dd-cases.ts";

const saved = () => JSON.parse(readFileSync(ddRecordingPath, "utf8")) as DdRecording;
const SHA256 = /^[a-f0-9]{64}$/;

test("the native dd recording matches the patched source and the case matrix", () => {
  const recording = ddRecording();
  assert.equal(recording.cases.length, ddCases.length);
  for (const recorded of recording.cases) {
    assert.equal(recorded.status, 0, recorded.name);
    assert.match(recorded.outputSha256, SHA256, recorded.name);
    assert.ok(recorded.summary.length >= 2, `${recorded.name}: no final record counts`);
  }
});

test("a plain native block copy reproduces its input", () => {
  const copy = ddRecording().cases.find(({ name }) => name === "block copy");
  assert.ok(copy);
  const input = ddInputs()[copy.input];
  assert.equal(copy.outputBytes, input.length);
});

test("a dd recording from other sources or another case matrix is refused", () => {
  const changes: Array<(recording: DdRecording) => DdRecording> = [
    (recording) => ({ ...recording, identity: { ...recording.identity, patchSha256: "0" } }),
    (recording) => ({ ...recording, identity: { ...recording.identity, cargoLockSha256: "0" } }),
    (recording) => ({ ...recording, cases: recording.cases.toReversed() }),
    (recording) => ({
      ...recording,
      cases: recording.cases.map((entry, index) =>
        index === 0 ? { ...entry, piped: !entry.piped } : entry,
      ),
    }),
    (recording) => ({
      ...recording,
      cases: recording.cases.map((entry, index) =>
        index === 0 ? { ...entry, args: entry.args.concat(["conv=lcase"]) } : entry,
      ),
    }),
  ];
  for (const change of changes) assert.throws(() => ddRecording(change(saved())));
});

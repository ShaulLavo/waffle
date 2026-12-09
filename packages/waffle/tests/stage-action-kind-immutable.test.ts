import { expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.js";
import { StageActionKind } from "../vfs/kernel/stage-action-kind.js";
import { parseSpawnRequestJson } from "../proc/owner/spawn-action-parse.js";

const encoder = new TextEncoder();

function spawnWith(fileActions: readonly object[]): Uint8Array {
  return encoder.encode(
    JSON.stringify({
      executable: "/bin/tool",
      argv: ["tool"],
      env: {},
      cwd: "/",
      job: 0,
      exactDescriptors: true,
      fileActions,
    }),
  );
}

// Guest JavaScript shares the Worker realm and can import the same module, so it must not be able
// to rewrite a discriminant the spawn parser reads.
test("guest code cannot rewrite the staged file-action kinds", () => {
  expect(Object.isFrozen(StageActionKind)).toBe(true);
  const guestTable = StageActionKind as Record<string, string>;
  for (const key of Object.keys(guestTable)) {
    expect(() => {
      guestTable[key] = "hijacked";
    }).toThrow(TypeError);
  }
  const request = parseSpawnRequestJson(
    spawnWith([
      { kind: "dup2", oldFd: 3, newFd: 4 },
      { kind: "chdir", path: "/tmp" },
      { kind: "closefrom", lowFd: 5 },
    ]),
    new DescriptorTable(),
  );
  expect(request.fileActions?.map((action) => action.kind)).toEqual(["dup2", "chdir", "closefrom"]);
});

import { expect, test } from "bun:test";
import {
  ForkExitMode,
  forkExitModeFromWire,
  forkExitModeToWire,
} from "../vfs/kernel/fork-exit-mode.ts";

test("each fork exit mode survives the authority lane word and keeps its numeric encoding", () => {
  expect(forkExitModeToWire(ForkExitMode.EXIT)).toBe(0);
  expect(forkExitModeToWire(ForkExitMode.EXEC_COMMIT)).toBe(1);
  expect(forkExitModeFromWire(0)).toBe(ForkExitMode.EXIT);
  expect(forkExitModeFromWire(1)).toBe(ForkExitMode.EXEC_COMMIT);
});

test("a lane word no fork exit mode uses decodes to nothing", () => {
  expect(forkExitModeFromWire(2)).toBeUndefined();
  expect(forkExitModeFromWire(-1)).toBeUndefined();
});

import { existsSync } from "node:fs";
import { test } from "bun:test";

test("blocks until the file STALL_RELEASE names exists, then passes", () => {
  const release = process.env.STALL_RELEASE;
  if (!release) throw new Error("STALL_RELEASE is not set");
  // Short waits that leave no progress mark: the run counts as stalled until the release.
  const cell = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(release)) Atomics.wait(cell, 0, 0, 50);
}, 600_000);

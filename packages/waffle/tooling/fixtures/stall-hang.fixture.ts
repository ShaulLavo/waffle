import { writeFileSync } from "node:fs";
import { test } from "bun:test";
import { startOwned } from "../../scripts/owned-command.ts";

test("blocks its thread forever", () => {
  // A child behind a shell, and an owned command in a process group of its own: the reporter
  // must retire both with the run.
  Bun.spawnSync(["/bin/sh", "-c", "/bin/sleep 600 >/dev/null 2>&1 &"]);
  void startOwned(["/bin/sleep", "600"], { timeoutMs: 600_000 }).result;
  if (process.env.STALL_READY) writeFileSync(process.env.STALL_READY, "");
  // An untimed wait nobody ends: Bun's per-test timeout cannot interrupt it.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});

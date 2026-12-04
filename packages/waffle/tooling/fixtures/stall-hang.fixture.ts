import { writeFileSync } from "node:fs";
import { test } from "bun:test";

test("blocks its thread forever", () => {
  // A child behind a shell, which the reporter must retire with the run.
  Bun.spawnSync(["/bin/sh", "-c", "/bin/sleep 600 >/dev/null 2>&1 &"]);
  if (process.env.STALL_READY) writeFileSync(process.env.STALL_READY, "");
  // An untimed wait nobody ends: Bun's per-test timeout cannot interrupt it.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});

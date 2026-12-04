import { expect, test } from "bun:test";

test("finishes", () => {
  // A child behind a shell, which the reporter must retire after the pass.
  Bun.spawnSync(["/bin/sh", "-c", "/bin/sleep 600 >/dev/null 2>&1 &"]);
  expect(1 + 1).toBe(2);
});

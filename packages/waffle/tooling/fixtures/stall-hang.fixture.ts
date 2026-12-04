import { test } from "bun:test";

test("blocks its thread forever", () => {
  // An untimed wait nobody ends: Bun's per-test timeout cannot interrupt it.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});

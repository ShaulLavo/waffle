import { expect, test } from "bun:test";
import { networkSize } from "../tooling/network-size.js";

test("measures the Wasm, translated JavaScript and both network loaders", async () => {
  const size = await networkSize();
  for (const bytes of Object.values(size)) expect(bytes).toBeGreaterThan(0);
});

import { expect, test } from "bun:test";
import { INTERRUPT_REWRITER_REVISION } from "../interrupt/rewriter-internal.js";

const PINNED_SOURCES = [
  "interrupt/rewriter-internal.ts",
  "memory/limits.ts",
  "core/preview1-abi.ts",
  "memory/wasm-format.ts",
  "core/interrupt-profile.ts",
] as const;

async function sha256(relativePath: string): Promise<string> {
  const bytes = await Bun.file(new URL(`../${relativePath}`, import.meta.url)).bytes();
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

test("the persistent interrupt revision pins the exact admission implementation", async () => {
  const hashes = Object.fromEntries(
    await Promise.all(PINNED_SOURCES.map(async (path) => [path, await sha256(path)] as const)),
  );
  expect(
    { revision: INTERRUPT_REWRITER_REVISION, hashes },
    "Bump INTERRUPT_REWRITER_REVISION and update its pinned hashes after any rewriter or limits-decoder edit",
  ).toEqual({
    revision: 32,
    hashes: {
      "interrupt/rewriter-internal.ts":
        "ee3030dfce997c98e19d2c05793ceb314ff5587e6814e55746fbad95046245a4",
      "memory/limits.ts": "28f46d96ba47f59c141d447620ca36a75a6c925ad81a8f277e3a6e7adf24daad",
      "core/preview1-abi.ts": "cabdba13548427dce2798c1f851e7ca3f2ed073889ef4dc773d761aa20537e55",
      "core/interrupt-profile.ts":
        "8d1cbffaf2c2aa903fc8e2937966655227b0fa019c1ea5f8042d8ba22617fe4f",
      "memory/wasm-format.ts": "3c494b5c1f87488dd38126c6d31a990b6b5a1251a9b668ea41031d0df8f58103",
    },
  });
});

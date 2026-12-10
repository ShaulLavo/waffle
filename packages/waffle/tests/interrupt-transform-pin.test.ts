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
    revision: 31,
    hashes: {
      "interrupt/rewriter-internal.ts":
        "d0cd211a34aaf06107fe4b9529bd0e745d10bec9aea1b0039b750ef5b916c061",
      "memory/limits.ts": "28f46d96ba47f59c141d447620ca36a75a6c925ad81a8f277e3a6e7adf24daad",
      "core/preview1-abi.ts": "3add6222893c53bcacbcbd4cf718567474166095ab8031ae4ec967e6587ddf60",
      "core/interrupt-profile.ts":
        "8d1cbffaf2c2aa903fc8e2937966655227b0fa019c1ea5f8042d8ba22617fe4f",
      "memory/wasm-format.ts": "58491f0750eada6063dea34102383892fe38e2ace1830f6803991e6291af02c9",
    },
  });
});

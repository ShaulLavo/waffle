import { expect, test } from "bun:test";
import { INTERRUPT_REWRITER_REVISION } from "../interrupt/rewriter-internal.js";

const PINNED_SOURCES = [
  "interrupt/rewriter-internal.ts",
  "memory/limits.ts",
  "core/preview1-abi.ts",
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
    revision: 20,
    hashes: {
      "interrupt/rewriter-internal.ts":
        "f29e7815c04c97069832ead5e00bcff8b7e8b1037b41009dba8b0cc400d60acd",
      "memory/limits.ts": "28f46d96ba47f59c141d447620ca36a75a6c925ad81a8f277e3a6e7adf24daad",
      "core/preview1-abi.ts": "d406989c1bd6b482bf7969388c291e6191edad2ec3b786ed0f5be954e0ec580d",
    },
  });
});

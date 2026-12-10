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
        "f5ac13903d04095a0fc0449f92b4184ef3e2d2d75b0814be772b635dc1f65fca",
      "memory/limits.ts": "28f46d96ba47f59c141d447620ca36a75a6c925ad81a8f277e3a6e7adf24daad",
      "core/preview1-abi.ts": "3fe2535778824f133eac882a2a6d9b274d90ab113c74713ce7f87943fcc944db",
      "core/interrupt-profile.ts":
        "8d1cbffaf2c2aa903fc8e2937966655227b0fa019c1ea5f8042d8ba22617fe4f",
      "memory/wasm-format.ts": "e9bb376656a734e52e1743dc3bda17f90e7fcc935b7cc41903813102eb9abd36",
    },
  });
});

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
    revision: 24,
    hashes: {
      "interrupt/rewriter-internal.ts":
        "6ed98bf443eeddd063dbb07cb6fa8d2a2750ee4ff3716e64f7c28be1ac1c509d",
      "memory/limits.ts": "28f46d96ba47f59c141d447620ca36a75a6c925ad81a8f277e3a6e7adf24daad",
      "core/preview1-abi.ts": "026e195f96130095e25b223c2fc0e76352e1cccf222bd337c24f0e6137804d2c",
      "core/interrupt-profile.ts":
        "b4a845cd93b9643dcb755fb6786cd3e76badad0375e617dffe02ab4569d1eff8",
      "memory/wasm-format.ts": "caf5992f0d2d3f06aec3de6e121cd4930b4a34918ce736125a111882ad402217",
    },
  });
});

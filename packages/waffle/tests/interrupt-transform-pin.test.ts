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
    revision: 33,
    hashes: {
      "interrupt/rewriter-internal.ts":
        "7c2de0db0a4cd8e31d36f70aa6cb59edfd7909fe21276457fcc124be1fdef4f2",
      "memory/limits.ts": "28f46d96ba47f59c141d447620ca36a75a6c925ad81a8f277e3a6e7adf24daad",
      "core/preview1-abi.ts": "cabdba13548427dce2798c1f851e7ca3f2ed073889ef4dc773d761aa20537e55",
      "core/interrupt-profile.ts":
        "8d1cbffaf2c2aa903fc8e2937966655227b0fa019c1ea5f8042d8ba22617fe4f",
      "memory/wasm-format.ts": "1aa8036fe87d1dc91ed5e39e9f514eef37205c09ee069f6de2bbb4ef1e56f467",
    },
  });
});

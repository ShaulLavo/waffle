import { expect, test } from "bun:test"
import { INTERRUPT_REWRITER_REVISION } from "../interrupt/rewriter-internal.js"

const PINNED_SOURCES = [
  "interrupt/rewriter-internal.ts",
  "memory/limits.ts",
  "core/preview1-abi.ts",
  "memory/wasm-format.ts",
  "core/interrupt-profile.ts",
] as const

async function sha256(relativePath: string): Promise<string> {
  const bytes = await Bun.file(new URL(`../${relativePath}`, import.meta.url)).bytes()
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
}

test("the persistent interrupt revision pins the exact admission implementation", async () => {
  const hashes = Object.fromEntries(
    await Promise.all(PINNED_SOURCES.map(async (path) => [path, await sha256(path)] as const)),
  )
  expect(
    { revision: INTERRUPT_REWRITER_REVISION, hashes },
    "Bump INTERRUPT_REWRITER_REVISION and update its pinned hashes after any rewriter or limits-decoder edit",
  ).toEqual({
    revision: 37,
    hashes: {
      "interrupt/rewriter-internal.ts":
        "f968a3fee9e79c2dc46a32ba4abdbf823ec04b94f76ede24e0d6049fc077410f",
      "memory/limits.ts": "efe9b6b4f1d38b71b3399ef71ab2297d4e91c95ec6db7df514664ba4bc9ceb90",
      "core/preview1-abi.ts": "12ad038d0bd64c3fd02ee2a3d8a64ecf10eaa68fd6b671cc16e35c05dae740e4",
      "core/interrupt-profile.ts":
        "e5644d0f8b9ee8b8ecba284d5bc451fd8f16cc38f1ff0e6a805bc21ee957a382",
      "memory/wasm-format.ts": "bc83e2faed01c8007a09b9e3875c47ba300f40791fc85c83a5664a776f047fb0",
    },
  })
})

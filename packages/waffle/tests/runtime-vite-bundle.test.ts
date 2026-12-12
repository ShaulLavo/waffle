import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { build } from "vite"

// Vite copies a file named by a bare `new URL("<path>", import.meta.url)` into the build verbatim,
// or inlines it as a data URL in library mode. Only `new Worker(new URL(...), {...})` becomes a
// JavaScript Worker chunk. A raw TypeScript asset is dead weight, and a broken Worker if loaded.
const RAW_TYPESCRIPT_DATA_URL = "data:video/mp2t"
// Each case bundles the runtime and its Workers. On a busy runner the build can exceed Bun's 5 s default.
const BUILD_TIMEOUT_MS = 30_000

for (const [kind, entry] of [
  ["source", "index.ts"],
  ["prepared Node", "dist/index.js"],
] as const) {
  test(
    `a Vite build of the ${kind} runtime entry emits no raw TypeScript`,
    async () => {
      const result = await build({
        configFile: false,
        logLevel: "silent",
        root: resolve(import.meta.dir, ".."),
        build: {
          write: false,
          minify: false,
          lib: { entry, formats: ["es"], fileName: "runtime" },
        },
      })
      const results = Array.isArray(result) ? result : [result]
      const outputs = results.flatMap((output) => ("output" in output ? output.output : []))
      const names = outputs.map((output) => output.fileName)
      expect(names).toContain("runtime.js")
      expect(names.some((name) => /^assets\/fs-worker-.*\.js$/.test(name))).toBe(true)
      expect(names.some((name) => /^assets\/opfs-io-worker-.*\.js$/.test(name))).toBe(true)
      expect(names.filter((name) => /\.m?ts$/.test(name))).toEqual([])
      const inlined = outputs.filter((output) => {
        const code = output.type === "chunk" ? output.code : String(output.source)
        return code.includes(RAW_TYPESCRIPT_DATA_URL)
      })
      expect(inlined.map((output) => output.fileName)).toEqual([])
    },
    BUILD_TIMEOUT_MS,
  )
}

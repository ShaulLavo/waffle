import { expect, test, setDefaultTimeout } from "bun:test";
import { resolve } from "node:path";
import { build } from "vite";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

// Vite copies a file named by a bare `new URL("<path>", import.meta.url)` into the build verbatim,
// or inlines it as a data URL in library mode. Only `new Worker(new URL(...), {...})` becomes a
// JavaScript Worker chunk. A raw TypeScript asset is dead weight, and a broken Worker if loaded.
const RAW_TYPESCRIPT_DATA_URL = "data:video/mp2t";

for (const [kind, entry] of [
  ["source", "index.ts"],
  ["prepared Node", "dist/index.js"],
] as const) {
  test(`a Vite build of the ${kind} runtime entry emits no raw TypeScript`, async () => {
    const result = await build({
      configFile: false,
      logLevel: "silent",
      root: resolve(import.meta.dir, ".."),
      build: { write: false, minify: false, lib: { entry, formats: ["es"], fileName: "runtime" } },
    });
    const results = Array.isArray(result) ? result : [result];
    const outputs = results.flatMap((output) => ("output" in output ? output.output : []));
    const names = outputs.map((output) => output.fileName);
    expect(names).toContain("runtime.js");
    expect(names.some((name) => /^assets\/fs-worker-.*\.js$/.test(name))).toBe(true);
    expect(names.some((name) => /^assets\/opfs-io-worker-.*\.js$/.test(name))).toBe(true);
    expect(names.filter((name) => /\.m?ts$/.test(name))).toEqual([]);
    const inlined = outputs.filter((output) => {
      const code = output.type === "chunk" ? output.code : String(output.source);
      return code.includes(RAW_TYPESCRIPT_DATA_URL);
    });
    expect(inlined.map((output) => output.fileName)).toEqual([]);
  });
}

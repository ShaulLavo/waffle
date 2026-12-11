import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import type { PosixModeRun } from "./posix-modes-runtime.js"

// The posix-modes C program on real Waffle Workers in each browser engine, compared with the
// lines it prints on Linux. `bun run test:libc` builds it; pass its fixture directory in
// WAFFLE_LIBC_FIXTURES.
const fixtures = process.env.WAFFLE_LIBC_FIXTURES
if (!fixtures) throw new Error("set WAFFLE_LIBC_FIXTURES to the test:libc fixture directory")
const wasm = join(fixtures, "posix-modes.wasm")

await runIsolatedPages({
  label: "posix-modes-browser",
  scratchRoot: resolve(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir()),
  scratchPrefix: "wposix-modes-",
  port: 0,
  sources: {
    "/tests.js": "posix-modes-runtime.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
  },
  route(path, headers) {
    if (path !== "/posix-modes.wasm") return undefined
    return new Response(Bun.file(wasm), {
      headers: { ...headers, "content-type": "application/wasm" },
    })
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  parallelEngines: true,
  async evaluate(page) {
    const { runs, mismatches } = await page.evaluate(async () => {
      const path = "/tests.js"
      const fixture: typeof import("./posix-modes-runtime.js") = await import(path)
      const source = new Uint8Array(await (await fetch("/posix-modes.wasm")).arrayBuffer())
      const runs: PosixModeRun[] = await fixture.runPosixModeCases(source, "/preview1-worker.js", {
        fs: "/fs-worker.js",
        processOwner: "/process-owner-worker.js",
      })
      return { runs, mismatches: fixture.posixModeMismatches(runs) }
    })
    const engine = page.context().browser()?.browserType().name()
    console.log(JSON.stringify({ engine, cases: runs.map((run) => run.name), mismatches }))
    if (mismatches.length) throw new Error(`${engine}:\n${mismatches.join("\n")}`)
    return { engine }
  },
})

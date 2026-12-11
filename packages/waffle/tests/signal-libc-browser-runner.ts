import { tmpdir } from "node:os"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import { runtimeSignalCases } from "./signal-libc-runtime.js"

// tests/fixtures/signal-guest.c, linked against Waffle's libc, on real runtime Workers in each
// engine: the page's process owner, preview1 Workers and the kernel's signal cells. Each case
// must print and end exactly as it does natively on Linux, and abort-guest.c linked as a Waffle
// command must end with SIGABRT.
const fixtures = process.env.WAFFLE_LIBC_FIXTURES
if (!fixtures) throw new Error("set WAFFLE_LIBC_FIXTURES to the built libc fixture directory")
const guests = new Map(
  ["signal-guest.wasm", "abort-command.wasm"].map((name) => [
    `/${name}`,
    readFileSync(join(fixtures, name)),
  ]),
)

await runIsolatedPages({
  label: "signal-libc-browser",
  scratchRoot: resolve(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()),
  scratchPrefix: "wsignal-libc-",
  port: 0,
  sources: {
    "/signal-page.js": "signal-libc-runtime.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
  },
  route: (path, headers) => {
    const wasm = guests.get(path)
    if (!wasm) return undefined
    return new Response(wasm, { headers: { ...headers, "content-type": "application/wasm" } })
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  parallelEngines: true,
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name()
    const results = await page.evaluate(async () => {
      const path = "/signal-page.js"
      const page: typeof import("./signal-libc-runtime.js") = await import(path)
      const load = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer())
      const guests = {
        signals: await load("/signal-guest.wasm"),
        abortCommand: await load("/abort-command.wasm"),
      }
      return page.runSignalCases(guests, {
        workers: {
          fs: "/fs-worker.js",
          processOwner: "/process-owner-worker.js",
          preview1: "/preview1-worker.js",
          notification: "/notification-worker.js",
        },
        filesystem: { storage: "memory" },
      })
    })
    console.log(JSON.stringify({ engine, results }))
    const expected = runtimeSignalCases.map(({ name, stdout, end }) => ({ name, stdout, end }))
    if (JSON.stringify(results) !== JSON.stringify(expected))
      throw new Error(`${engine}: signal cases differ from Linux: ${JSON.stringify(results)}`)
    return { engine, cases: results.length }
  },
})

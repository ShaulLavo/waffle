import { tmpdir } from "node:os"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import type { LibcFixtureReport } from "./libc-fixture-browser.js"

// Runs libc C fixtures on real Waffle Workers. `bun run test:libc` builds each fixture and runs
// it natively too; every engine must print the native output, `fixtures/<name>.expected`, and
// nothing on stderr.
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { fixture: { type: "string", multiple: true, default: [] } },
})
const directory = process.env.WAFFLE_LIBC_FIXTURES
if (!directory) throw new Error("set WAFFLE_LIBC_FIXTURES to the built libc fixture directory")
if (values.fixture.length === 0) throw new Error("pass at least one --fixture NAME")
const fixtures = values.fixture.map((name) => ({
  name,
  wasm: new Uint8Array(readFileSync(resolve(directory, `${name}.wasm`))),
  expected: readFileSync(resolve(import.meta.dirname, `fixtures/${name}.expected`), "utf8"),
}))

await runIsolatedPages({
  label: "libc-fixture-browser",
  scratchRoot: resolve(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()),
  scratchPrefix: "wlibc-fixture-",
  port: 0,
  sources: {
    "/tests.js": "libc-fixture-browser.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
  },
  route: (path, headers) => {
    const fixture = fixtures.find((candidate) => path === `/${candidate.name}.wasm`)
    if (!fixture) return undefined
    return new Response(fixture.wasm, {
      headers: { ...headers, "content-type": "application/wasm" },
    })
  },
  names: positionals.length > 0 ? positionals : Object.keys(engines),
  parallelEngines: true,
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name()
    const results = []
    for (const fixture of fixtures) {
      const report: LibcFixtureReport = await page.evaluate(async (name) => {
        const path = "/tests.js"
        const module: typeof import("./libc-fixture-browser.js") = await import(path)
        const source = new Uint8Array(await (await fetch(`/${name}.wasm`)).arrayBuffer())
        return module.runLibcFixture(name, source)
      }, fixture.name)
      console.log(JSON.stringify({ engine, fixture: fixture.name, exit: report.exit }))
      const exited = report.exit?.kind === "exited" && report.exit.code === 0
      if (!exited || report.stdout !== fixture.expected || report.stderr !== "")
        throw new Error(
          `${engine}: ${fixture.name} differs from native\n${report.stdout}\n${report.stderr}`,
        )
      results.push({ fixture: fixture.name, lines: report.stdout.split("\n").length - 1 })
    }
    return { engine, results }
  },
})

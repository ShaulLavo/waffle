import { tmpdir } from "node:os"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { DnsFlow, type DnsCaseReport } from "./dns-browser.js"
import { dnsCases } from "./dns-cases.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"

// Runs `libc-dns` on real Waffle Workers in each engine: musl's resolver asks the kernel
// forwarder, which forwards to in-page lab zones. `bun run test:libc` builds the fixture.
const directory = process.env.WAFFLE_LIBC_FIXTURES
if (!directory) throw new Error("set WAFFLE_LIBC_FIXTURES to the built libc fixture directory")
const wasm = new Uint8Array(readFileSync(resolve(directory, "libc-dns.wasm")))
const WASM_PATH = "/libc-dns.wasm"
const caseNames = dnsCases.map((dnsCase) => dnsCase.name).concat(Object.values(DnsFlow))

function exitedCleanly(exit: unknown): boolean {
  return (
    typeof exit === "object" &&
    exit !== null &&
    "kind" in exit &&
    "code" in exit &&
    exit.kind === "exited" &&
    exit.code === 0
  )
}

function check(engine: string | undefined, report: DnsCaseReport): void {
  const expected = dnsCases.find((candidate) => candidate.name === report.name)
  const stdout = expected?.runs.map((entry) => entry.stdout) ?? []
  const runsOk =
    report.exits.every(exitedCleanly) &&
    report.stderr.every((text) => text === "") &&
    JSON.stringify(report.stdout) === JSON.stringify(stdout)
  if (runsOk && report.problems.length === 0) return
  throw new Error(`${engine}: case ${report.name} failed: ${JSON.stringify(report)}`)
}

await runIsolatedPages({
  label: "dns-browser",
  scratchRoot: resolve(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()),
  scratchPrefix: "wdns-",
  port: 0,
  sources: {
    "/tests.js": "dns-browser.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
  },
  route: (path, headers) => {
    if (path !== WASM_PATH) return undefined
    return new Response(wasm, { headers: { ...headers, "content-type": "application/wasm" } })
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  parallelEngines: true,
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name()
    const results = []
    for (const name of caseNames) {
      const report: DnsCaseReport = await page.evaluate(
        async ([caseName, wasmPath]) => {
          const path = "/tests.js"
          const module: typeof import("./dns-browser.js") = await import(path)
          const source = new Uint8Array(await (await fetch(wasmPath)).arrayBuffer())
          return module.runDnsCase(caseName, source)
        },
        [name, WASM_PATH] as const,
      )
      console.log(JSON.stringify({ engine, case: name, problems: report.problems }))
      check(engine, report)
      results.push(name)
    }
    return { engine, results }
  },
})

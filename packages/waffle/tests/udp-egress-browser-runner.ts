import { tmpdir } from "node:os"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import type { UdpCaseReport } from "./udp-egress-browser.js"
import { udpCases } from "./udp-egress-cases.js"

// Runs `libc-udp-egress` on real Waffle Workers in each engine, with the datagram egress the
// Bun suite uses over an in-page transport. `bun run test:libc` builds the fixtures.
const directory = process.env.WAFFLE_LIBC_FIXTURES
if (!directory) throw new Error("set WAFFLE_LIBC_FIXTURES to the built libc fixture directory")
const wasm = {
  "/libc-udp-egress.wasm": new Uint8Array(readFileSync(resolve(directory, "libc-udp-egress.wasm"))),
  "/libc-egress-spawner.wasm": new Uint8Array(
    readFileSync(resolve(directory, "libc-egress-spawner.wasm")),
  ),
} as const
type WasmPath = keyof typeof wasm

function check(engine: string | undefined, report: UdpCaseReport): void {
  const expected = udpCases.find((candidate) => candidate.name === report.name)!
  const exited =
    typeof report.exit === "object" &&
    report.exit !== null &&
    "kind" in report.exit &&
    "code" in report.exit &&
    report.exit.kind === "exited" &&
    report.exit.code === 0
  const tagsMatch = JSON.stringify(report.tags) === JSON.stringify(expected.tags)
  if (
    exited &&
    report.stdout === expected.stdout &&
    report.stderr === "" &&
    tagsMatch &&
    report.closed
  )
    return
  throw new Error(`${engine}: case ${report.name} failed: ${JSON.stringify(report)}`)
}

await runIsolatedPages({
  label: "udp-egress-browser",
  scratchRoot: resolve(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()),
  scratchPrefix: "wudp-egress-",
  port: 0,
  sources: {
    "/tests.js": "udp-egress-browser.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
  },
  route: (path, headers) => {
    if (!(path in wasm)) return undefined
    return new Response(wasm[path as WasmPath], {
      headers: { ...headers, "content-type": "application/wasm" },
    })
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  parallelEngines: true,
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name()
    const results = []
    for (const { name } of udpCases) {
      const report: UdpCaseReport = await page.evaluate(async (caseName) => {
        const path = "/tests.js"
        const module: typeof import("./udp-egress-browser.js") = await import(path)
        const load = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer())
        const [udp, spawner] = await Promise.all([
          load("/libc-udp-egress.wasm"),
          load("/libc-egress-spawner.wasm"),
        ])
        return module.runUdpEgressCase(caseName, udp, spawner)
      }, name)
      console.log(JSON.stringify({ engine, case: name, exit: report.exit, tags: report.tags }))
      check(engine, report)
      results.push(name)
    }
    return { engine, results }
  },
})

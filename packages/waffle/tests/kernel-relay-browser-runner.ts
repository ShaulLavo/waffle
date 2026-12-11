import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"

// The page answers the kernel's requests for shared memory in every engine: lane B of a process
// reads a synthetic file lane A opened, at the offset cell the page hands the kernel.

await runIsolatedPages({
  label: "kernel-relay-browser",
  scratchRoot: resolve(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir()),
  scratchPrefix: "wkernel-relay-",
  port: 0,
  sources: {
    "/tests.js": "kernel-relay-browser.ts",
    "/relay-lane.js": "fixtures/relay-lane-worker.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  parallelEngines: true,
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name()
    const report = await page.evaluate(async () => {
      const path = "/tests.js"
      const fixture: typeof import("./kernel-relay-browser.js") = await import(path)
      return fixture.cursorAcrossLanes()
    })
    console.log(JSON.stringify({ engine, case: "cursor across lanes", ...report }))
    const [first, second] = report.expected
    const found: string[] = []
    if (report.relayed.errno !== 0 || report.relayed.text !== first)
      found.push(`lane B read ${JSON.stringify(report.relayed)}, not ${JSON.stringify(first)}`)
    if (report.local.errno !== 0 || report.local.text !== second)
      found.push(`lane A read ${JSON.stringify(report.local)}, not ${JSON.stringify(second)}`)
    if (report.requested !== 1) found.push(`the kernel asked for ${report.requested} cursors`)
    if (found.length) throw new Error(`${engine}: ${found.join("; ")}`)
    return { engine, cases: 1 }
  },
})

import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"

// The page answers the kernel's requests for shared memory in every engine: lane B of a process
// reads a synthetic file lane A opened, at the offset cell the page hands the kernel. Two lanes in
// Workers then share a FIFO, whose pipe the page makes when the kernel asks.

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
    const fifo = await page.evaluate(async () => {
      const path = "/tests.js"
      const fixture: typeof import("./kernel-relay-browser.js") = await import(path)
      return fixture.fifoAcrossWorkers()
    })
    console.log(JSON.stringify({ engine, case: "fifo across workers", ...fifo }))
    const read = (result: { errno: number; text: string }, text: string) =>
      result.errno === 0 && result.text === text
    if (fifo.mkfifo !== 0) found.push(`mkfifo failed: errno ${fifo.mkfifo}`)
    if (fifo.opens.some((errno) => errno !== 0)) found.push(`the opens returned ${fifo.opens}`)
    if (!read(fifo.first, "one")) found.push(`the first read was ${JSON.stringify(fifo.first)}`)
    if (!fifo.waitedForSecond) found.push("the reader saw end of file with a writer open")
    if (!read(fifo.second, "two")) found.push(`the second read was ${JSON.stringify(fifo.second)}`)
    if (!read(fifo.end, "")) found.push(`the last read was ${JSON.stringify(fifo.end)}, not EOF`)
    if (fifo.created !== 1) found.push(`the kernel asked for ${fifo.created} FIFO pipes`)
    if (found.length) throw new Error(`${engine}: ${found.join("; ")}`)
    return { engine, cases: 2 }
  },
})

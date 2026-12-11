import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { compileProcessGroupGuests } from "./fixtures/process-groups-guests.js"
import { processGroupFailures, type ProcessGroupReports } from "./fixtures/process-groups-e2e.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"

// The process-group scenarios of tests/process-groups-real-worker.test.ts in real browsers,
// through the process owner Worker, page broker and preview1 Workers (docs/processes.md, "Process groups").
const guests = await compileProcessGroupGuests()

await runIsolatedPages({
  label: "process-groups-browser",
  scratchRoot: resolve(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir()),
  scratchPrefix: "wprocess-groups-",
  port: 0,
  sources: {
    "/tests.js": "fixtures/process-groups-e2e.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
  },
  route(path, headers) {
    if (path === "/guests.json") return Response.json(Object.keys(guests), { headers })
    if (!path.startsWith("/guest/")) return undefined
    const source = guests[path.slice("/guest".length)]
    return source ? new Response(source, { headers }) : undefined
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  async evaluate(page) {
    const reports: ProcessGroupReports = await page.evaluate(async () => {
      const path = "/tests.js"
      const fixture: typeof import("./fixtures/process-groups-e2e.js") = await import(path)
      const names = (await (await fetch("/guests.json")).json()) as string[]
      const loaded: Record<string, Uint8Array<ArrayBuffer>> = {}
      for (const name of names)
        loaded[name] = new Uint8Array(await (await fetch(`/guest${name}`)).arrayBuffer())
      return fixture.runProcessGroupScenarios({
        guests: loaded,
        fsWorker: "/fs-worker.js",
        processOwnerWorker: "/process-owner-worker.js",
        preview1Worker: "/preview1-worker.js",
      })
    })
    const engine = page.context().browser()?.browserType().name()
    console.log(JSON.stringify({ engine, reports }))
    const found = processGroupFailures(reports)
    if (found.length) throw new Error(`${engine}: ${found.join("; ")}`)
    return { engine }
  },
})

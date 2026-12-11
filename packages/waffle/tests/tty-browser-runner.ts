import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { compileTtyGuests } from "./fixtures/tty-guests.js"
import { ttyFailures, type TtyReports } from "./fixtures/tty-e2e.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"

const compiledGuests = await compileTtyGuests()
const targetEngines = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines)

await runIsolatedPages({
  label: "tty-browser",
  scratchRoot: resolve(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir()),
  scratchPrefix: "wtty-",
  port: 0,
  sources: {
    "/tty-e2e.js": "fixtures/tty-e2e.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
  },
  route(requestPath, headers) {
    if (requestPath === "/tty-guests.json") {
      return Response.json(Object.keys(compiledGuests), { headers })
    }
    if (!requestPath.startsWith("/tty-bin/")) return undefined
    const binary = compiledGuests[requestPath.slice("/tty-bin".length)]
    return binary ? new Response(binary, { headers }) : undefined
  },
  names: targetEngines,
  async evaluate(page) {
    const reports: TtyReports = await page.evaluate(async () => {
      const modUrl = "/tty-e2e.js"
      const e2e: typeof import("./fixtures/tty-e2e.js") = await import(modUrl)
      const manifest = (await (await fetch("/tty-guests.json")).json()) as string[]
      const guests: Record<string, Uint8Array<ArrayBuffer>> = {}
      for (const binaryPath of manifest) {
        guests[binaryPath] = new Uint8Array(
          await (await fetch(`/tty-bin${binaryPath}`)).arrayBuffer(),
        )
      }
      return e2e.runTtyScenarios({
        guests,
        fsWorker: "/fs-worker.js",
        processOwnerWorker: "/process-owner-worker.js",
        preview1Worker: "/preview1-worker.js",
      })
    })
    const engine = page.context().browser()?.browserType().name()
    console.log(JSON.stringify({ engine, reports }))
    const errors = ttyFailures(reports)
    if (errors.length > 0) throw new Error(`${engine}: ${errors.join("; ")}`)
    return { engine }
  },
})

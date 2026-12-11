import type { Page } from "playwright"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import { runtimeHostRoutes } from "./runtime-host-sources.js"
import { runtimeHostEntries } from "./runtime-host-entries.js"
import type { FastExitOptions } from "./fast-exit-browser.js"

// Guests that end right after start, through the real runtime and broker. A signal sent right
// after start can end the process before its Worker handles the bootstrap. If the broker then
// closed the peer of a port the bootstrap carried (filesystem lane, notification relay) and
// the Worker handled it anyway, Firefox would never finish the Worker's terminate(): the port
// waits forever to entangle and the Worker stays alive. Every terminated guest Worker must
// leave the page's worker list.
const runs = Number(process.env.FAST_EXIT_RUNS ?? 60)
const concurrency = Number(process.env.FAST_EXIT_CONCURRENCY ?? 8)
const pageBusyMs = Number(process.env.FAST_EXIT_PAGE_BUSY_MS ?? 5)
const cases = [
  { name: "exit", signal: 0, code: 0 },
  { name: "SIGINT after start", signal: 2, code: 2 },
  { name: "SIGKILL after start", signal: 9, code: 9 },
] as const
/** Generous cap for terminated Workers to leave the page's worker list. */
const retireCapMs = 15_000

const guestWorkers = (page: Page) =>
  page.workers().filter((worker) => {
    const path = new URL(worker.url(), page.url()).pathname
    return path === "/worker.js" || path === `/${runtimeHostEntries.preview1}`
  })

async function liveAfterRetirement(page: Page): Promise<number> {
  const limit = Date.now() + retireCapMs
  while (guestWorkers(page).length && Date.now() < limit)
    await new Promise((resolve) => setTimeout(resolve, 100))
  return guestWorkers(page).length
}

await runIsolatedPages({
  label: "fast-exit-browser",
  port: 0,
  sources: {
    "/tests.js": "fast-exit-browser.ts",
    "/worker.js": "fixtures/fast-exit-worker.ts",
    "/threads.js": "threads-runtime-browser.ts",
    ...runtimeHostRoutes,
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  parallelEngines: true,
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name()
    const found: string[] = []
    // Kill at the first post carrying the sibling's ports, before the image runs guest code.
    const sibling = await page.evaluate(async () => {
      const fixture: typeof import("./threads-runtime-browser.js") = await import(
        "/threads.js" as string
      )
      return fixture.runThreadsRuntime("kill-start")
    })
    let leaked = await liveAfterRetirement(page)
    console.log(
      JSON.stringify({ engine, case: "SIGKILL after sibling post", liveGuestWorkers: leaked }),
    )
    if (sibling.threadImages !== 1 || leaked) found.push("posted sibling did not retire")
    for (const { name, signal, code } of cases) {
      const options: FastExitOptions = { runs, concurrency, pageBusyMs, signal }
      const report = await page.evaluate(async (options) => {
        const path = "/tests.js"
        const fixture: typeof import("./fast-exit-browser.js") = await import(path)
        return fixture.fastExits(options)
      }, options)
      // Workers an earlier case leaked stay listed; count only this case's.
      const live = (await liveAfterRetirement(page)) - leaked
      leaked += live
      console.log(JSON.stringify({ engine, case: name, ...report, liveGuestWorkers: live }))
      if (report.codes[code] !== runs)
        found.push(`${name}: exit codes ${JSON.stringify(report.codes)}`)
      if (live) found.push(`${name}: ${live} of ${runs} terminated guest workers still alive`)
    }
    if (found.length) throw new Error(`${engine}: ${found.join("; ")}`)
    return { engine, runs, cases: cases.length + 1 }
  },
})

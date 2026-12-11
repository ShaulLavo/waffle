import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import type { DeliveryMode } from "./attachment-delivery-browser.js"

// A stopping image's attachment port (Addendum C §4.3, §4.4): the stop drains what the image
// counted within a bounded cap, so each payload is delivered or refused at once, whether the
// image is blocked in a wait or spinning; a stop with nothing outstanding costs nothing; and
// an attachment that never arrives is refused once the cap runs out.
const runs = Number(process.env.ATTACHMENT_DELIVERY_RUNS ?? 40)
const modes: readonly DeliveryMode[] = ["blocked", "spinning", "delivered", "missing"]

await runIsolatedPages({
  label: "attachment-delivery-browser",
  scratchRoot: resolve(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir()),
  scratchPrefix: "wattach-",
  port: 0,
  sources: {
    "/tests.js": "attachment-delivery-browser.ts",
    "/worker.js": "fixtures/attachment-delivery-worker.ts",
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name()
    const found: string[] = []
    for (const mode of modes) {
      const report = await page.evaluate(
        async (options) => {
          const path = "/tests.js"
          const fixture: typeof import("./attachment-delivery-browser.js") = await import(path)
          return fixture.deliveries(options)
        },
        { runs, mode },
      )
      console.log(JSON.stringify({ engine, mode, ...report }))
      if (report.failures.length) found.push(`${mode}: ${report.failures.join("; ")}`)
      if (mode === "missing" && report.refused !== runs)
        found.push(`${mode}: only ${report.refused} of ${runs} refused`)
      if (mode === "delivered" && report.delivered !== runs)
        found.push(`${mode}: only ${report.delivered} of ${runs} delivered`)
      // Delivery control: a drain that refused every launch would otherwise pass these modes.
      // A refusal is still a valid outcome once the cap runs out, as it may under heavy load.
      if ((mode === "blocked" || mode === "spinning") && report.delivered * 2 <= runs)
        found.push(`${mode}: only ${report.delivered} of ${runs} delivered`)
    }
    if (found.length) throw new Error(`${engine}: ${found.join("; ")}`)
    return { engine, runs }
  },
})

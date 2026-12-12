import { fileURLToPath } from "node:url"
import { runIsolatedPages } from "./isolated-page-runner.js"
import { runtimeHostRoutes } from "./runtime-host-sources.js"

const names = process.argv.slice(2)
await runIsolatedPages({
  label: "threaded-exec",
  names: names.length ? names : ["chromium", "firefox", "webkit"],
  scratchRoot: process.env.PROCESS_SCRATCH_ROOT,
  port: 0,
  sources: {
    "/exec.js": fileURLToPath(new URL("./threaded-exec-browser.ts", import.meta.url)),
    ...runtimeHostRoutes,
  },
  evaluate: async (page) =>
    page.evaluate(async () => {
      const { runThreadedExec } = (await import(
        "/exec.js" as string
      )) as typeof import("./threaded-exec-browser.js")
      const results = []
      for (const secondary of [false, true]) {
        results.push(await runThreadedExec(secondary, false))
        results.push(await runThreadedExec(secondary, true))
      }
      return results
    }),
})

import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"

await runIsolatedPages({
  label: "n1-runtime-net-browser",
  scratchRoot: resolve(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir()),
  scratchPrefix: "wn1-net-",
  port: 0,
  sources: {
    "/tests.js": "n1-runtime-net-browser.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  parallelEngines: true,
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name()
    const report = await page.evaluate(async () => {
      const path = "/tests.js"
      const fixture: typeof import("./n1-runtime-net-browser.js") = await import(path)
      return fixture.runN1RuntimeNetBrowser()
    })
    console.log(JSON.stringify({ engine, ...report }))
    if (report.pinTableDeltaOnNetworkActivate < 1) {
      throw new Error(
        `${engine}: expected >= 1 pin table after first runtime_net run, got ${report.pinTableDeltaOnNetworkActivate}`,
      )
    }
    if (report.tcpExitCode !== 0 || report.tcpStdout !== "browser-tcp-ok") {
      throw new Error(`${engine}: TCP loopback failed: ${JSON.stringify(report)}`)
    }
    if (report.inheritedExitCode !== 0 || report.inheritedStdout !== "browser-inherited-ok") {
      throw new Error(`${engine}: inherited socket failed: ${JSON.stringify(report)}`)
    }
    if (report.udpExitCode !== 0 || report.udpStdout !== "browser-udp-ok") {
      throw new Error(`${engine}: UDP loopback failed: ${JSON.stringify(report)}`)
    }
    return { engine, ...report }
  },
})

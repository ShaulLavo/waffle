import assert from "node:assert/strict"
import { resolve } from "node:path"
import type { Browser } from "playwright"
import { navigateTestPage } from "../testing/browser-navigation.js"
import { BrowserRunnerLifecycle, browserBundle } from "../testing/browser-runner-lifecycle.js"
import { networkTargets } from "./network-command.js"
import { untilObserved, waitForPageCondition } from "../testing/page-wait.js"

async function takeover(browser: Browser, origin: string) {
  const context = await browser.newContext()
  try {
    const owner = await context.newPage()
    const peer = await context.newPage()
    for (const page of [owner, peer]) {
      await navigateTestPage(page, origin)
      await waitForPageCondition(page, () => Boolean(window.listenerBrowserControl))
    }
    const original = await owner.evaluate(() => window.listenerBrowserControl.own())
    assert.deepEqual(await peer.evaluate(() => window.listenerBrowserControl.observe()), original)
    const takingOver = peer.evaluate(() => window.listenerBrowserControl.takeOver())
    void takingOver.catch(() => {})
    await untilObserved(
      () =>
        owner.evaluate(async () => {
          const locks = await navigator.locks.query()
          return locks.pending?.some(({ name }) => name === "listener-test") === true
        }),
      "peer listener-test lock request queued",
    )
    await owner.close()
    const replacement = await takingOver
    assert.equal(replacement.owner.kind, "manual")
    await peer.evaluate(() => window.listenerBrowserControl.dispose())
    return { original, replacement }
  } finally {
    await context.close()
  }
}

const lifecycle = new BrowserRunnerLifecycle(120_000)
try {
  await lifecycle.init()
  const bundle = (path: string) => browserBundle(resolve(import.meta.dir, path))
  const origin = lifecycle.serve({
    "/": '<!doctype html><title>Listener snapshots</title><script type="module" src="/case.js"></script>',
    "/case.js": await bundle("network-listener-browser.ts"),
    "/network-fs.js": await bundle("../browser/fs-worker.ts"),
    "/network-worker.js": await bundle("network-browser-worker.ts"),
    "/process-owner-worker.js": await bundle("../browser/process-owner-worker.ts"),
  })
  const engines = process.argv.slice(2)
  for (const engine of networkTargets(engines.length ? engines : ["chromium"])) {
    if (engine === "ios-safari") throw new Error("Use a desktop browser engine for this runner")
    const browser = await lifecycle.launch(engine)
    try {
      const result = await takeover(browser, origin)
      console.log(JSON.stringify({ engine, ...result }))
    } finally {
      await lifecycle.closeBrowser(browser)
    }
  }
} finally {
  await lifecycle.close()
}

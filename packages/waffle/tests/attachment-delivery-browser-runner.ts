import { resolve } from "node:path";
import { engines, runIsolatedPages } from "./isolated-page-runner.js";
import type { DeliveryOptions } from "./attachment-delivery-browser.js";

// The attachment join's delivery premise (Addendum C §4.3, §4.4): messages a Worker already
// posted on its image's attachment port reach the page although the Worker is terminated
// right after posting, whether it is blocked in a wait or spinning.
const runs = Number(process.env.ATTACHMENT_DELIVERY_RUNS ?? 40);

await runIsolatedPages({
  label: "attachment-delivery-browser",
  scratchRoot: resolve(process.env.STORAGE_SCRATCH_ROOT ?? "/work/tmp"),
  scratchPrefix: "wattach-",
  port: 0,
  sources: {
    "/tests.js": "attachment-delivery-browser.ts",
    "/worker.js": "fixtures/attachment-delivery-worker.ts",
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name();
    const found: string[] = [];
    for (const mode of ["blocked", "spinning"] as const) {
      const options: DeliveryOptions = { runs, mode };
      const report = await page.evaluate(async (options) => {
        const path = "/tests.js";
        const fixture: typeof import("./attachment-delivery-browser.js") = await import(path);
        return fixture.deliveries(options);
      }, options);
      console.log(JSON.stringify({ engine, mode, ...report }));
      if (report.delivered !== runs) found.push(`${mode}: ${report.failures.join("; ")}`);
    }
    if (found.length) throw new Error(`${engine}: ${found.join("; ")}`);
    return { engine, runs };
  },
});

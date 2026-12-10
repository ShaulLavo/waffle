// CPython's socket rows in each browser engine named on the command line, or all three, with the
// lab DNS zone and the UDP echo peer in the page.
// Needs assets in assets/: a qualified artifact staged by scripts/stage-assets.ts, or a local
// build from scripts/build-test-assets.ts. Then `bun run prepare:package`.
import assert from "node:assert/strict";
import { requestedEngines, runBrowserPage } from "./browser-page.ts";
import { networkCases } from "./network-cases.ts";

for (const engine of requestedEngines(process.argv.slice(2))) {
  const { result, disposed, diagnostics } = await runBrowserPage(
    engine,
    "network-browser-main.ts",
    "pythonNetworkResult",
  );
  console.log(JSON.stringify({ browser: engine, result, diagnostics }));
  const { results } = result as { results: { mode: string }[] };
  assert.deepEqual(
    results.map((entry) => entry.mode),
    networkCases.map((entry) => entry.mode),
    engine,
  );
  assert.equal(disposed, "true", engine);
  assert.deepEqual(diagnostics, [], engine);
}

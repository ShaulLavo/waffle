// The package qualification in each browser engine named on the command line, or all three.
// Needs assets in assets/: a qualified artifact staged by scripts/stage-assets.ts, or a local
// build from scripts/build-test-assets.ts. Then `bun run prepare:package`.
import assert from "node:assert/strict";
import { requestedEngines, runBrowserPage } from "./browser-page.ts";

for (const engine of requestedEngines(process.argv.slice(2))) {
  const { result, disposed, diagnostics } = await runBrowserPage(
    engine,
    "browser-main.ts",
    "pythonPackageResult",
  );
  const results = result as { results: unknown[]; publicUsage: unknown[] };
  console.log(JSON.stringify({ browser: engine, results, diagnostics }));
  assert.equal(results.results.length, 5, engine);
  assert.equal(results.publicUsage.length, 3, engine);
  assert.equal(disposed, "true", engine);
  assert.deepEqual(diagnostics, [], engine);
}

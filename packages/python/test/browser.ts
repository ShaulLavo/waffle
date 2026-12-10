import assert from "node:assert/strict";
import { runChromiumPage } from "./chromium-page.ts";

const { result, disposed, diagnostics } = await runChromiumPage(
  "browser-main.ts",
  "pythonPackageResult",
);
const results = result as { results: unknown[]; publicUsage: unknown[] };
console.log(JSON.stringify({ browser: "chromium", results, diagnostics }));
assert.equal(results.results.length, 5);
assert.equal(results.publicUsage.length, 3);
assert.equal(disposed, "true");
assert.deepEqual(diagnostics, []);

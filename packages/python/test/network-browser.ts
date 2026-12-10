// CPython's socket rows in Chromium, with the lab DNS zone and the UDP echo peer in the page.
// Needs staged assets (scripts/stage-assets.ts) and `bun run prepare:package`.
import assert from "node:assert/strict";
import { runChromiumPage } from "./chromium-page.ts";
import { networkCases } from "./network-cases.ts";

const { result, disposed, diagnostics } = await runChromiumPage(
  "network-browser-main.ts",
  "pythonNetworkResult",
);
console.log(JSON.stringify({ browser: "chromium", result, diagnostics }));
const { results } = result as { results: { mode: string }[] };
assert.deepEqual(
  results.map((entry) => entry.mode),
  networkCases.map((entry) => entry.mode),
);
assert.equal(disposed, "true");
assert.deepEqual(diagnostics, []);

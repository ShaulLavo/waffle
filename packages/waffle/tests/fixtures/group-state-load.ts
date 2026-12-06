// Run as its own process by memory-group-lazy-load.test.ts: reports when group state loads, as a
// JSON list of the steps that had loaded it.
import { plugin } from "bun";
import { pieCore } from "./memory-group-pie.ts";

let loaded = false;
plugin({
  name: "group-state-load",
  setup(build) {
    build.onLoad({ filter: /\/group\/state\.ts$/ }, async ({ path }) => {
      loaded = true;
      return { contents: await Bun.file(path).text(), loader: "ts" };
    });
  },
});

const steps: Record<string, boolean> = {};
await import("../../runtime.ts");
steps.runtime = loaded;
// The process implementation a page loads at its first spawn.
await import("../../browser/process-broker.ts");
steps.firstSpawn = loaded;
const { prepareLinkPlan } = await import("../../link/index.ts");
steps.linkEntry = loaded;
await prepareLinkPlan({
  core: {
    id: "core",
    source: pieCore([0x10, 0]),
    cooperative: true,
    checkpoint: { module: "env", name: "check" },
    initializeMemory: [],
    initialize: [],
  },
  libraries: [],
  reserve: "reserve",
});
steps.groupPlan = loaded;
process.stdout.write(JSON.stringify(steps));

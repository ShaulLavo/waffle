import { resolve } from "node:path";
import { compileSpawnLatencyGuests } from "./fixtures/spawn-latency-guests.js";
import { measureSpawnLatency, type SpawnLatencyReport } from "./fixtures/spawn-latency.js";

// Guest-spawn latency through the real runtime, broker and Workers. Bun runs the default
// Workers in-process; browser engines use one cross-origin-isolated page each.
// --pgroup spawns each child with POSIX_SPAWN_SETPGROUP into a new group.
//   bun tests/spawn-latency-benchmark.ts [--runs N] [--spawns N] [--pgroup] [bun] [chromium] [firefox]
const args = process.argv.slice(2);
function option(name: string, fallback: number): number {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = Number(args.splice(index, 2)[1]);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}
const pgroupIndex = args.indexOf("--pgroup");
const pgroup = pgroupIndex >= 0;
if (pgroup) args.splice(pgroupIndex, 1);
const runs = option("--runs", 5);
const spawns = option("--spawns", 200);
const targets = args.length ? args : ["bun"];
const guests = await compileSpawnLatencyGuests(spawns, pgroup);

function summarize(target: string, reports: readonly SpawnLatencyReport[]) {
  const medians = reports.map((report) => report.spawnMedianUs).sort((a, b) => a - b);
  const exits = reports.map((report) => report.exitMedianUs).sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      target,
      pgroup,
      runs,
      spawns,
      spawnMedianUs: medians[Math.floor(medians.length / 2)],
      exitMedianUs: exits[Math.floor(exits.length / 2)],
      reports,
    }),
  );
}

if (targets.includes("bun")) {
  const reports: SpawnLatencyReport[] = [];
  for (let run = 0; run < runs; run++)
    reports.push(
      await measureSpawnLatency({
        ...guests,
        spawns,
        fsWorker: new URL("../browser/fs-worker.ts", import.meta.url),
        preview1Worker: new URL("../browser/preview1-worker.ts", import.meta.url).href,
      }),
    );
  summarize("bun", reports);
}

const browsers = targets.filter((target) => target !== "bun");
if (browsers.length) {
  const { runIsolatedPages } = await import("./isolated-page-runner.js");
  await runIsolatedPages({
    label: "spawn-latency-benchmark",
    scratchRoot: resolve(process.env.STORAGE_SCRATCH_ROOT ?? "/work/tmp"),
    scratchPrefix: "wspawn-latency-",
    port: 0,
    sources: {
      "/tests.js": "fixtures/spawn-latency.ts",
      "/fs-worker.js": "../browser/fs-worker.ts",
      "/preview1-worker.js": "../browser/preview1-worker.ts",
    },
    route(path, headers) {
      if (path === "/parent.wasm") return new Response(guests.parent, { headers });
      if (path === "/child.wasm") return new Response(guests.child, { headers });
      return undefined;
    },
    names: browsers,
    async evaluate(page) {
      const reports = await page.evaluate(
        async ({ runs, spawns }) => {
          const path = "/tests.js";
          const module = (await import(path)) as typeof import("./fixtures/spawn-latency.js");
          const load = async (name: string) =>
            new Uint8Array(await (await fetch(name)).arrayBuffer());
          const parent = await load("/parent.wasm");
          const child = await load("/child.wasm");
          const results: SpawnLatencyReport[] = [];
          for (let run = 0; run < runs; run++)
            results.push(
              await module.measureSpawnLatency({
                parent,
                child,
                spawns,
                fsWorker: "/fs-worker.js",
                preview1Worker: "/preview1-worker.js",
              }),
            );
          return results;
        },
        { runs, spawns },
      );
      summarize(page.context().browser()?.browserType().name() ?? "browser", reports);
      return reports;
    },
  });
}

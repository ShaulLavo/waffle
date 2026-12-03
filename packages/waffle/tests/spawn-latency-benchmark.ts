import { resolve } from "node:path";
import {
  compileSpawnLatencyGuests,
  SPAWN_LATENCY_WORKLOADS,
  type SpawnLatencyGuests,
  type SpawnLatencyWorkload,
} from "./fixtures/spawn-latency-guests.js";
import { measureSpawnLatency, type SpawnLatencyReport } from "./fixtures/spawn-latency.js";

// Guest-spawn latency through the real runtime, broker and Workers, per workload (see
// `SpawnLatencyWorkload`). Bun runs the default Workers in-process; browser engines use one
// cross-origin-isolated page each. The last run of each workload also samples memory.
//   bun tests/spawn-latency-benchmark.ts [--runs N] [--spawns N] [--workload none|file|exec]
//     [bun] [chromium] [firefox] [webkit]
const args = process.argv.slice(2);
function take(name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  return args.splice(index, 2)[1];
}
function count(name: string, fallback: number): number {
  const raw = take(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}
const runs = count("--runs", 5);
const spawns = count("--spawns", 200);
const selected = take("--workload");
const workloads = selected
  ? SPAWN_LATENCY_WORKLOADS.filter((workload) => workload === selected)
  : SPAWN_LATENCY_WORKLOADS;
if (!workloads.length) throw new Error(`unknown workload ${selected}`);
const targets = args.length ? args : ["bun"];
const guests = new Map<SpawnLatencyWorkload, SpawnLatencyGuests>();
for (const workload of workloads)
  guests.set(workload, await compileSpawnLatencyGuests(spawns, workload));

function median(values: readonly number[]): number {
  return values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;
}

function summarize(
  target: string,
  workload: SpawnLatencyWorkload,
  reports: readonly SpawnLatencyReport[],
) {
  const memory = reports.flatMap((report) => (report.memoryBytes ? [report.memoryBytes] : []));
  console.log(
    JSON.stringify({
      target,
      workload,
      runs,
      spawns,
      spawnMedianUs: median(reports.map((report) => report.spawnMedianUs)),
      exitMedianUs: median(reports.map((report) => report.exitMedianUs)),
      ...(memory.length ? { memoryBytes: memory.at(-1) } : {}),
      reports,
    }),
  );
}

if (targets.includes("bun")) {
  for (const workload of workloads) {
    const reports: SpawnLatencyReport[] = [];
    for (let run = 0; run < runs; run++)
      reports.push(
        await measureSpawnLatency({
          ...guests.get(workload)!,
          spawns,
          fsWorker: new URL("../browser/fs-worker.ts", import.meta.url),
          preview1Worker: new URL("../browser/preview1-worker.ts", import.meta.url).href,
          ...(run === runs - 1 ? { memory: async () => process.memoryUsage().rss } : {}),
        }),
      );
    summarize("bun", workload, reports);
  }
}

type Wire = Record<keyof SpawnLatencyGuests, string>;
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
      const [, workload, name] = path.split("/");
      const set = guests.get(workload as SpawnLatencyWorkload);
      const bytes = set?.[name?.replace(/\.wasm$/, "") as keyof SpawnLatencyGuests];
      return bytes ? new Response(bytes, { headers }) : undefined;
    },
    names: browsers,
    async evaluate(page) {
      const target = page.context().browser()?.browserType().name() ?? "browser";
      const all: SpawnLatencyReport[][] = [];
      for (const workload of workloads) {
        const wire: Wire = {
          parent: `/${workload}/parent.wasm`,
          child: `/${workload}/child.wasm`,
          chain: `/${workload}/chain.wasm`,
        };
        const reports = await page.evaluate(
          async ({ runs, spawns, wire }) => {
            const path = "/tests.js";
            const module = (await import(path)) as typeof import("./fixtures/spawn-latency.js");
            const load = async (name: string) =>
              new Uint8Array(await (await fetch(name)).arrayBuffer());
            const bytes = {
              parent: await load(wire.parent),
              child: await load(wire.child),
              chain: await load(wire.chain),
            };
            const sample = (
              performance as { measureUserAgentSpecificMemory?: () => Promise<{ bytes: number }> }
            ).measureUserAgentSpecificMemory;
            const results: SpawnLatencyReport[] = [];
            for (let run = 0; run < runs; run++) {
              const memory =
                run === runs - 1 && sample && crossOriginIsolated
                  ? async () => (await sample.call(performance)).bytes
                  : undefined;
              results.push(
                await module.measureSpawnLatency({
                  ...bytes,
                  spawns,
                  fsWorker: "/fs-worker.js",
                  preview1Worker: "/preview1-worker.js",
                  ...(memory ? { memory } : {}),
                }),
              );
            }
            return results;
          },
          { runs, spawns, wire },
        );
        summarize(target, workload, reports);
        all.push(reports);
      }
      return all;
    },
  });
}

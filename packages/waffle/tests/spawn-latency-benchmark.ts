import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {
  compileSpawnLatencyGuests,
  SPAWN_LATENCY_WORKLOADS,
  type SpawnLatencyGuests,
  type SpawnLatencyWorkload,
} from "./fixtures/spawn-latency-guests.js";
import {
  measureSpawnLatency,
  type SpawnLatencyReport,
  type SpawnLatencyWire,
} from "./fixtures/spawn-latency.js";

// Guest-spawn latency through the real runtime, broker and Workers, per workload (see
// `SpawnLatencyWorkload`). Bun runs the default Workers in-process; browser engines use one
// cross-origin-isolated page each. The last run of each workload also samples memory.
//   bun tests/spawn-latency-benchmark.ts [--runs N] [--spawns N] [--workload none|file|exec|pipe-cold|pipe-steady|raw-file|pipeline]
//     [--entry] [--serve PORT] [bun] [chromium] [firefox] [webkit]
// --entry (bun only) has each child log its entry time, adding spawn-to-entry medians; the
// logging changes the child, so compare spawn-to-exit only between runs with the same mode.
// --serve hosts a page that runs on load and reports back, for Safari on an iPhone simulator.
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
const servePort = take("--serve");
const entryIndex = args.indexOf("--entry");
const entry = entryIndex >= 0;
if (entry) args.splice(entryIndex, 1);
const runs = count("--runs", 5);
const spawns = count("--spawns", 200);
const selected = take("--workload");
const workloads = selected
  ? SPAWN_LATENCY_WORKLOADS.filter((workload) => workload === selected)
  : SPAWN_LATENCY_WORKLOADS;
if (!workloads.length) throw new Error(`unknown workload ${selected}`);
const targets = args.length || servePort !== undefined ? args : ["bun"];
if (entry && targets.some((target) => target !== "bun"))
  throw new Error("--entry measures the bun target only");
const guests = new Map<SpawnLatencyWorkload, SpawnLatencyGuests>();
for (const workload of workloads)
  guests.set(workload, await compileSpawnLatencyGuests(spawns, workload, entry));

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
      ...(entry
        ? {
            entryFirstMedianUs: median(reports.map((report) => report.entryFirstMedianUs ?? 0)),
            entryLastMedianUs: median(reports.map((report) => report.entryLastMedianUs ?? 0)),
          }
        : {}),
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
          ...(workload === "raw-file" ? { rawChild: true } : {}),
          ...(entry ? { entry } : {}),
          ...(run === runs - 1 ? { memory: async () => process.memoryUsage().rss } : {}),
        }),
      );
    summarize("bun", workload, reports);
  }
}

function wire(workload: SpawnLatencyWorkload): SpawnLatencyWire {
  return {
    parent: `/${workload}/parent.wasm`,
    child: `/${workload}/child.wasm`,
    chain: `/${workload}/chain.wasm`,
  };
}

// `main` before owner spawn has no process-owner Worker; the same script measures both trees.
const OWNER_SOURCE = "../browser/process-owner-worker.ts";
const ownerWorker = existsSync(new URL(OWNER_SOURCE, import.meta.url))
  ? "/process-owner-worker.js"
  : undefined;
const pageSources: Record<string, string> = {
  "/tests.js": "fixtures/spawn-latency.ts",
  "/fs-worker.js": "../browser/fs-worker.ts",
  "/preview1-worker.js": "../browser/preview1-worker.ts",
  "/notification-worker.js": "../browser/notification-worker.ts",
};
if (ownerWorker) pageSources[ownerWorker] = OWNER_SOURCE;
const pageOptions = (workload: SpawnLatencyWorkload) =>
  Object.assign(
    {
      runs,
      spawns,
      wire: wire(workload),
      notificationWorker: "/notification-worker.js",
      ...(workload === "raw-file" ? { rawChild: true } : {}),
    },
    ownerWorker ? { processOwnerWorker: ownerWorker } : {},
  );

function routeGuest(path: string, headers: Record<string, string>): Response | undefined {
  const [, workload, name] = path.split("/");
  const set = guests.get(workload as SpawnLatencyWorkload);
  const bytes = set?.[name?.replace(/\.wasm$/, "") as keyof SpawnLatencyGuests];
  return bytes ? new Response(bytes, { headers }) : undefined;
}

/**
 * A page that measures every selected workload on load and posts each summary back, for an
 * engine Playwright cannot drive, such as Safari on an iPhone simulator. Exits after the last.
 */
async function serve(port: number): Promise<void> {
  const scripts = new Map<string, Blob>();
  for (const [path, source] of Object.entries(pageSources)) {
    const build = await Bun.build({
      entrypoints: [fileURLToPath(new URL(source, import.meta.url))],
      target: "browser",
    });
    if (!build.success) throw new AggregateError(build.logs, `Failed to build ${source}`);
    scripts.set(path, build.outputs[0]!);
  }
  const page = `<!doctype html><meta name="viewport" content="width=device-width">
<title>spawn latency</title><pre id="out">running</pre><script type="module">
const out = document.getElementById("out");
const module = await import("/tests.js");
for (const [workload, options] of ${JSON.stringify(workloads.map((workload) => [workload, pageOptions(workload)]))}) {
  const reports = await module.measureSpawnLatencyPage(options);
  await fetch("/result", { method: "POST", body: JSON.stringify({ workload, reports, agent: navigator.userAgent }) });
  out.textContent += "\\n" + workload + " " + JSON.stringify(reports.map((r) => r.spawnMedianUs));
}
out.textContent += "\\ndone";
</script>`;
  const finished = Promise.withResolvers<void>();
  let remaining = workloads.length;
  const server = Bun.serve({
    port,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const headers = {
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Content-Type": path === "/" ? "text/html" : "text/javascript",
      };
      if (path === "/") return new Response(page, { headers });
      if (path === "/result") return received(await request.json());
      const script = scripts.get(path);
      if (script) return new Response(script, { headers });
      return routeGuest(path, headers) ?? new Response("Not found", { status: 404, headers });
    },
  });
  function received(body: { workload: SpawnLatencyWorkload; reports: SpawnLatencyReport[] }) {
    summarize("page", body.workload, body.reports);
    if (--remaining === 0) finished.resolve();
    return new Response("ok");
  }
  console.log(JSON.stringify({ serving: server.url.href }));
  try {
    await finished.promise;
  } finally {
    await server.stop();
  }
}

if (servePort !== undefined) await serve(Number(servePort));

const browsers = targets.filter((target) => target !== "bun" && target !== "page");
if (browsers.length) {
  const { runIsolatedPages } = await import("./isolated-page-runner.js");
  await runIsolatedPages({
    label: "spawn-latency-benchmark",
    scratchRoot: resolve(process.env.STORAGE_SCRATCH_ROOT ?? "/work/tmp"),
    scratchPrefix: "wspawn-latency-",
    port: 0,
    sources: pageSources,
    route: routeGuest,
    names: browsers,
    async evaluate(page) {
      const target = page.context().browser()?.browserType().name() ?? "browser";
      const all: SpawnLatencyReport[][] = [];
      for (const workload of workloads) {
        const reports = await page.evaluate(async (options) => {
          const path = "/tests.js";
          const module = (await import(path)) as typeof import("./fixtures/spawn-latency.js");
          return module.measureSpawnLatencyPage(options);
        }, pageOptions(workload));
        summarize(target, workload, reports);
        all.push(reports);
      }
      return all;
    },
  });
}

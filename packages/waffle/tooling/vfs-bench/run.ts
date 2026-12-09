/**
 * VFS benchmark: drives the real kernel Worker (browser/fs-worker.ts) through real guest lanes
 * from a stock preview1 guest in a real browser, on IndexedDB and OPFS. See
 * docs/benchmarks/README.md for what each workload does and how to compare two revisions.
 *
 *   bun run bench:vfs [--runs 5] [--warmup 1] [--backend indexeddb,opfs]
 *     [--browser chromium] [--base <waffle checkout>] [--port 0] [--json <file>]
 */
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { BunPlugin } from "bun";
import type { Page } from "playwright";
import { BrowserRunnerLifecycle, engines } from "../../testing/browser-runner-lifecycle.js";
import {
  assertSameWork,
  geomean,
  summarize,
  type ArmName,
  type Cell,
  type RunRecord,
} from "./analysis.ts";
import type { Backend, BenchRequest, Session, WorkloadSample } from "./page.ts";
import { StorageBackend } from "../../vfs/types.js";

const PACKAGE = resolve(import.meta.dir, "../..");
const BENCH = import.meta.dir;
type BrowserName = keyof typeof engines;

interface Options {
  runs: number;
  warmup: number;
  backends: Backend[];
  browsers: BrowserName[];
  base: string | undefined;
  port: number;
  json: string | undefined;
}

function parseOptions(args: readonly string[]): Options {
  const options: Options = {
    runs: 5,
    warmup: 1,
    backends: [StorageBackend.INDEXEDDB, StorageBackend.OPFS],
    browsers: ["chromium"],
    base: undefined,
    port: 0,
    json: undefined,
  };
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!;
    const value = args[i + 1];
    if (value === undefined) throw new Error(`Missing value for ${flag}`);
    if (flag === "--runs") options.runs = Number(value);
    else if (flag === "--warmup") options.warmup = Number(value);
    else if (flag === "--backend") options.backends = value.split(",") as Backend[];
    else if (flag === "--browser") options.browsers = value.split(",") as BrowserName[];
    else if (flag === "--base") options.base = packageRoot(resolve(value));
    else if (flag === "--port") options.port = Number(value);
    else if (flag === "--json") options.json = resolve(value);
    else throw new Error(`Unknown argument ${flag}`);
  }
  if (!Number.isInteger(options.runs) || options.runs < 1) throw new Error("--runs must be >= 1");
  if (!Number.isInteger(options.warmup) || options.warmup < 0)
    throw new Error("--warmup must be >= 0");
  for (const backend of options.backends) {
    if (backend !== StorageBackend.INDEXEDDB && backend !== StorageBackend.OPFS)
      throw new Error(`Unknown backend ${backend}`);
  }
  for (const browser of options.browsers) {
    if (!(browser in engines)) throw new Error(`Unknown browser ${browser}`);
  }
  return options;
}

/** Accept a repository checkout or its packages/waffle directory. */
function packageRoot(path: string): string {
  const nested = join(path, "packages/waffle");
  const root = existsSync(join(nested, "browser/fs-worker.ts")) ? nested : path;
  if (!existsSync(join(root, "browser/fs-worker.ts"))) {
    throw new Error(`${path} is not a Waffle checkout`);
  }
  return root;
}

/**
 * Bundle the bench's own page and guest code against another checkout's runtime: a relative
 * import that leaves the bench directory resolves to the same file in `root`.
 */
function armPlugin(root: string): BunPlugin {
  return {
    name: "vfs-bench-arm",
    setup(build) {
      build.onResolve({ filter: /^\.\.?\// }, (args) => {
        const target = resolve(dirname(args.importer), args.path);
        if (!target.startsWith(`${PACKAGE}/`) || target.startsWith(`${BENCH}/`)) return undefined;
        if (target === join(PACKAGE, "tooling/vfs-guest.ts")) return undefined;
        const mapped = join(root, relative(PACKAGE, target));
        const source = mapped.replace(/\.js$/u, ".ts");
        return { path: existsSync(mapped) ? mapped : source };
      });
    },
  };
}

async function bundle(entry: string, root: string): Promise<Blob> {
  const build = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    minify: true,
    plugins: root === PACKAGE ? [] : [armPlugin(root)],
  });
  if (!build.success) throw new AggregateError(build.logs, `Bundle failed: ${entry}`);
  if (build.outputs.length !== 1) throw new Error(`${entry} must bundle to one file`);
  return build.outputs[0]!;
}

interface Arm {
  readonly name: ArmName;
  readonly root: string;
  readonly revision: string;
}

async function armRoutes(arm: Arm): Promise<Record<string, Blob | string>> {
  const prefix = `/${arm.name}`;
  return {
    [`${prefix}/`]: "<!doctype html><title>Waffle VFS bench</title>",
    [`${prefix}/fs-worker.js`]: await bundle(join(arm.root, "browser/fs-worker.ts"), arm.root),
    [`${prefix}/page.js`]: await bundle(join(BENCH, "page.ts"), arm.root),
    [`${prefix}/guest.js`]: await bundle(join(BENCH, "guest.ts"), arm.root),
  };
}

function revision(root: string): string {
  const head = Bun.spawnSync(["git", "-C", root, "rev-parse", "HEAD"]).stdout.toString().trim();
  const dirty =
    Bun.spawnSync(["git", "-C", root, "status", "--porcelain", "--", "."]).stdout.length > 0;
  return `${head || "unknown"}${dirty ? "+dirty" : ""}`;
}

async function runPage(page: Page, request: BenchRequest): Promise<WorkloadSample[]> {
  return page.evaluate(async (input) => {
    const module = (await import(new URL("page.js", location.href).href)) as {
      runVfsBench(request: BenchRequest): Promise<WorkloadSample[]>;
    };
    return module.runVfsBench(input);
  }, request);
}

/**
 * Each session gets its own profile, so no storage-engine state (IndexedDB's LevelDB files, OPFS)
 * passes between workloads that the comparison gates. `mixed` keeps the back-to-back sequence.
 */
const SESSIONS: readonly Session[] = ["project", "edit", "hot", "save", "mixed"];

/** One session in a fresh persistent profile on the scratch disk, so storage is real. */
async function runSession(
  lifecycle: BrowserRunnerLifecycle,
  origin: string,
  browser: BrowserName,
  arm: Arm,
  request: BenchRequest,
): Promise<WorkloadSample[]> {
  const profile = await lifecycle.directory(lifecycle.scratch, "vb-");
  const context = await lifecycle.persistent(browser, profile);
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    page.setDefaultTimeout(600_000);
    await page.goto(`${origin}/${arm.name}/`);
    return await runPage(page, request);
  } finally {
    await lifecycle.closeContext(context);
    await lifecycle.removeDirectory(profile);
  }
}

async function runArm(
  lifecycle: BrowserRunnerLifecycle,
  origin: string,
  browser: BrowserName,
  arm: Arm,
  run: number,
  backends: readonly Backend[],
): Promise<RunRecord[]> {
  const records: RunRecord[] = [];
  // Alternate backend and session order between runs, as arms alternate.
  const order = run % 2 ? backends.toReversed() : backends;
  const sessions = run % 2 ? SESSIONS.toReversed() : SESSIONS;
  for (const backend of order) {
    for (const session of sessions) {
      const tag = `${arm.name}-${run}-${backend}-${session}`;
      const samples = await runSession(lifecycle, origin, browser, arm, { backend, session, tag });
      const sequence = session === "mixed" ? "mixed" : "isolated";
      for (const sample of samples)
        records.push({ ...sample, sequence, arm: arm.name, browser, backend, run });
    }
  }
  return records;
}

function report(
  title: string,
  cells: readonly Cell[],
  arms: readonly Arm[],
): Record<string, number> {
  console.log(`\n${title}\n`);
  const format = (value: number | undefined) => (value === undefined ? "-" : value.toFixed(1));
  const compare = arms.length === 2;
  const header = ["browser", "backend", "workload"].concat(
    arms.map((arm) => `${arm.name} ms`),
    arms.map((arm) => `${arm.name} settle ms`),
    arms.map((arm) => `${arm.name} +settle ms`),
    compare ? ["head/base", "range"] : [],
  );
  console.log(`| ${header.join(" | ")} |`);
  console.log(`|${header.map(() => " --- ").join("|")}|`);
  for (const cell of cells) {
    const row = ([cell.browser, cell.backend, cell.workload] as string[]).concat(
      arms.map((arm) => format(cell.medians[arm.name])),
      arms.map((arm) => format(cell.settle[arm.name])),
      arms.map((arm) => format(cell.durable[arm.name])),
      compare ? [ratioText(cell.ratio), spreadText(cell.spread)] : [],
    );
    console.log(`| ${row.join(" | ")} |`);
  }
  for (const cell of cells) reportPhases(cell, arms);
  const headline: Record<string, number> = {};
  for (const arm of arms) {
    headline[`${arm.name} geomean ms`] = geomean(cells.map((cell) => cell.medians[arm.name]!));
  }
  if (compare) headline["head/base geomean"] = geomean(cells.map((cell) => cell.ratio!));
  for (const [name, value] of Object.entries(headline)) console.log(`${name}: ${value.toFixed(3)}`);
  return headline;
}

function ratioText(ratio: number | undefined): string {
  return ratio === undefined ? "-" : ratio.toFixed(3);
}

function spreadText(spread: readonly [number, number] | undefined): string {
  return spread ? `${spread[0].toFixed(2)}-${spread[1].toFixed(2)}` : "-";
}

function reportPhases(cell: Cell, arms: readonly Arm[]): void {
  for (const arm of arms) {
    const phases = cell.phases[arm.name];
    if (!phases) continue;
    const parts = Object.entries(phases).map(([name, ms]) => `${name} ${ms.toFixed(1)}`);
    console.log(
      `${cell.browser}/${cell.backend}/${cell.workload} ${arm.name} phases ms: ${parts.join(", ")}`,
    );
  }
}

async function runBrowser(
  lifecycle: BrowserRunnerLifecycle,
  origin: string,
  browser: BrowserName,
  arms: readonly Arm[],
  options: Options,
): Promise<RunRecord[]> {
  const records: RunRecord[] = [];
  for (let run = -options.warmup; run < options.runs; run++) {
    // A/B, then B/A: alternate arm order so drift does not favour either arm.
    const order = run % 2 ? arms.toReversed() : arms;
    for (const arm of order) {
      const results = await runArm(lifecycle, origin, browser, arm, run, options.backends);
      if (run >= 0) records.push(...results);
      const line = results.map(
        (r) =>
          `${r.sequence === "mixed" ? "mixed:" : ""}${r.backend}/${r.workload}=${r.ms.toFixed(0)}`,
      );
      console.error(`${browser} run ${run} ${arm.name}: ${line.join(" ")}`);
    }
  }
  return records;
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const arms: Arm[] = [{ name: "head", root: PACKAGE, revision: revision(PACKAGE) }];
  if (options.base)
    arms.unshift({ name: "base", root: options.base, revision: revision(options.base) });
  const lifecycle = new BrowserRunnerLifecycle(4 * 60 * 60 * 1000);
  const records: RunRecord[] = [];
  const versions: Record<string, string> = {};
  try {
    await lifecycle.init();
    const routes: Record<string, Blob | string> = {};
    for (const arm of arms) Object.assign(routes, await armRoutes(arm));
    const origin = lifecycle.serve(routes, options.port);
    for (const browser of options.browsers) {
      records.push(...(await runBrowser(lifecycle, origin, browser, arms, options)));
      const probe = await lifecycle.launch(browser);
      versions[browser] = probe.version();
      await lifecycle.closeBrowser(probe);
    }
  } finally {
    await lifecycle.close();
  }
  assertSameWork(records);
  const cells = summarize(records);
  const headline = report(
    "Isolated workloads (one fresh profile per session; the headline and the gate)",
    cells.filter((cell) => cell.sequence === "isolated"),
    arms,
  );
  const mixed = report(
    "Mixed sequence (every workload back to back in one profile; reported, not gated)",
    cells.filter((cell) => cell.sequence === "mixed"),
    arms,
  );
  if (options.json) {
    const environment = {
      versions,
      loadavg: await Bun.file("/proc/loadavg")
        .text()
        .catch(() => ""),
    };
    await writeFile(
      options.json,
      `${JSON.stringify({ arms, options, environment, headline, mixed, cells, records }, null, 1)}\n`,
    );
  }
}

await main();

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
import type { Backend, BenchRequest, Workload, WorkloadSample } from "./page.ts";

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
    backends: ["indexeddb", "opfs"],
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
    if (backend !== "indexeddb" && backend !== "opfs")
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
  readonly name: "base" | "head";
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

interface RunRecord extends WorkloadSample {
  readonly arm: Arm["name"];
  readonly browser: BrowserName;
  readonly backend: Backend;
  readonly run: number;
}

async function runPage(page: Page, request: BenchRequest): Promise<WorkloadSample[]> {
  return page.evaluate(async (input) => {
    const module = (await import(new URL("page.js", location.href).href)) as {
      runVfsBench(request: BenchRequest): Promise<WorkloadSample[]>;
    };
    return module.runVfsBench(input);
  }, request);
}

/** One arm's run in a fresh persistent profile on the scratch disk, so storage is real. */
async function runArm(
  lifecycle: BrowserRunnerLifecycle,
  origin: string,
  browser: BrowserName,
  arm: Arm,
  run: number,
  backends: readonly Backend[],
): Promise<RunRecord[]> {
  const profile = await lifecycle.directory(lifecycle.scratch, "vb-");
  const context = await lifecycle.persistent(browser, profile);
  const records: RunRecord[] = [];
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    page.setDefaultTimeout(600_000);
    await page.goto(`${origin}/${arm.name}/`);
    // Alternate backend order between runs, as arms alternate.
    const order = run % 2 ? backends.toReversed() : backends;
    for (const backend of order) {
      const samples = await runPage(page, { backend, tag: `${arm.name}-${run}-${backend}` });
      for (const sample of samples)
        records.push({ ...sample, arm: arm.name, browser, backend, run });
    }
  } finally {
    await lifecycle.closeContext(context);
    await lifecycle.removeDirectory(profile);
  }
  return records;
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function geomean(values: readonly number[]): number {
  return Math.exp(values.reduce((sum, value) => sum + Math.log(value), 0) / values.length);
}

interface Cell {
  readonly browser: BrowserName;
  readonly backend: Backend;
  readonly workload: Workload;
  readonly medians: Partial<Record<Arm["name"], number>>;
  readonly settle: Partial<Record<Arm["name"], number>>;
  /** Median of each run's workload time plus the sync that made it durable. */
  readonly durable: Partial<Record<Arm["name"], number>>;
  /** Median total per phase, for workloads that record phases. */
  readonly phases: Partial<Record<Arm["name"], Record<string, number>>>;
  /** Median of per-run head/base ratios, when both arms ran. */
  readonly ratio?: number;
  /** Smallest and largest per-run head/base ratio. */
  readonly spread?: readonly [number, number];
}

function phaseMedians(records: readonly RunRecord[]): Record<string, number> | undefined {
  const names = Object.keys(records[0]?.phases ?? {});
  if (names.length === 0) return undefined;
  return Object.fromEntries(
    names.map((name) => [name, median(records.map((record) => record.phases?.[name] ?? 0))]),
  );
}

function summarize(records: readonly RunRecord[]): Cell[] {
  const keys = new Map<string, RunRecord[]>();
  for (const record of records) {
    const key = `${record.browser}/${record.backend}/${record.workload}`;
    keys.set(key, (keys.get(key) ?? []).concat(record));
  }
  return Array.from(keys.values(), (group) => {
    const first = group[0]!;
    const of = (arm: Arm["name"]) => group.filter((record) => record.arm === arm);
    const medians: Partial<Record<Arm["name"], number>> = {};
    const settle: Partial<Record<Arm["name"], number>> = {};
    const durable: Partial<Record<Arm["name"], number>> = {};
    const phases: Partial<Record<Arm["name"], Record<string, number>>> = {};
    for (const arm of ["base", "head"] as const) {
      const armRecords = of(arm);
      if (armRecords.length === 0) continue;
      medians[arm] = median(armRecords.map((record) => record.ms));
      settle[arm] = median(armRecords.map((record) => record.settleMs));
      durable[arm] = median(armRecords.map((record) => record.ms + record.settleMs));
      const armPhases = phaseMedians(armRecords);
      if (armPhases) phases[arm] = armPhases;
    }
    const base = of("base");
    const ratios = of("head").flatMap((head) => {
      const paired = base.find((record) => record.run === head.run);
      return paired ? [head.ms / paired.ms] : [];
    });
    return {
      browser: first.browser,
      backend: first.backend,
      workload: first.workload,
      medians,
      settle,
      durable,
      phases,
      ...(ratios.length > 0
        ? { ratio: median(ratios), spread: [Math.min(...ratios), Math.max(...ratios)] as const }
        : {}),
    };
  });
}

/** Both arms must do identical work; a different preview1 call count voids the comparison. */
function assertSameWork(records: readonly RunRecord[]): void {
  const calls = new Map<string, number>();
  for (const record of records) {
    const key = `${record.backend}/${record.workload}`;
    const seen = calls.get(key);
    if (seen === undefined) calls.set(key, record.calls);
    else if (seen !== record.calls) {
      throw new Error(
        `${key}: ${record.arm} run ${record.run} made ${record.calls} calls, expected ${seen}`,
      );
    }
  }
}

function report(cells: readonly Cell[], arms: readonly Arm[]): Record<string, number> {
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
      const line = results.map((r) => `${r.backend}/${r.workload}=${r.ms.toFixed(0)}`);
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
  const headline = report(cells, arms);
  if (options.json) {
    const environment = {
      versions,
      loadavg: await Bun.file("/proc/loadavg")
        .text()
        .catch(() => ""),
    };
    await writeFile(
      options.json,
      `${JSON.stringify({ arms, options, environment, headline, cells, records }, null, 1)}\n`,
    );
  }
}

await main();

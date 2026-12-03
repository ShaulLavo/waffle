// Gate B statistic (design: Gates, part B). Runs the bench for a candidate and a baseline in
// alternating pairs (ABBA order), then an A/A session of the baseline against itself. Each row's
// statistic is the median of per-pair ratios, oriented so above 1 means the candidate is better.
// A row's noise allowance is the largest deviation from 1 in that row's A/A ratios; the row passes
// at 1 - allowance or better. The session is rejected, with a non-zero exit, when any bench run is
// rejected, misses an expected scenario or metric, reports a non-finite value, lacks endpoint
// headroom or ran too briefly to judge it (bench/load.ts MIN_HEADROOM_SECONDS), comes from another server or runtime than its role selects, or ran another window,
// size or scenario list than the session's first report, and when any row lacks a ratio for
// every pair. Run it on a held host: a shared host's
// noise widens every allowance.
//
//   bun conformance/bench/paired.ts --pairs 5 \
//     --candidate "WAFFLE_RELAY_CONFORMANCE_SERVER=native WAFFLE_RELAY_SERVER_BIN=/path/to/bin" \
//     --baseline "WAFFLE_RELAY_CONFORMANCE_SERVER=typescript" [--output session.json] -- <bench args>
//
// `--bench <script>` replaces run.ts (the meta test uses a stub).
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { describe } from "../support/describe.ts";

interface Row {
  readonly scenario: string;
  readonly mibPerSecond?: number;
  readonly cpuPerGiB?: number;
  readonly latencyMs?: { p50: number; p99: number };
  readonly headroom?: { limit: number; busiest: number | null; unjudged?: readonly string[] };
}
interface Bench {
  readonly server?: string;
  readonly runtime?: string;
  readonly window?: number;
  readonly gib?: number;
  readonly scenarios?: readonly string[];
  readonly rows?: readonly Row[];
  readonly rejected?: string;
}

/** Metric name, how to read it, whether higher is better, and the scenarios that report it. */
const METRICS: readonly [string, (row: Row) => number | undefined, boolean, RegExp][] = [
  ["MiB/s", (row) => row.mibPerSecond, true, /^(up|down)\d+$/],
  ["CPU s/GiB", (row) => row.cpuPerGiB, false, /^(up|down)\d+$/],
  ["open p50 ms", (row) => row.latencyMs?.p50, false, /^(latency|burst)$/],
  ["open p99 ms", (row) => row.latencyMs?.p99, false, /^(latency|burst)$/],
];
const DEFAULT_SCENARIOS = "up1,down1,up8,down8,latency,burst";

const separator = process.argv.indexOf("--");
const own = process.argv.slice(2, separator < 0 ? undefined : separator);
const benchArgs = separator < 0 ? [] : process.argv.slice(separator + 1);
const option = (name: string, list: readonly string[] = own) => {
  const index = list.indexOf(name);
  return index < 0 ? undefined : list[index + 1];
};
const pairs = Number(option("--pairs") ?? 5);
if (!Number.isInteger(pairs) || pairs < 5) throw new TypeError("--pairs is at least 5");
const script = option("--bench") ?? new URL("./run.ts", import.meta.url).pathname;
const scenarios = (option("--scenarios", benchArgs) ?? DEFAULT_SCENARIOS).split(",");
/** Every row key the session must produce: scenario and metric. */
const expectedKeys = scenarios.flatMap((scenario) =>
  METRICS.filter(([, , , applies]) => applies.test(scenario)).map(
    ([name]) => `${scenario} ${name}`,
  ),
);
if (!expectedKeys.length) throw new TypeError(`no metrics for scenarios ${scenarios.join(",")}`);
const environment = (text: string | undefined) =>
  Object.fromEntries(
    (text ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]),
  );
const candidate = environment(option("--candidate"));
const baseline = environment(option("--baseline"));

/** The server and runtime a role's environment selects, as bench/run.ts reports them. */
function role(env: Record<string, string>): { server: string; runtime: string } {
  const merged: Record<string, string | undefined> = { ...process.env, ...env };
  const server = merged.WAFFLE_RELAY_CONFORMANCE_SERVER ?? "typescript";
  const runtime = server === "typescript" ? (merged.WAFFLE_RELAY_TS_RUNTIME ?? "node") : "native";
  return { server, runtime };
}

/** The workload every report in the session must share, set by the first report. */
let workload: string | undefined;

/** The metric values of one bench run, keyed like `expectedKeys`; throws unless all are there. */
function bench(env: Record<string, string>, label: string): Map<string, number> {
  const run = spawnSync("bun", [script].concat(benchArgs), {
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  let result: Bench;
  try {
    result = JSON.parse(run.stdout);
  } catch {
    throw new Error(`${label}: no bench report (exit ${run.status}): ${run.stderr.slice(-2000)}`);
  }
  if (run.status !== 0 || result.rejected)
    throw new Error(`${label} bench rejected: ${result.rejected ?? run.stderr.slice(-2000)}`);
  // A report from another implementation than the role asked for would compare the wrong thing.
  const wanted = role(env);
  if (result.server !== wanted.server || result.runtime !== wanted.runtime)
    throw new Error(
      `${label}: asked for ${wanted.server}/${wanted.runtime}, the report is from ${result.server}/${result.runtime}`,
    );
  const shape = JSON.stringify({
    window: result.window,
    gib: result.gib,
    scenarios: result.scenarios,
  });
  if (JSON.stringify(result.scenarios) !== JSON.stringify(scenarios))
    throw new Error(
      `${label}: ran ${JSON.stringify(result.scenarios)}, not ${scenarios.join(",")}`,
    );
  workload ??= shape;
  if (shape !== workload)
    throw new Error(`${label}: workload ${shape} differs from the session's ${workload}`);
  const values = new Map<string, number>();
  for (const scenario of scenarios) {
    const row = result.rows?.find((entry) => entry.scenario === scenario);
    if (!row) throw new Error(`${label}: no ${scenario} row`);
    const headroom = row.headroom;
    // The gate needs every endpoint judged: an interval too short to measure proves nothing.
    if (headroom?.unjudged?.length)
      throw new Error(
        `${label}: ${scenario} intervals too short to judge headroom for ${headroom.unjudged.join(", ")}; use a larger --gib`,
      );
    if (!headroom || headroom.busiest === null || !(headroom.busiest < headroom.limit))
      throw new Error(
        `${label}: ${scenario} has no endpoint headroom: ${JSON.stringify(headroom)}`,
      );
    for (const [name, read, , applies] of METRICS) {
      if (!applies.test(scenario)) continue;
      const value = read(row);
      if (value === undefined || !Number.isFinite(value) || value <= 0)
        throw new Error(`${label}: ${scenario} ${name} is ${String(value)}`);
      values.set(`${scenario} ${name}`, value);
    }
  }
  process.stderr.write(`${label}: ${values.size} metrics\n`);
  return values;
}

/** Per-pair ratios for every expected key, oriented so above 1 favours `a`. */
function ratios(a: Map<string, number>, b: Map<string, number>): Map<string, number> {
  return new Map(
    expectedKeys.map((key) => {
      const higher = METRICS.find(([name]) => key.endsWith(` ${name}`))![2];
      const x = a.get(key)!;
      const y = b.get(key)!;
      return [key, higher ? x / y : y / x] as const;
    }),
  );
}

function session(
  a: Record<string, string>,
  b: Record<string, string>,
  label: string,
): Map<string, number[]> {
  const collected = new Map<string, number[]>(expectedKeys.map((key) => [key, []]));
  for (let pair = 0; pair < pairs; pair++) {
    // ABBA: alternate which side runs first so drift does not favour one side.
    const first = pair % 2 === 0;
    const left = first ? bench(a, `${label} pair ${pair + 1} A`) : undefined;
    const right = bench(b, `${label} pair ${pair + 1} B`);
    const lateLeft = left ?? bench(a, `${label} pair ${pair + 1} A`);
    for (const [key, value] of ratios(lateLeft, right)) collected.get(key)!.push(value);
  }
  for (const [key, values] of collected)
    if (values.length !== pairs || !values.every(Number.isFinite))
      throw new Error(`${label}: ${key} has ${values.length} of ${pairs} finite ratios`);
  return collected;
}

const median = (values: readonly number[]) => {
  const sorted = values.toSorted((x, y) => x - y);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

try {
  const compared = session(candidate, baseline, "candidate/baseline");
  const aa = session(baseline, baseline, "A/A");
  const rows = expectedKeys.map((key) => {
    const values = compared.get(key)!;
    const statistic = median(values);
    const allowance = Math.max(...aa.get(key)!.map((value) => Math.abs(value - 1)));
    const floor = 1 - allowance;
    return {
      row: key,
      ratios: values,
      median: statistic,
      allowance,
      floor,
      pass: statistic >= floor,
    };
  });
  const report = {
    pairs,
    candidate,
    baseline,
    benchArgs,
    aa: Object.fromEntries(aa),
    rows,
  };
  const text = JSON.stringify(report, null, 2) + "\n";
  const output = option("--output");
  if (output) writeFileSync(output, text);
  process.stdout.write(text);
  for (const row of rows)
    process.stderr.write(
      `${row.pass ? "pass" : "FAIL"}  ${row.row}: median ${row.median.toFixed(3)} (floor ${row.floor.toFixed(3)})\n`,
    );
  process.exit(rows.every((row) => row.pass) ? 0 : 1);
} catch (error) {
  process.stderr.write(`session rejected: ${describe(error)}\n`);
  process.exit(1);
}

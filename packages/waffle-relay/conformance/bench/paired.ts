// Gate B statistic (design: Gates, part B). Runs the bench for a candidate and a baseline in
// alternating pairs (ABBA order), then an A/A session of the baseline against itself. Each row's
// statistic is the median of per-pair ratios, oriented so above 1 means the candidate is better.
// A row's noise allowance is the largest deviation from 1 in that row's A/A ratios; the row passes
// at 1 - allowance or better. A row with no A/A ratios fails. Any rejected bench run rejects the
// session. Run it on a held host: a shared host's noise widens every allowance.
//
//   bun conformance/bench/paired.ts --pairs 5 \
//     --candidate "WAFFLE_RELAY_CONFORMANCE_SERVER=native WAFFLE_RELAY_SERVER_BIN=/path/to/bin" \
//     --baseline "WAFFLE_RELAY_CONFORMANCE_SERVER=typescript" [--output session.json] -- <bench args>
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

interface Row {
  readonly scenario: string;
  readonly mibPerSecond?: number;
  readonly cpuPerGiB?: number;
  readonly latencyMs?: { p50: number; p99: number };
}
interface Bench {
  readonly rows: readonly Row[];
  readonly rejected?: string;
}

/** Metric name, how to read it, and whether higher is better. */
const METRICS: readonly [string, (row: Row) => number | undefined, boolean][] = [
  ["MiB/s", (row) => row.mibPerSecond, true],
  ["CPU s/GiB", (row) => row.cpuPerGiB, false],
  ["open p50 ms", (row) => row.latencyMs?.p50, false],
  ["open p99 ms", (row) => row.latencyMs?.p99, false],
];

const separator = process.argv.indexOf("--");
const own = process.argv.slice(2, separator < 0 ? undefined : separator);
const benchArgs = separator < 0 ? [] : process.argv.slice(separator + 1);
const option = (name: string) => {
  const index = own.indexOf(name);
  return index < 0 ? undefined : own[index + 1];
};
const pairs = Number(option("--pairs") ?? 5);
if (!Number.isInteger(pairs) || pairs < 5) throw new TypeError("--pairs is at least 5");
const environment = (text: string | undefined) =>
  Object.fromEntries(
    (text ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]),
  );
const candidate = environment(option("--candidate"));
const baseline = environment(option("--baseline"));

function bench(env: Record<string, string>, label: string): Bench {
  const run = spawnSync("bun", [new URL("./run.ts", import.meta.url).pathname].concat(benchArgs), {
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const result: Bench = JSON.parse(run.stdout || "{}");
  if (run.status !== 0 || result.rejected || !result.rows)
    throw new Error(`${label} bench rejected: ${result.rejected ?? run.stderr.slice(-2000)}`);
  process.stderr.write(`${label}: ${result.rows.length} rows\n`);
  return result;
}

/** Per-pair ratios for every scenario and metric, oriented so above 1 favours `a`. */
function ratios(a: Bench, b: Bench): Map<string, number> {
  const out = new Map<string, number>();
  for (const row of a.rows) {
    const other = b.rows.find((entry) => entry.scenario === row.scenario);
    for (const [name, read, higher] of METRICS) {
      const x = read(row);
      const y = other && read(other);
      if (x === undefined || y === undefined || x <= 0 || y <= 0) continue;
      out.set(`${row.scenario} ${name}`, higher ? x / y : y / x);
    }
  }
  return out;
}

function session(
  a: Record<string, string>,
  b: Record<string, string>,
  label: string,
): Map<string, number[]> {
  const collected = new Map<string, number[]>();
  for (let pair = 0; pair < pairs; pair++) {
    // ABBA: alternate which side runs first so drift does not favour one side.
    const first = pair % 2 === 0;
    const left = first ? bench(a, `${label} pair ${pair + 1} A`) : undefined;
    const right = bench(b, `${label} pair ${pair + 1} B`);
    const lateLeft = left ?? bench(a, `${label} pair ${pair + 1} A`);
    for (const [key, value] of ratios(lateLeft, right))
      collected.set(key, (collected.get(key) ?? []).concat(value));
  }
  return collected;
}

const median = (values: readonly number[]) => {
  const sorted = values.toSorted((x, y) => x - y);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

const compared = session(candidate, baseline, "candidate/baseline");
const aa = session(baseline, baseline, "A/A");
const allowanceFor = (key: string) => {
  const values = aa.get(key);
  return values?.length ? Math.max(...values.map((value) => Math.abs(value - 1))) : undefined;
};
const rows = Array.from(compared, ([key, values]) => {
  const statistic = median(values);
  const allowance = allowanceFor(key);
  const floor = allowance === undefined ? undefined : 1 - allowance;
  return {
    row: key,
    ratios: values,
    median: statistic,
    allowance,
    floor,
    pass: floor !== undefined && statistic >= floor,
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
    `${row.pass ? "pass" : "FAIL"}  ${row.row}: median ${row.median.toFixed(3)} (floor ${row.floor?.toFixed(3) ?? "no A/A"})\n`,
  );
process.exit(rows.every((row) => row.pass) ? 0 : 1);

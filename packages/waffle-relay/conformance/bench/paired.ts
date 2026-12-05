import { fileURLToPath } from "node:url";
// Gate B statistic (design: Gates, part B). Runs the bench for a candidate and a baseline in
// alternating pairs (ABBA order), then an A/A session of the baseline against itself. Each row's
// statistic is the median of per-pair ratios, oriented so above 1 means the candidate is better.
// A row's noise allowance is the largest deviation from 1 in that row's A/A ratios; the row passes
// at its floor, 1 - allowance, or better. Each row also records both sides' measured values per
// pair and their medians, the numbers an absolute target is fixed from.
//
// Headroom (design: Gates, part B, "Headroom"). A saturated generator or target endpoint (main
// thread busy HEADROOM or more of its interval) understates the server it measures:
//   - baseline: every endpoint must have headroom; a saturated baseline would inflate the ratio, so
//     it rejects the session;
//   - candidate: a run with a saturated endpoint is a lower bound. Its row is marked `lowerBound`
//     with the saturated endpoints (pair, role, thread, cores), and can only pass by clearing the
//     floor; below the floor it is `inconclusive`, which rejects the session like a failure but
//     says that a faster receiver, not the candidate, is needed to decide. A number written from a
//     lower-bound row is a lower bound;
//   - either side: an interval shorter than MIN_HEADROOM_SECONDS is unjudged and rejects the
//     session; too short to judge is not saturated.
//
// The session is also rejected, with a non-zero exit, when any bench run is rejected, misses an
// expected scenario or metric, or reports a non-finite value; when a scenario reports other
// endpoint roles than it runs (exactly once each), an endpoint without a finite interval and CPU
// measurement (unjudged, never saturated), or a transfer that moved other than the requested bytes
// (bench/workload.ts transferBytes); when it comes from another
// server or runtime than its role selects (support/role.ts, the calculation bench/run.ts reports),
// or states another window, size or scenario list than the command asked for (bench/workload.ts);
// and when any row lacks a ratio for every pair. Run it on a held host: a shared host's noise
// widens every allowance.
//
//   bun conformance/bench/paired.ts --pairs 5 \
//     --candidate "WAFFLE_RELAY_SERVER_BIN=/path/to/candidate" \
//     --baseline "WAFFLE_RELAY_SERVER_BIN=/path/to/baseline" [--output session.json] -- <bench args>
//
// Each side names exactly one server artifact, a binary (WAFFLE_RELAY_SERVER_BIN) or an image
// (WAFFLE_RELAY_SERVER_IMAGE, pinned by digest). Artifact settings inherited from this process's
// environment or a .env file never reach a bench run, so they cannot replace either side. A candidate that is the
// same artifact as its baseline (equal binary contents or the same image reference) rejects the
// session before any run: the comparison would measure the baseline against itself.
//
// `--bench <script>` replaces run.ts (the meta test uses a stub).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe } from "../support/describe.ts";
import { nativeRole } from "../support/role.ts";
import { HEADROOM, MIN_HEADROOM_SECONDS } from "./load.ts";
import { endpointRoles, transferBytes, workload } from "./workload.ts";

interface Endpoint {
  readonly role?: string;
  readonly seconds?: number;
  readonly mainCores?: number;
}
interface Row {
  readonly scenario: string;
  readonly bytes?: number;
  readonly mibPerSecond?: number;
  readonly cpuPerGiB?: number;
  readonly latencyMs?: { p50: number; p99: number };
  readonly endpoints?: readonly Endpoint[];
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
type Side = "candidate" | "baseline";
/** A saturated endpoint in one candidate run. */
interface Saturated {
  readonly pair: number;
  readonly role: string;
  readonly thread: "main";
  readonly cores: number;
}
/** One bench run: its metric values keyed like `expectedKeys`, and its saturated endpoints. */
interface Run {
  readonly values: Map<string, number>;
  readonly saturated: Map<string, Omit<Saturated, "pair">[]>;
}

/** Metric name, how to read it, whether higher is better, and the scenarios that report it. */
const METRICS: readonly [string, (row: Row) => number | undefined, boolean, RegExp][] = [
  ["MiB/s", (row) => row.mibPerSecond, true, /^(up|down)\d+$/],
  ["CPU s/GiB", (row) => row.cpuPerGiB, false, /^(up|down)\d+$/],
  ["open p50 ms", (row) => row.latencyMs?.p50, false, /^(latency|burst)$/],
  ["open p99 ms", (row) => row.latencyMs?.p99, false, /^(latency|burst)$/],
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
const script = option("--bench") ?? fileURLToPath(new URL("./run.ts", import.meta.url));
/** What every report must state it ran. */
const requested = workload(benchArgs);
const scenarios = requested.scenarios;
/** Every row key the session must produce: scenario and metric. */
const expectedKeys = scenarios.flatMap((scenario) =>
  METRICS.filter(([, , , applies]) => applies.test(scenario)).map(
    ([name]) => `${scenario} ${name}`,
  ),
);
if (!expectedKeys.length) throw new TypeError(`no metrics for scenarios ${scenarios.join(",")}`);
const scenarioOf = (key: string) => key.slice(0, key.indexOf(" "));
const environment = (text: string | undefined) =>
  Object.fromEntries(
    (text ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]),
  );
const candidate = environment(option("--candidate"));
const baseline = environment(option("--baseline"));

/** The environment variables that select the server artifact a bench run starts. */
const ARTIFACT_KEYS: readonly string[] = ["WAFFLE_RELAY_SERVER_BIN", "WAFFLE_RELAY_SERVER_IMAGE"];
/** This process's environment without artifact settings; each side supplies its own. */
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !ARTIFACT_KEYS.includes(key)),
);

/** The one artifact a side runs: a binary's content hash or an image reference. */
function artifact(env: Record<string, string>, side: Side): string {
  const named = ARTIFACT_KEYS.filter((key) => env[key]);
  if (named.length !== 1)
    throw new Error(
      `--${side} must set exactly one of ${ARTIFACT_KEYS.join(" or ")}, it sets ${named.length ? named.join(" and ") : "neither"}`,
    );
  const image = env.WAFFLE_RELAY_SERVER_IMAGE;
  if (image) return `image ${image}`;
  const binary = env.WAFFLE_RELAY_SERVER_BIN!;
  if (!existsSync(binary)) throw new Error(`--${side} binary ${binary} does not exist`);
  return `sha256 ${createHash("sha256").update(readFileSync(binary)).digest("hex")}`;
}

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/**
 * A scenario's endpoints: exactly the roles it runs, once each, each with a finite interval of at
 * least MIN_HEADROOM_SECONDS and a finite CPU measurement (else this throws: a missing sample is
 * unjudged, never saturated); the ones without headroom are returned.
 */
function saturatedEndpoints(row: Row, label: string): Omit<Saturated, "pair">[] {
  const endpoints = row.endpoints ?? [];
  const roles = JSON.stringify(endpoints.map((entry) => entry.role).sort());
  const wanted = JSON.stringify(endpointRoles(row.scenario));
  if (roles !== wanted)
    throw new Error(`${label}: ${row.scenario} endpoints ${roles}, expected ${wanted} once each`);
  const unjudged = endpoints.filter(
    (entry) => !(finite(entry.seconds) && entry.seconds >= MIN_HEADROOM_SECONDS),
  );
  if (unjudged.length)
    throw new Error(
      `${label}: ${row.scenario} intervals too short to judge headroom for ${unjudged.map((entry) => `${entry.role} (${entry.seconds} s)`).join(", ")}; use a larger --gib`,
    );
  const unmeasured = endpoints.filter(
    (entry) => !(finite(entry.mainCores) && entry.mainCores >= 0),
  );
  if (unmeasured.length)
    throw new Error(
      `${label}: ${row.scenario} has no CPU measurement for ${unmeasured.map((entry) => `${entry.role} (${entry.mainCores})`).join(", ")}, so its headroom is unjudged`,
    );
  return endpoints
    .filter((entry) => entry.mainCores! >= HEADROOM)
    .map((entry) => ({ role: String(entry.role), thread: "main", cores: entry.mainCores! }));
}

/** Throws unless a transfer row moved exactly the bytes the requested workload runs. */
function checkBytes(row: Row, label: string): void {
  const wanted = transferBytes(row.scenario, requested.totalBytes);
  if (wanted !== undefined && row.bytes !== wanted)
    throw new Error(
      `${label}: ${row.scenario} moved ${row.bytes} bytes, the workload is ${wanted}`,
    );
}

/** Why a report's identity or workload is not the one this role asked for, or undefined. */
function identityProblem(result: Bench, env: Record<string, string>): string | undefined {
  // A report from another implementation than the role asked for would compare the wrong thing.
  const wanted = nativeRole;
  if (result.server !== wanted.server || result.runtime !== wanted.runtime)
    return `asked for ${wanted.server}/${wanted.runtime}, the report is from ${result.server}/${result.runtime}`;
  const stated = JSON.stringify({
    window: result.window,
    gib: result.gib,
    scenarios: result.scenarios,
  });
  const asked = JSON.stringify({ window: requested.window, gib: requested.gib, scenarios });
  return stated === asked ? undefined : `the report ran ${stated}, the command asked for ${asked}`;
}

/** The metric values of one scenario row; throws unless all are there and finite. */
function metrics(row: Row, label: string): [string, number][] {
  return METRICS.filter(([, , , applies]) => applies.test(row.scenario)).map(([name, read]) => {
    const value = read(row);
    if (value === undefined || !Number.isFinite(value) || value <= 0)
      throw new Error(`${label}: ${row.scenario} ${name} is ${String(value)}`);
    return [`${row.scenario} ${name}`, value];
  });
}

/** One bench run for `side`; throws when it cannot count as evidence for that side. */
function bench(env: Record<string, string>, label: string, side: Side): Run {
  // Without --no-env-file, Bun would load a .env file's artifact settings into each run.
  const run = spawnSync("bun", ["--no-env-file", script].concat(benchArgs), {
    env: { ...inherited, ...env },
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
  const identity = identityProblem(result, env);
  if (identity) throw new Error(`${label}: ${identity}`);
  const values = new Map<string, number>();
  const saturated = new Map<string, Omit<Saturated, "pair">[]>();
  for (const scenario of scenarios) {
    const row = result.rows?.find((entry) => entry.scenario === scenario);
    if (!row) throw new Error(`${label}: no ${scenario} row`);
    checkBytes(row, label);
    const busy = saturatedEndpoints(row, label);
    // A saturated baseline understates the baseline and inflates every ratio against it.
    if (busy.length && side === "baseline")
      throw new Error(
        `${label}: ${scenario} baseline has no endpoint headroom: ${busy.map((entry) => `${entry.role} ${entry.thread} thread at ${entry.cores.toFixed(2)} cores`).join(", ")} (limit ${HEADROOM})`,
      );
    if (busy.length) saturated.set(scenario, busy);
    for (const [key, value] of metrics(row, label)) values.set(key, value);
  }
  process.stderr.write(`${label}: ${values.size} metrics\n`);
  return { values, saturated };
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

interface Session {
  readonly ratios: Map<string, number[]>;
  /** Measured values per row key, by pair: `a` and `b` as run. */
  readonly measured: Map<string, { readonly a: number[]; readonly b: number[] }>;
  /** Saturated `a` endpoints per row key, by pair. */
  readonly saturated: Map<string, Saturated[]>;
}

function session(
  a: Record<string, string>,
  aSide: Side,
  b: Record<string, string>,
  label: string,
): Session {
  const collected = new Map<string, number[]>(expectedKeys.map((key) => [key, []]));
  const measured = new Map(
    expectedKeys.map((key) => [key, { a: [] as number[], b: [] as number[] }]),
  );
  const saturated = new Map<string, Saturated[]>(expectedKeys.map((key) => [key, []]));
  for (let pair = 0; pair < pairs; pair++) {
    // ABBA: alternate which side runs first so drift does not favour one side.
    const first = pair % 2 === 0;
    const left = first ? bench(a, `${label} pair ${pair + 1} A`, aSide) : undefined;
    const right = bench(b, `${label} pair ${pair + 1} B`, "baseline");
    const lateLeft = left ?? bench(a, `${label} pair ${pair + 1} A`, aSide);
    for (const [key, value] of ratios(lateLeft.values, right.values)) {
      collected.get(key)!.push(value);
      measured.get(key)!.a.push(lateLeft.values.get(key)!);
      measured.get(key)!.b.push(right.values.get(key)!);
      const busy = lateLeft.saturated.get(scenarioOf(key)) ?? [];
      saturated.get(key)!.push(...busy.map((entry) => ({ pair: pair + 1, ...entry })));
    }
  }
  for (const [key, values] of collected)
    if (values.length !== pairs || !values.every(Number.isFinite))
      throw new Error(`${label}: ${key} has ${values.length} of ${pairs} finite ratios`);
  return { ratios: collected, measured, saturated };
}

const median = (values: readonly number[]) => {
  const sorted = values.toSorted((x, y) => x - y);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

/**
 * A row's verdict. A lower bound (any pair's candidate run saturated) understates the candidate,
 * so its median is a lower bound too: at or above the floor it passes, below it decides nothing.
 */
function verdict(statistic: number, floor: number, lowerBound: boolean) {
  if (statistic >= floor) return lowerBound ? "pass (lower bound)" : "pass";
  return lowerBound ? "inconclusive" : "fail";
}

try {
  const artifacts = {
    candidate: artifact(candidate, "candidate"),
    baseline: artifact(baseline, "baseline"),
  };
  if (artifacts.candidate === artifacts.baseline)
    throw new Error(`candidate and baseline are the same artifact (${artifacts.candidate})`);
  const compared = session(candidate, "candidate", baseline, "candidate/baseline");
  const aa = session(baseline, "baseline", baseline, "A/A");
  const rows = expectedKeys.map((key) => {
    const values = compared.ratios.get(key)!;
    const statistic = median(values);
    const allowance = Math.max(...aa.ratios.get(key)!.map((value) => Math.abs(value - 1)));
    const floor = 1 - allowance;
    const saturated = compared.saturated.get(key)!;
    const lowerBound = saturated.length > 0;
    const { a, b } = compared.measured.get(key)!;
    return {
      row: key,
      ratios: values,
      median: statistic,
      candidate: { values: a, median: median(a) },
      baseline: { values: b, median: median(b) },
      allowance,
      floor,
      lowerBound,
      saturated,
      verdict: verdict(statistic, floor, lowerBound),
    };
  });
  const report = {
    pairs,
    candidate,
    baseline,
    artifacts,
    benchArgs,
    aa: Object.fromEntries(aa.ratios),
    rows,
  };
  const text = JSON.stringify(report, null, 2) + "\n";
  const output = option("--output");
  if (output) writeFileSync(output, text);
  process.stdout.write(text);
  for (const row of rows) {
    const busy = row.saturated
      .map((entry) => `pair ${entry.pair} ${entry.role} ${entry.cores.toFixed(2)}`)
      .join(", ");
    process.stderr.write(
      `${row.verdict}  ${row.row}: median ${row.median.toFixed(3)} (floor ${row.floor.toFixed(3)})${busy ? `; saturated: ${busy}` : ""}\n`,
    );
  }
  process.exit(rows.every((row) => row.verdict.startsWith("pass")) ? 0 : 1);
} catch (error) {
  process.stderr.write(`session rejected: ${describe(error)}\n`);
  process.exit(1);
}

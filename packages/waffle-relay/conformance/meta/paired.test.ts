// The gate B statistic refuses incomplete evidence: an empty, partial or non-finite bench report,
// one with an endpoint missing or judged over too short an interval (either side), one from another
// role, and one that does not state the requested workload reject the session with a non-zero exit.
// Headroom follows the design's rule: a saturated baseline is rejected; a saturated candidate is a
// lower bound that passes only by clearing the floor and is inconclusive below it. Each row keeps
// both sides' measured values, which absolute targets are fixed from.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot } from "../launcher.ts";

const paired = join(import.meta.dir, "../bench/paired.ts");
const stub = join(import.meta.dir, "../fixtures/bench-stub.ts");
// Two distinct stand-in binaries; the stub never runs them, the session hashes them.
const scratch = mkdtempSync(join(scratchRoot(), "relay-paired-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const candidateBin = join(scratch, "candidate-relay");
const baselineBin = join(scratch, "baseline-relay");
writeFileSync(candidateBin, "candidate");
writeFileSync(baselineBin, "baseline");
const NATIVE = `WAFFLE_RELAY_SERVER_BIN=${candidateBin}`;
const BASELINE = `WAFFLE_RELAY_SERVER_BIN=${baselineBin}`;

function session(
  candidate: string,
  baseline = "BENCH_STUB=good",
  env: Record<string, string> = {},
  baselineArtifact = BASELINE,
  cwd?: string,
) {
  const run = spawnSync(
    "bun",
    [
      paired,
      "--pairs",
      "5",
      "--bench",
      stub,
      "--candidate",
      candidate,
      "--baseline",
      `${baselineArtifact} ${baseline}`.trim(),
      "--",
      "--scenarios",
      "up1,latency",
    ],
    { encoding: "utf8", env: { ...process.env, ...env }, cwd },
  );
  return { ...run, report: run.stdout ? JSON.parse(run.stdout) : undefined };
}

interface ReportRow {
  row: string;
  ratios: number[];
  lowerBound: boolean;
  verdict: string;
  saturated: { pair: number; role: string; thread: string; cores: number }[];
  candidate: { values: number[]; median: number };
  baseline: { values: number[]; median: number };
}

for (const [variant, reason] of [
  ["empty", "no up1 row"],
  ["missing", "up1 CPU s/GiB is undefined"],
  ["nan", "up1 MiB/s is null"],
  ["unjudged", "up1 intervals too short to judge headroom for client 0 (0.05 s)"],
  ["lost-endpoint", 'up1 endpoints ["target 0"], expected ["client 0","target 0"] once each'],
  [
    "duplicate-role",
    'up1 endpoints ["target 0","target 0"], expected ["client 0","target 0"] once each',
  ],
  ["no-cpu", "up1 has no CPU measurement for client 0 (null), so its headroom is unjudged"],
  ["short-transfer", "up1 moved 67108864 bytes, the workload is 1073741824"],
  ["no-workload", 'the report ran {"scenarios":["up1","latency"]}'],
  ["rejected", "bench rejected: stub rejection"],
] as const)
  test(`a ${variant} candidate report rejects the session`, () => {
    const run = session(`${NATIVE} BENCH_STUB=${variant}`);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("session rejected");
    expect(run.stderr).toContain(reason);
    expect(run.stdout).toBe("");
  });

test("an unjudged baseline rejects the session", () => {
  const run = session(`${NATIVE} BENCH_STUB=good`, "BENCH_STUB=unjudged");
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("up1 intervals too short to judge headroom for client 0 (0.05 s)");
  expect(run.stdout).toBe("");
});

for (const [variant, reason] of [
  [
    "duplicate-role",
    'up1 endpoints ["target 0","target 0"], expected ["client 0","target 0"] once each',
  ],
  ["no-cpu", "up1 has no CPU measurement for client 0 (null), so its headroom is unjudged"],
] as const)
  test(`a ${variant} baseline report rejects the session`, () => {
    const run = session(`${NATIVE} BENCH_STUB=good`, `BENCH_STUB=${variant}`);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(reason);
    expect(run.stdout).toBe("");
  });

test("a saturated baseline rejects the session", () => {
  const run = session(`${NATIVE} BENCH_STUB=good`, "BENCH_STUB=saturated-fast");
  expect(run.status).toBe(1);
  expect(run.stderr).toContain(
    "up1 baseline has no endpoint headroom: target 0 main thread at 0.90 cores (limit 0.8)",
  );
  expect(run.stdout).toBe("");
});

test("a saturated native candidate that clears the floor passes as a lower bound", () => {
  const run = session(`${NATIVE} BENCH_STUB=saturated-fast`);
  expect(run.status).toBe(0);
  const rows = run.report.rows as ReportRow[];
  const up1 = rows.filter((row) => row.row.startsWith("up1 "));
  for (const row of up1) {
    expect(row).toMatchObject({ lowerBound: true, verdict: "pass (lower bound)" });
    expect(row.saturated).toHaveLength(5);
    expect(row.saturated[0]).toEqual({ pair: 1, role: "target 0", thread: "main", cores: 0.9 });
  }
  expect(up1.find((row) => row.row === "up1 MiB/s")!.ratios).toEqual([1.2, 1.2, 1.2, 1.2, 1.2]);
  for (const row of rows.filter((entry) => entry.row.startsWith("latency ")))
    expect(row).toMatchObject({ lowerBound: false, verdict: "pass", saturated: [] });
});

test("a saturated native candidate below the floor is inconclusive and rejects the session", () => {
  const run = session(`${NATIVE} BENCH_STUB=saturated-slow`);
  expect(run.status).toBe(1);
  const rows = run.report.rows as ReportRow[];
  expect(rows.find((row) => row.row === "up1 MiB/s")).toMatchObject({
    lowerBound: true,
    verdict: "inconclusive",
  });
  expect(run.stderr).toContain("inconclusive  up1 MiB/s: median 0.800 (floor 1.000)");
});

test("a complete session reports every scenario and metric", () => {
  const run = session(`${NATIVE} BENCH_STUB=good`);
  expect(run.status).toBe(0);
  const rows = run.report.rows as ReportRow[];
  expect(rows.map((row) => row.row)).toEqual([
    "up1 MiB/s",
    "up1 CPU s/GiB",
    "latency open p50 ms",
    "latency open p99 ms",
  ]);
  for (const row of rows) expect(row).toMatchObject({ lowerBound: false, verdict: "pass" });
  for (const row of rows) expect(row.ratios).toHaveLength(5);
});

test("each row records both sides' measured values and their medians", () => {
  const run = session(`${NATIVE} BENCH_STUB=saturated-fast`);
  expect(run.status).toBe(0);
  const rows = run.report.rows as ReportRow[];
  expect(rows.find((row) => row.row === "up1 MiB/s")).toMatchObject({
    candidate: { values: [600, 600, 600, 600, 600], median: 600 },
    baseline: { values: [500, 500, 500, 500, 500], median: 500 },
  });
  expect(rows.find((row) => row.row === "latency open p99 ms")).toMatchObject({
    candidate: { values: [2, 2, 2, 2, 2], median: 2 },
    baseline: { values: [2, 2, 2, 2, 2], median: 2 },
  });
});

test("a report from another server than the role selects rejects the session", () => {
  const run = session(`${NATIVE} BENCH_STUB=good BENCH_STUB_SERVER=other`);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("asked for native/native, the report is from other/native");
  expect(run.stdout).toBe("");
});

test("a candidate run with another window than the command asked for rejects the session", () => {
  const run = session(`${NATIVE} BENCH_STUB=good BENCH_STUB_WINDOW=65536`);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('the report ran {"window":65536,');
  expect(run.stdout).toBe("");
});

test("an inherited image setting never replaces either side's binary", () => {
  const log = join(scratch, "artifacts.jsonl");
  const run = session(`${NATIVE} BENCH_STUB=good`, "BENCH_STUB=good", {
    WAFFLE_RELAY_SERVER_IMAGE: "ghcr.io/example/relay:inherited",
    BENCH_STUB_LOG: log,
  });
  expect(run.status).toBe(0);
  const runs = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { bin: string | null; image: string | null });
  // 5 candidate/baseline pairs and 5 A/A pairs, two runs each.
  expect(runs).toHaveLength(20);
  expect(runs.filter((entry) => entry.image !== null)).toEqual([]);
  expect(runs.filter((entry) => entry.bin === candidateBin)).toHaveLength(5);
  expect(runs.filter((entry) => entry.bin === baselineBin)).toHaveLength(15);
  expect(run.report.artifacts.candidate).not.toBe(run.report.artifacts.baseline);
});

test("an image setting in a .env file never replaces either side's binary", () => {
  // Bun loads .env from the working directory into the session and into each bench run.
  const project = join(scratch, "dotenv-project");
  mkdirSync(project);
  writeFileSync(join(project, ".env"), "WAFFLE_RELAY_SERVER_IMAGE=ghcr.io/example/relay:dotenv\n");
  const log = join(scratch, "dotenv.jsonl");
  const run = session(
    `${NATIVE} BENCH_STUB=good`,
    "BENCH_STUB=good",
    { BENCH_STUB_LOG: log },
    BASELINE,
    project,
  );
  expect(run.status).toBe(0);
  const runs = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { bin: string | null; image: string | null });
  expect(runs).toHaveLength(20);
  expect(runs.filter((entry) => entry.image !== null)).toEqual([]);
  expect(runs.filter((entry) => entry.bin === candidateBin)).toHaveLength(5);
  expect(runs.filter((entry) => entry.bin === baselineBin)).toHaveLength(15);
});

test("a candidate with the baseline's contents rejects the session before any run", () => {
  const copy = join(scratch, "baseline-copy");
  writeFileSync(copy, readFileSync(baselineBin));
  const log = join(scratch, "same.jsonl");
  const run = session(`WAFFLE_RELAY_SERVER_BIN=${copy} BENCH_STUB=good`, "BENCH_STUB=good", {
    BENCH_STUB_LOG: log,
  });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("candidate and baseline are the same artifact (sha256 ");
  expect(run.stdout).toBe("");
  expect(() => readFileSync(log)).toThrow();
});

test("the same image on both sides rejects the session", () => {
  const image = "WAFFLE_RELAY_SERVER_IMAGE=ghcr.io/example/relay@sha256:00";
  const run = session(`${image} BENCH_STUB=good`, "BENCH_STUB=good", {}, image);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("candidate and baseline are the same artifact (image ");
});

for (const [label, candidate, reason] of [
  ["neither artifact", "BENCH_STUB=good", "it sets neither"],
  [
    "both artifacts",
    `${NATIVE} WAFFLE_RELAY_SERVER_IMAGE=ghcr.io/example/relay@sha256:00 BENCH_STUB=good`,
    "it sets WAFFLE_RELAY_SERVER_BIN and WAFFLE_RELAY_SERVER_IMAGE",
  ],
  ["a missing binary", "WAFFLE_RELAY_SERVER_BIN=/nonexistent/relay", "does not exist"],
] as const)
  test(`a candidate naming ${label} rejects the session`, () => {
    const run = session(candidate);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(reason);
    expect(run.stdout).toBe("");
  });

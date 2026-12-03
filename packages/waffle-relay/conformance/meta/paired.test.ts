// The gate B statistic refuses incomplete evidence: an empty, partial, non-finite or saturated
// bench report rejects the session with a non-zero exit, and a complete one produces every row.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const paired = join(import.meta.dir, "../bench/paired.ts");
const stub = join(import.meta.dir, "../fixtures/bench-stub.ts");

function session(candidate: string, environment = `BENCH_STUB=${candidate}`) {
  return spawnSync(
    "bun",
    [
      paired,
      "--pairs",
      "5",
      "--bench",
      stub,
      "--candidate",
      environment,
      "--baseline",
      "BENCH_STUB=good",
      "--",
      "--scenarios",
      "up1,latency",
    ],
    { encoding: "utf8" },
  );
}

for (const variant of ["empty", "missing", "nan", "saturated", "unjudged", "rejected"])
  test(`a ${variant} bench report rejects the session`, () => {
    const run = session(variant);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("session rejected");
    expect(run.stdout).toBe("");
  });

test("a complete session reports every scenario and metric", () => {
  const run = session("good");
  const report = JSON.parse(run.stdout) as { rows: { row: string; ratios: number[] }[] };
  expect(report.rows.map((row) => row.row)).toEqual([
    "up1 MiB/s",
    "up1 CPU s/GiB",
    "latency open p50 ms",
    "latency open p99 ms",
  ]);
  for (const row of report.rows) expect(row.ratios).toHaveLength(5);
});

test("a report from another server than the role selects rejects the session", () => {
  const run = session(
    "good",
    "WAFFLE_RELAY_CONFORMANCE_SERVER=native BENCH_STUB=good BENCH_STUB_SERVER=typescript",
  );
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("asked for native/native, the report is from typescript/node");
  expect(run.stdout).toBe("");
});

test("a candidate run with another window than the baseline rejects the session", () => {
  const run = session("good", "BENCH_STUB=good BENCH_STUB_WINDOW=65536");
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("differs from the session's");
  expect(run.stdout).toBe("");
});

test("a native candidate against a TypeScript baseline is accepted when each reports its role", () => {
  const run = session("good", "WAFFLE_RELAY_CONFORMANCE_SERVER=native BENCH_STUB=good");
  expect(run.status).toBe(0);
  expect(JSON.parse(run.stdout).rows).toHaveLength(4);
});

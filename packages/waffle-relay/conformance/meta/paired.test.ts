// The gate B statistic refuses incomplete evidence: an empty, partial, non-finite or saturated
// bench report rejects the session with a non-zero exit, and a complete one produces every row.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const paired = join(import.meta.dir, "../bench/paired.ts");
const stub = join(import.meta.dir, "../fixtures/bench-stub.ts");

function session(candidate: string) {
  return spawnSync(
    "bun",
    [
      paired,
      "--pairs",
      "5",
      "--bench",
      stub,
      "--candidate",
      `BENCH_STUB=${candidate}`,
      "--baseline",
      "BENCH_STUB=good",
      "--",
      "--scenarios",
      "up1,latency",
    ],
    { encoding: "utf8" },
  );
}

for (const variant of ["empty", "missing", "nan", "saturated", "rejected"])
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

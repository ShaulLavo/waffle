// The bench measures payload transfer only. With every sender holding its FIN back for two seconds
// after its last byte, the interval's boundary must fall before the first FIN a receiver saw, by
// most of the delay. Asserting the boundary against the observed FIN, not a duration, sets no
// throughput floor on a slow host.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { PROFILE } from "../support/rows.ts";

const bench = join(import.meta.dir, "../bench/run.ts");
const DELAY_MS = 2000;

// A live bench run: qualification only (test:conformance:qualification), not hosted CI.
test.skipIf(PROFILE !== "qualification")(
  "a delayed FIN stays outside the measured interval",
  () => {
    const started = performance.now();
    const run = spawnSync("bun", [bench, "--scenarios", "up1,down1", "--gib", "0.0625"], {
      env: { ...process.env, BENCH_FIN_DELAY_MS: String(DELAY_MS) },
      encoding: "utf8",
      timeout: 120_000,
    });
    // The control is in force: each scenario waited out its delay.
    expect(performance.now() - started).toBeGreaterThanOrEqual(2 * DELAY_MS);
    const report = JSON.parse(run.stdout) as {
      rejected?: string;
      rows: {
        scenario: string;
        seconds: number;
        serverCores: number;
        boundary: { lastByteMs: number; firstFinMs: number };
      }[];
    };
    expect(report.rejected).toBeUndefined();
    expect(report.rows.map((row) => row.scenario)).toEqual(["up1", "down1"]);
    for (const row of report.rows) {
      expect(row.boundary.lastByteMs).toBeCloseTo(row.seconds * 1000, 6);
      expect(row.boundary.firstFinMs - row.boundary.lastByteMs).toBeGreaterThan(DELAY_MS * 0.75);
      expect(Number.isFinite(row.serverCores)).toBe(true);
    }
  },
  150_000,
);

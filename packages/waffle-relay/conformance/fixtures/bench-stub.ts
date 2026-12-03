// A bench stand-in for meta/paired.test.ts. BENCH_STUB picks the report: `good` (every scenario
// and metric), `empty` (no rows), `missing` (no CPU per GiB), `nan` (a non-finite throughput),
// `saturated` (an endpoint without headroom) or `rejected`.
const scenarios = ["up1", "latency"];
const good = {
  scenarios,
  rows: [
    {
      scenario: "up1",
      mibPerSecond: 500 + Math.random(),
      cpuPerGiB: 2 + Math.random() / 100,
      headroom: { limit: 0.8, busiest: 0.4 },
    },
    {
      scenario: "latency",
      latencyMs: { p50: 1 + Math.random() / 100, p99: 2, max: 3 },
      headroom: { limit: 0.8, busiest: 0.2 },
    },
  ],
};
const variants: Record<string, unknown> = {
  good,
  empty: { scenarios, rows: [] },
  missing: { scenarios, rows: [{ ...good.rows[0], cpuPerGiB: undefined }, good.rows[1]] },
  nan: { scenarios, rows: [{ ...good.rows[0], mibPerSecond: null }, good.rows[1]] },
  saturated: {
    scenarios,
    rows: [{ ...good.rows[0], headroom: { limit: 0.8, busiest: 0.95 } }, good.rows[1]],
  },
  rejected: { scenarios, rows: [], rejected: "stub rejection" },
};
const report = variants[process.env.BENCH_STUB ?? "good"];
process.stdout.write(JSON.stringify(report) + "\n");
process.exit(process.env.BENCH_STUB === "rejected" ? 1 : 0);

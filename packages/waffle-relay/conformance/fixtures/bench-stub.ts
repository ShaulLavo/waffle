// A bench stand-in for meta/paired.test.ts. BENCH_STUB picks the report: `good` (every scenario
// and metric), `empty` (no rows), `missing` (no CPU per GiB), `nan` (a non-finite throughput),
// `saturated` (an endpoint without headroom), `unjudged` (an interval too short to judge) or
// `rejected`. BENCH_STUB_SERVER and
// BENCH_STUB_WINDOW make it report another server or window than it was asked for.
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
  unjudged: {
    scenarios,
    rows: [
      { ...good.rows[0], headroom: { limit: 0.8, busiest: null, unjudged: ["client 0"] } },
      good.rows[1],
    ],
  },
};
// The identity bench/run.ts reports: the selected server unless BENCH_STUB_SERVER overrides it,
// and the window unless BENCH_STUB_WINDOW overrides it.
const server =
  process.env.BENCH_STUB_SERVER ?? process.env.WAFFLE_RELAY_CONFORMANCE_SERVER ?? "typescript";
const identity = {
  server,
  runtime: server === "typescript" ? (process.env.WAFFLE_RELAY_TS_RUNTIME ?? "node") : "native",
  window: Number(process.env.BENCH_STUB_WINDOW ?? 262144),
  gib: 1,
};
const report = { ...identity, ...(variants[process.env.BENCH_STUB ?? "good"] as object) };
process.stdout.write(JSON.stringify(report) + "\n");
process.exit(process.env.BENCH_STUB === "rejected" ? 1 : 0);

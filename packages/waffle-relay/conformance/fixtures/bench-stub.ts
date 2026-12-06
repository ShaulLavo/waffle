// A bench stand-in for meta/paired.test.ts, with fixed numbers so every verdict is deterministic
// (the A/A allowance is 0 and the floor 1). BENCH_STUB picks the report: `good` (every scenario,
// metric and endpoint), `empty` (no rows), `missing` (no CPU per GiB), `nan` (a non-finite
// throughput), `saturated-fast` and `saturated-slow` (the up1 target's main thread at 0.9 cores,
// with 600 or 400 MiB/s against good's 500), `unjudged` (a finite busiest summary but one
// endpoint's interval too short to judge, as a fast server produces), `lost-endpoint` (a scenario
// reports one of its two endpoints), `duplicate-role` (`target 0` twice and no `client 0`), `no-cpu`
// (an endpoint without a CPU sample), `short-transfer` (the header states the request, the up1 row
// moved 64 MiB), `no-workload` (no window or size stated) or `rejected`. BENCH_STUB_SERVER and BENCH_STUB_WINDOW make it report another server or window than
// it was asked for. BENCH_STUB_LOG names a file that each run appends the server artifact settings
// it received to, one JSON line per run.
import { appendFileSync } from "node:fs";
import { nativeRole } from "../support/role.ts";

const scenarios = ["up1", "latency"];
const endpoint = (role: string, mainCores = 0.4, seconds = 1) => ({ role, seconds, mainCores });
const good = {
  scenarios,
  rows: [
    {
      scenario: "up1",
      bytes: 2 ** 30,
      mibPerSecond: 500,
      cpuPerGiB: 2,
      endpoints: [endpoint("target 0"), endpoint("client 0")],
      headroom: { limit: 0.8, busiest: 0.4, unjudged: [] },
    },
    {
      scenario: "latency",
      latencyMs: { p50: 1, p99: 2, max: 3 },
      endpoints: [endpoint("target", 0.2), endpoint("client", 0.2)],
      headroom: { limit: 0.8, busiest: 0.2, unjudged: [] },
    },
  ],
};
const up1 = good.rows[0]!;
const variants: Record<string, unknown> = {
  good,
  empty: { scenarios, rows: [] },
  missing: { scenarios, rows: [{ ...up1, cpuPerGiB: undefined }, good.rows[1]] },
  nan: { scenarios, rows: [{ ...up1, mibPerSecond: null }, good.rows[1]] },
  "saturated-fast": {
    scenarios,
    rows: [
      { ...up1, mibPerSecond: 600, endpoints: [endpoint("target 0", 0.9), endpoint("client 0")] },
      good.rows[1],
    ],
  },
  "saturated-slow": {
    scenarios,
    rows: [
      { ...up1, mibPerSecond: 400, endpoints: [endpoint("target 0", 0.9), endpoint("client 0")] },
      good.rows[1],
    ],
  },
  unjudged: {
    scenarios,
    rows: [
      {
        ...up1,
        endpoints: [endpoint("target 0"), endpoint("client 0", 0.4, 0.05)],
        headroom: { limit: 0.8, busiest: 0.4 },
      },
      good.rows[1],
    ],
  },
  "lost-endpoint": {
    scenarios,
    rows: [{ ...up1, endpoints: [endpoint("target 0")] }, good.rows[1]],
  },
  "duplicate-role": {
    scenarios,
    rows: [{ ...up1, endpoints: [endpoint("target 0"), endpoint("target 0")] }, good.rows[1]],
  },
  "no-cpu": {
    scenarios,
    rows: [
      {
        ...up1,
        endpoints: [endpoint("target 0"), { role: "client 0", seconds: 1, mainCores: null }],
      },
      good.rows[1],
    ],
  },
  "short-transfer": { scenarios, rows: [{ ...up1, bytes: 64 * 2 ** 20 }, good.rows[1]] },
  "no-workload": { scenarios, rows: good.rows, window: undefined, gib: undefined },
  rejected: { scenarios, rows: [], rejected: "stub rejection" },
};
const identity = {
  ...nativeRole,
  server: process.env.BENCH_STUB_SERVER ?? nativeRole.server,
  window: Number(process.env.BENCH_STUB_WINDOW ?? 262144),
  gib: 1,
};
if (process.env.BENCH_STUB_LOG)
  appendFileSync(
    process.env.BENCH_STUB_LOG,
    JSON.stringify({
      bin: process.env.WAFFLE_RELAY_SERVER_BIN ?? null,
      image: process.env.WAFFLE_RELAY_SERVER_IMAGE ?? null,
    }) + "\n",
  );
const report = { ...identity, ...(variants[process.env.BENCH_STUB ?? "good"] as object) };
process.stdout.write(JSON.stringify(report) + "\n");
process.exit(process.env.BENCH_STUB === "rejected" ? 1 : 0);

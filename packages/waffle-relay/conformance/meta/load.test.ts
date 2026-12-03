// The headroom rule divides each endpoint's CPU by its own interval, and judges it only over at
// least MIN_HEADROOM_SECONDS: a fast server that finishes in 0.05 s is not failed on 10 ms CPU
// ticks. An endpoint that finished at 0.6 s of a 1 s scenario after 0.54 s of main-thread CPU ran
// at 0.9 cores and has no headroom.
import { expect, test } from "bun:test";
import { MIN_HEADROOM_SECONDS, endpointLoads, type Sample } from "../bench/load.ts";

const cpu = (main: number) => ({ main, total: main });
const start = 1_000_000;
const early: Sample = { role: "client 0", at: start + 600, before: cpu(1), after: cpu(1.54) };
const late: Sample = { role: "target 0", at: start + 1000, before: cpu(2), after: cpu(2.3) };

test("an endpoint saturated over its own interval is rejected, whatever the scenario's length", () => {
  expect(() => endpointLoads(start, [early, late])).toThrow(
    /no headroom: client 0 main thread at 0\.90 cores over its 0\.600 s/,
  );
});

test("each endpoint's cores use its own interval", () => {
  const idle: Sample = { ...early, after: cpu(1.18) };
  const { endpoints, headroom } = endpointLoads(start, [idle, late]);
  expect(endpoints.map((entry) => [entry.role, entry.seconds, entry.mainCores])).toEqual([
    ["client 0", 0.6, expect.closeTo(0.3, 9)],
    ["target 0", 1, expect.closeTo(0.3, 9)],
  ]);
  expect(headroom.busiest).toBeCloseTo(0.3, 9);
});

test("an interval that does not end after go is refused", () => {
  expect(() => endpointLoads(start, [{ ...early, at: start }])).toThrow(/not positive/);
});

test("an interval shorter than the minimum is reported unjudged, not failed", () => {
  // A fast server's endpoint: 64 MiB in 0.05 s, 0.82 cores on 10 ms ticks.
  const fast: Sample = { role: "client 0", at: start + 50, before: cpu(1), after: cpu(1.041) };
  expect(MIN_HEADROOM_SECONDS).toBeGreaterThan(0.05);
  const { headroom } = endpointLoads(start, [fast, late]);
  expect(headroom).toMatchObject({ busiest: expect.closeTo(0.3, 9), unjudged: ["client 0"] });
  const alone = endpointLoads(start, [fast]).headroom;
  expect(alone).toMatchObject({ busiest: null, unjudged: ["client 0"] });
});

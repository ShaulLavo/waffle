// The headroom rule, apart from the processes it measures so it can be tested with synthetic
// samples. Each endpoint's CPU is counted from `go` to its own last payload byte (its `last`
// event), so its cores are that CPU divided by that same interval. Dividing by the scenario's
// whole interval would hide an endpoint that finished early at full load. This module names the
// saturated and unjudged endpoints; the gate (bench/paired.ts) decides what each means for a role.
import type { processCpu } from "./stream.ts";

/** Largest share of its interval an endpoint's main thread may be busy and still have headroom. */
export const HEADROOM = 0.8;

/**
 * Shortest interval headroom is judged over. CPU times are nanosecond schedstat counters, so the
 * error left is where the interval starts: the coordinator stamps `go` a few milliseconds before
 * an endpoint acts on it, which over 0.1 s understates its cores by a few percent. A shorter
 * interval (startup, a JIT warm-up) says nothing about saturation, so its endpoint is reported as
 * unjudged; the gate (bench/paired.ts) refuses unjudged endpoints and asks for a larger transfer.
 */
export const MIN_HEADROOM_SECONDS = 0.1;

export type Cpu = ReturnType<typeof processCpu>;

export interface Sample {
  readonly role: string;
  /** Wall time (ms, epoch-based) at the end of this endpoint's interval. */
  readonly at: number;
  readonly before: Cpu;
  readonly after: Cpu;
}

export interface Load {
  readonly role: string;
  /** This endpoint's own interval: `go` to its last payload byte. */
  readonly seconds: number;
  /** Main-thread cores over its own interval: the headroom rule. */
  readonly mainCores: number;
  /** Whole-process cores over its own interval, hashing threads included. */
  readonly totalCores: number;
}

/** An endpoint whose main thread was busy HEADROOM or more of a judged interval. */
export interface Saturation {
  readonly role: string;
  readonly thread: "main";
  readonly cores: number;
  readonly seconds: number;
}

/**
 * Each endpoint's load over its own interval from `start`. Endpoints judged over at least
 * MIN_HEADROOM_SECONDS without headroom are listed as `saturated`; shorter ones as `unjudged`.
 */
export function endpointLoads(start: number, samples: readonly Sample[]) {
  const endpoints: Load[] = samples.map((sample) => {
    const seconds = (sample.at - start) / 1000;
    if (!(seconds > 0)) throw new Error(`${sample.role}: interval ${seconds} s is not positive`);
    return {
      role: sample.role,
      seconds,
      mainCores: (sample.after.main - sample.before.main) / seconds,
      totalCores: (sample.after.total - sample.before.total) / seconds,
    };
  });
  const judged = endpoints.filter((entry) => entry.seconds >= MIN_HEADROOM_SECONDS);
  const unjudged = endpoints
    .filter((entry) => entry.seconds < MIN_HEADROOM_SECONDS)
    .map((entry) => entry.role);
  const busiest = judged.length ? Math.max(...judged.map((entry) => entry.mainCores)) : null;
  const saturated: Saturation[] = judged
    .filter((entry) => entry.mainCores >= HEADROOM)
    .map((entry) => ({
      role: entry.role,
      thread: "main",
      cores: entry.mainCores,
      seconds: entry.seconds,
    }));
  return {
    endpoints,
    headroom: { limit: HEADROOM, busiest, minSeconds: MIN_HEADROOM_SECONDS, unjudged, saturated },
  };
}

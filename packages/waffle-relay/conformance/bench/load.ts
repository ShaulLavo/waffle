// The headroom rule, apart from the processes it measures so it can be tested with synthetic
// samples. Each endpoint's CPU is counted from `go` to its own last payload byte (its `last`
// event), so its cores are that CPU divided by that same interval. Dividing by the scenario's
// whole interval would hide an endpoint that finished early at full load.
import type { processCpu } from "./stream.ts";

/** Largest share of its interval an endpoint's main thread may be busy. */
export const HEADROOM = 0.8;

/**
 * Shortest interval headroom is judged over. CPU times come from /proc in 10 ms clock ticks, so a
 * delta can be off by two ticks: 0.4 cores over 0.05 s, 0.04 cores over 0.5 s. A shorter interval
 * says nothing about saturation, so its endpoint is reported as unjudged instead of failing; the
 * gate (bench/paired.ts) refuses unjudged endpoints and asks for a larger transfer.
 */
export const MIN_HEADROOM_SECONDS = 0.5;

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

/**
 * Each endpoint's load over its own interval from `start`. Throws when an endpoint judged over at
 * least MIN_HEADROOM_SECONDS lacks headroom; shorter ones are listed as `unjudged`.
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
  const saturated = judged.filter((entry) => entry.mainCores >= HEADROOM);
  if (saturated.length)
    throw new Error(
      `no headroom: ${saturated.map((entry) => `${entry.role} main thread at ${entry.mainCores.toFixed(2)} cores over its ${entry.seconds.toFixed(3)} s`).join(", ")} (limit ${HEADROOM})`,
    );
  return {
    endpoints,
    headroom: { limit: HEADROOM, busiest, minSeconds: MIN_HEADROOM_SECONDS, unjudged },
  };
}

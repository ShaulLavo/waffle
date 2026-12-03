// The headroom rule, apart from the processes it measures so it can be tested with synthetic
// samples. Each endpoint's CPU is counted from `go` to its own last payload byte (its `last`
// event), so its cores are that CPU divided by that same interval. Dividing by the scenario's
// whole interval would hide an endpoint that finished early at full load.
import type { processCpu } from "./stream.ts";

/** Largest share of its interval an endpoint's main thread may be busy. */
export const HEADROOM = 0.8;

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

/** Each endpoint's load over its own interval from `start`; throws when one lacks headroom. */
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
  const busiest = Math.max(...endpoints.map((entry) => entry.mainCores));
  const saturated = endpoints.filter((entry) => entry.mainCores >= HEADROOM);
  if (saturated.length)
    throw new Error(
      `no headroom: ${saturated.map((entry) => `${entry.role} main thread at ${entry.mainCores.toFixed(2)} cores over its ${entry.seconds.toFixed(3)} s`).join(", ")} (limit ${HEADROOM})`,
    );
  return { endpoints, headroom: { limit: HEADROOM, busiest } };
}

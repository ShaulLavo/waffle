// The workload a bench command line asks for, read the same way by bench/run.ts (which runs it)
// and bench/paired.ts (which requires every report to have run exactly it).
import { FRAME } from "./stream.ts";

export const DEFAULT_SCENARIOS = "up1,down1,up8,down8,latency,burst";

export interface Workload {
  readonly scenarios: readonly string[];
  /** Bytes per transfer scenario, as run: `gib` rounded to whole bytes. */
  readonly totalBytes: number;
  /** `totalBytes` in GiB, as the report states it. */
  readonly gib: number;
  readonly window: number;
}

export function workload(argv: readonly string[]): Workload {
  const option = (name: string) => {
    const index = argv.indexOf(name);
    return index < 0 ? undefined : argv[index + 1];
  };
  const totalBytes = Math.round(Number(option("--gib") ?? 1) * 2 ** 30);
  if (!(totalBytes > 0)) throw new RangeError("--gib must be positive");
  const window = Number(option("--window") ?? 262144);
  if (!Number.isInteger(window) || window < FRAME)
    throw new RangeError(`--window must be an integer of at least ${FRAME}`);
  return {
    scenarios: (option("--scenarios") ?? DEFAULT_SCENARIOS).split(","),
    totalBytes,
    gib: totalBytes / 2 ** 30,
    window,
  };
}

/** Endpoint processes a scenario runs: a target and a client per stream, or one of each for opens. */
export function endpointCount(scenario: string): number {
  const match = /^(up|down)(\d+)$/.exec(scenario);
  return match ? 2 * Number(match[2]) : 2;
}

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

const TRANSFER = /^(up|down)(\d+)$/;

/** Streams a transfer scenario runs, or undefined for an open scenario. */
export function streamsOf(scenario: string): number | undefined {
  const match = TRANSFER.exec(scenario);
  return match ? Number(match[2]) : undefined;
}

/** Bytes each stream of a transfer moves: an equal share of `totalBytes`, in whole frames. */
export function perStreamBytes(totalBytes: number, streams: number): number {
  return Math.floor(totalBytes / streams / FRAME) * FRAME;
}

/** Bytes a transfer scenario moves in all, or undefined for an open scenario. */
export function transferBytes(scenario: string, totalBytes: number): number | undefined {
  const streams = streamsOf(scenario);
  return streams === undefined ? undefined : perStreamBytes(totalBytes, streams) * streams;
}

/**
 * Endpoint processes a scenario runs, by role: `target i` and `client i` per stream of a transfer,
 * or one `target` and one `client` for opens. Sorted, so a report's sorted roles compare directly.
 */
export function endpointRoles(scenario: string): string[] {
  const streams = streamsOf(scenario);
  if (streams === undefined) return ["client", "target"];
  const indices = Array.from({ length: streams }, (_, i) => i);
  return indices
    .map((i) => `client ${i}`)
    .concat(indices.map((i) => `target ${i}`))
    .sort();
}

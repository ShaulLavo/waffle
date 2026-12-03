import type { Backend, Workload, WorkloadSample } from "./page.ts";

/** Which arm a record came from: `base` is the `--base` checkout, `head` this one. */
export type ArmName = "base" | "head";

/**
 * `isolated` cells each ran in a fresh profile and gate comparisons. `mixed` cells come from one
 * profile running every workload back to back, the way a user session does; they are reported but
 * not gated, because storage-engine state left by earlier workloads moves them.
 */
export type Sequence = "isolated" | "mixed";

export interface RunRecord extends WorkloadSample {
  readonly sequence: Sequence;
  readonly arm: ArmName;
  readonly browser: string;
  readonly backend: Backend;
  readonly run: number;
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function geomean(values: readonly number[]): number {
  return Math.exp(values.reduce((sum, value) => sum + Math.log(value), 0) / values.length);
}

export interface Cell {
  readonly sequence: Sequence;
  readonly browser: string;
  readonly backend: Backend;
  readonly workload: Workload;
  readonly medians: Partial<Record<ArmName, number>>;
  readonly settle: Partial<Record<ArmName, number>>;
  /** Median of each run's workload time plus the sync that made it durable. */
  readonly durable: Partial<Record<ArmName, number>>;
  /** Median total per phase, for workloads that record phases. */
  readonly phases: Partial<Record<ArmName, Record<string, number>>>;
  /** Median of per-run head/base ratios, when both arms ran. */
  readonly ratio?: number;
  /** Smallest and largest per-run head/base ratio. */
  readonly spread?: readonly [number, number];
}

function cellKey(record: RunRecord): string {
  return `${record.sequence}/${record.browser}/${record.backend}/${record.workload}`;
}

function phaseMedians(records: readonly RunRecord[]): Record<string, number> | undefined {
  const names = Object.keys(records[0]?.phases ?? {});
  if (names.length === 0) return undefined;
  return Object.fromEntries(
    names.map((name) => [name, median(records.map((record) => record.phases?.[name] ?? 0))]),
  );
}

export function summarize(records: readonly RunRecord[]): Cell[] {
  const keys = new Map<string, RunRecord[]>();
  for (const record of records) {
    const key = cellKey(record);
    keys.set(key, (keys.get(key) ?? []).concat(record));
  }
  return Array.from(keys.values(), (group) => {
    const first = group[0]!;
    const of = (arm: ArmName) => group.filter((record) => record.arm === arm);
    const medians: Partial<Record<ArmName, number>> = {};
    const settle: Partial<Record<ArmName, number>> = {};
    const durable: Partial<Record<ArmName, number>> = {};
    const phases: Partial<Record<ArmName, Record<string, number>>> = {};
    for (const arm of ["base", "head"] as const) {
      const armRecords = of(arm);
      if (armRecords.length === 0) continue;
      medians[arm] = median(armRecords.map((record) => record.ms));
      settle[arm] = median(armRecords.map((record) => record.settleMs));
      durable[arm] = median(armRecords.map((record) => record.ms + record.settleMs));
      const armPhases = phaseMedians(armRecords);
      if (armPhases) phases[arm] = armPhases;
    }
    const base = of("base");
    const ratios = of("head").flatMap((head) => {
      const paired = base.find((record) => record.run === head.run);
      return paired ? [head.ms / paired.ms] : [];
    });
    return {
      sequence: first.sequence,
      browser: first.browser,
      backend: first.backend,
      workload: first.workload,
      medians,
      settle,
      durable,
      phases,
      ...(ratios.length > 0
        ? { ratio: median(ratios), spread: [Math.min(...ratios), Math.max(...ratios)] as const }
        : {}),
    };
  });
}

/**
 * Both arms must do identical work. Every run of a workload must make the same preview1 calls and
 * move the same bytes; any difference voids the comparison.
 */
export function assertSameWork(records: readonly RunRecord[]): void {
  const seen = new Map<string, RunRecord>();
  for (const record of records) {
    const key = cellKey(record);
    const first = seen.get(key);
    if (!first) {
      seen.set(key, record);
      continue;
    }
    if (first.calls === record.calls && first.bytes === record.bytes) continue;
    throw new Error(
      `${key}: ${record.arm} run ${record.run} made ${record.calls} calls and moved ` +
        `${record.bytes} B; ${first.arm} run ${first.run} made ${first.calls} calls and moved ` +
        `${first.bytes} B`,
    );
  }
}

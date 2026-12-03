import { storageInventory } from "./page-runner/storage-host.js";
import { storageWorkerTimeoutMs } from "./page-runner/storage-worker.js";

export function storageRepeat(value: string | undefined): number {
  const repeat = Number(value ?? 1);
  if (!Number.isSafeInteger(repeat) || repeat < 1) throw new Error("Invalid STORAGE_TEST_REPEAT");
  return repeat;
}

export function storageRunBudget(
  engineCount: number,
  filter: string | undefined,
  repeat: number,
): number {
  const selected = storageInventory().filter(
    (item) => !filter || item.label.includes(filter),
  ).length;
  const caseAllowance = storageWorkerTimeoutMs + 30_000;
  return engineCount * ((selected * repeat + 1) * caseAllowance + 120_000);
}

export function storageSupervisorBudget(
  engineCount: number,
  filter: string | undefined,
  repeat: number,
): number {
  return storageRunBudget(engineCount, filter, repeat) + 60_000;
}

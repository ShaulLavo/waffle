import { storageInventory } from "./page-runner/storage-host.js";
import { storageWorkerTimeoutMs } from "./page-runner/storage-worker.js";
import { browserLaunchTimeoutMs, browserNavigationTimeoutMs } from "./browser-timeouts.js";

const maxTimerMs = 2 ** 31 - 1;
const supervisorCleanupMs = 60_000;
export const storageCaseMarginMs = 30_000;
export const storageCaseDeadlineMs =
  browserLaunchTimeoutMs + browserNavigationTimeoutMs + storageWorkerTimeoutMs;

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
  const caseAllowance = storageCaseDeadlineMs + storageCaseMarginMs;
  const budget =
    engineCount * ((selected * repeat + 1) * caseAllowance + browserLaunchTimeoutMs + 120_000);
  if (!Number.isSafeInteger(budget) || budget + supervisorCleanupMs > maxTimerMs)
    throw new Error(
      "Storage selection exceeds the maximum supported timer; reduce STORAGE_TEST_REPEAT",
    );
  return budget;
}

export function storageSupervisorBudget(
  engineCount: number,
  filter: string | undefined,
  repeat: number,
): number {
  return storageRunBudget(engineCount, filter, repeat) + supervisorCleanupMs;
}

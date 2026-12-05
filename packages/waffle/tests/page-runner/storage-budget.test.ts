import { expect, test, setDefaultTimeout } from "bun:test";
import { storageInventory } from "../../testing/page-runner/storage-host.js";
import { storageWorkerTimeoutMs } from "../../testing/page-runner/storage-worker.js";
import {
  browserLaunchTimeoutMs,
  browserNavigationTimeoutMs,
} from "../../testing/browser-timeouts.js";
import {
  storageRepeat,
  storageCaseDeadlineMs,
  storageCaseMarginMs,
  storageRunBudget,
  storageSupervisorBudget,
} from "../../testing/storage-run-budget.js";
import { SUBPROCESS_TEST_MS } from "../subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

test("storage deadlines cover every selected case and repeat plus setup and cleanup", () => {
  expect(storageCaseDeadlineMs).toBe(
    browserLaunchTimeoutMs + browserNavigationTimeoutMs + storageWorkerTimeoutMs,
  );
  for (const filter of [undefined, "IndexedDB diskfs physical size stays bounded"]) {
    const selected = storageInventory().filter(
      (item) => !filter || item.label.includes(filter),
    ).length;
    for (const repeat of [1, 4]) {
      const run = storageRunBudget(2, filter, repeat);
      const stages = browserLaunchTimeoutMs + browserNavigationTimeoutMs + storageWorkerTimeoutMs;
      expect(run).toBeGreaterThan(2 * selected * repeat * stages);
      expect(storageRunBudget(2, filter, repeat + 1) - run).toBe(
        2 * selected * (stages + storageCaseMarginMs),
      );
      expect(storageSupervisorBudget(2, filter, repeat)).toBeGreaterThan(run);
    }
  }
  expect(storageRepeat(undefined)).toBe(1);
  expect(storageRepeat("4")).toBe(4);
  expect(() => storageRepeat("NaN")).toThrow();
  expect(() => storageRunBudget(2, undefined, 1000)).toThrow("maximum supported timer");
  expect(() => storageSupervisorBudget(2, undefined, 1000)).toThrow("maximum supported timer");
  const first = storageSupervisorBudget(2, undefined, 1);
  const increment = storageSupervisorBudget(2, undefined, 2) - first;
  const maxRepeat = 1 + Math.floor((2 ** 31 - 1 - first) / increment);
  expect(storageSupervisorBudget(2, undefined, maxRepeat)).toBeLessThanOrEqual(2 ** 31 - 1);
  expect(() => storageSupervisorBudget(2, undefined, maxRepeat + 1)).toThrow(
    "maximum supported timer",
  );
});

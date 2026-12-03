import { expect, test } from "bun:test";
import { storageInventory } from "../../testing/page-runner/storage-host.js";
import { storageWorkerTimeoutMs } from "../../testing/page-runner/storage-worker.js";
import {
  storageRepeat,
  storageRunBudget,
  storageSupervisorBudget,
} from "../../testing/storage-run-budget.js";

test("storage deadlines cover every selected case and repeat plus setup and cleanup", () => {
  for (const filter of [undefined, "IndexedDB diskfs physical size stays bounded"]) {
    const selected = storageInventory().filter(
      (item) => !filter || item.label.includes(filter),
    ).length;
    for (const repeat of [1, 4]) {
      const run = storageRunBudget(2, filter, repeat);
      expect(run).toBeGreaterThan(2 * selected * repeat * storageWorkerTimeoutMs);
      expect(storageSupervisorBudget(2, filter, repeat)).toBeGreaterThan(run);
    }
  }
  expect(storageRepeat(undefined)).toBe(1);
  expect(storageRepeat("4")).toBe(4);
  expect(() => storageRepeat("NaN")).toThrow();
});

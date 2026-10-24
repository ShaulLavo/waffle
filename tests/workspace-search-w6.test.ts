import { expect, test } from "bun:test";
import { runSearchW6 } from "../tooling/workspace-search-w6";

test("W6 preparation tiny combined assertion sensitivity uses real factory and exact edit accounting", async () => {
  const events: string[] = [];
  const result = await runSearchW6("tiny", (record) => events.push(String(record.event)));
  expect(result.edits).toBe(6);
  expect(result.nodes).toBe(25);
  expect(result.counts.snapshots).toBe(8);
  expect(result.counts.snapshotCloses).toBe(8);
  expect(result.counts.snapshotEntries).toBe(176);
  expect(result.counts.pins).toBe(5);
  expect(result.counts.leaseCloses).toBe(5);
  expect(result.counts.batches).toBe(3);
  expect(events).toEqual([
    "seeded",
    "full",
    "narrow",
    "missing",
    "text-initial",
    "edit",
    "edit",
    "burst-edit",
    "burst-edit",
    "burst-edit",
    "gap",
    "resync",
    "edit",
    "complete",
    "closed",
  ]);
});

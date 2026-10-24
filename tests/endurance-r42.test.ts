import { runEnduranceBrowser } from "./endurance-r42-browser-runner";
import { RangeFixture } from "./fixtures/opfs-range-storage";
import { HeldNativeStorage, MixedCell } from "./endurance-r42-browser";
import { PersistentBackend } from "../fs/persistent";
import { expect, test } from "bun:test";
import {
  checkEnduranceSample,
  counter,
  enduranceR42,
  runEnduranceWindow,
  type EnduranceEvent,
  type EnduranceSample,
} from "./endurance-r42-contract";

function idleSample(): EnduranceSample {
  return {
    checkpoint: {
      limits: enduranceR42.checkpointLimits,
      pendingBytes: 0,
      pendingMetadataBytes: 0,
      pendingOperations: 0,
      queuedOperations: 0,
      inFlightOperations: 0,
      oldestAgeMs: 0,
      lastLatencyMs: 0,
      maxLatencyMs: 0,
      rejected: 0,
    },
    dirty: {
      enabled: true,
      residentBytes: 65536,
      dirtyCaptureBytes: 0,
      dirtyMetadataUnits: 0,
      namespaceUnits: 0,
      pinUnits: 0,
      immutableCopyBytes: 0,
      immutableMetadataUnits: 0,
      pendingOperations: 0,
      waiters: 0,
      rejected: 0,
      accountedBytes: 65536,
      accountedMetadataUnits: 0,
      limits: enduranceR42.dirtyLimits,
    },
    service: {
      responses: 0,
      transient: 0,
      readerOperations: 0,
      readerTickets: 0,
      readerLeases: 0,
      readerPinBytes: 0,
      readerResultBytes: 0,
    },
    storage: { opfsHandles: 0, opfsHandleLimit: 4, readerStorageBytes: 0, opfsReaderWork: 0 },
  };
}

test("r42 runner self-check rejects missing counters and retained reservations", () => {
  expect(() => checkEnduranceSample(idleSample(), true)).not.toThrow();
  expect(() => counter({}, "readerOperations")).toThrow("Missing");
  const leaked = idleSample();
  leaked.checkpoint.pendingMetadataBytes = 1;
  expect(() => checkEnduranceSample(leaked, true)).toThrow("reservation leak");
  const missing = idleSample();
  delete missing.service.readerTickets;
  expect(() => checkEnduranceSample(missing, true)).toThrow("Missing");
  const overflow = idleSample();
  overflow.dirty.accountedBytes = enduranceR42.dirtyLimits.maxBytes + 1;
  expect(() => checkEnduranceSample(overflow)).toThrow("dirty byte bound");
});

test("r42 window retains the first loss and never retries it", async () => {
  const events: EnduranceEvent[] = [];
  const attempts: number[] = [];
  const failure = new Error("controlled runner loss");
  let now = 0;
  const clock = {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
  const run = runEnduranceWindow(
    async (index) => {
      attempts.push(index);
      if (index === 1) throw failure;
    },
    (event) => events.push(event),
    clock,
  );
  await expect(run).rejects.toBe(failure);
  expect(attempts).toEqual([0, 1]);
  expect(events.map((event) => event.kind)).toEqual(["completed", "failed"]);
  expect(events[1]).toMatchObject({
    cycle: 1,
    error: expect.stringContaining("controlled runner loss"),
  });
});

test("r42 window schedules the fixed 60 seconds without a native campaign", async () => {
  let now = 0;
  const events: EnduranceEvent[] = [];
  await runEnduranceWindow(
    async () => {},
    (event) => events.push(event),
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  );
  expect(now).toBe(60000);
  expect(events).toHaveLength(24);
  expect(events.every((event) => event.kind === "completed")).toBe(true);
});

test("r42 mixed-cell mechanical smoke joins held work against controlled native handles", async () => {
  const physical = new RangeFixture();
  let cell: MixedCell | undefined;
  try {
    await physical.seed([4096]);
    const storage = new HeldNativeStorage(await physical.open());
    const backend = await PersistentBackend.open(storage, {
      intervalMs: 0,
      checkpointLimits: enduranceR42.checkpointLimits,
      dirtyLimits: enduranceR42.dirtyLimits,
    });
    const events: EnduranceEvent[] = [];
    cell = new MixedCell(backend, storage, (event) => events.push(event));
    await cell.initialize();
    await cell.cycle(0);
    await cell.cycle(1);
    expect(events.filter((event) => event.kind === "sample").map((event) => event.phase)).toEqual([
      "baseline",
      "waiting",
      "held",
      "idle",
      "waiting",
      "held",
      "idle",
    ]);
  } finally {
    await cell?.close();
    await physical.cleanup();
  }
});

test("r42 browser runner requires an explicit evidence file before setup", async () => {
  await expect(runEnduranceBrowser(undefined)).rejects.toThrow("ENDURANCE_R42_REPORT");
});

import { expect, test } from "bun:test";
import { compileProcessGroupGuests } from "./fixtures/process-groups-guests.js";
import { processGroupFailures, runProcessGroupScenarios } from "./fixtures/process-groups-e2e.js";

// The process-group imports through the real runtime, broker and Workers: host launch, spawn
// attributes, signals before and after reservation with launch held, exec racing setpgid, a
// parent changing groups while spawning, and a thread member.
// tests/process-groups-browser-runner.ts runs the same scenarios in browsers.
test("process groups and sessions through real Workers", async () => {
  const reports = await runProcessGroupScenarios({
    guests: await compileProcessGroupGuests(),
    fsWorker: new URL("../browser/fs-worker.ts", import.meta.url),
    processOwnerWorker: new URL("../browser/process-owner-worker.ts", import.meta.url),
    preview1Worker: new URL("../browser/preview1-worker.ts", import.meta.url).href,
  });
  expect(processGroupFailures(reports)).toEqual([]);
}, 30_000);

import { expect, test } from "bun:test";
import { compileTtyGuests } from "./fixtures/tty-guests.js";
import { runTtyScenarios, ttyFailures } from "./fixtures/tty-e2e.js";

test("TTY owner scenarios through real process-owner and preview1 Workers", async () => {
  const reports = await runTtyScenarios({
    guests: await compileTtyGuests(),
    fsWorker: new URL("../browser/fs-worker.ts", import.meta.url),
    processOwnerWorker: new URL("../browser/process-owner-worker.ts", import.meta.url),
    preview1Worker: new URL("../browser/preview1-worker.ts", import.meta.url).href,
  });
  expect(ttyFailures(reports)).toEqual([]);
}, 30_000);

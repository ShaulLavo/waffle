import { fileURLToPath } from "node:url";
import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

for (const mode of ["consumer", "display"])
  test(`Runtime publishes process signals before ${mode} revocation`, () => {
    const script = new URL("./fixtures/gpu/runtime-disposal-signal-order.ts", import.meta.url);
    const output = execFileSync(process.execPath, [fileURLToPath(script), mode], {
      encoding: "utf8",
      timeout: CHILD_LIMIT_MS,
    });
    const result: unknown = JSON.parse(output);
    expect(result).toEqual({
      consumerSignal: 9,
      displaySignal: 9,
      controllerSignal: 9,
      physicalStopsBeforeFence: 0,
      physicalStopsAfterFence: 1,
      serviceStops: 1,
      workerJoined: true,
      returns: 0,
      nextImport: 0,
      authenticatedSignal: 9,
      closedBytes: 0,
    });
  });

import { expect, test, setDefaultTimeout } from "bun:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const fixture = fileURLToPath(
  new URL("./fixtures/workspace-open-held-session.ts", import.meta.url),
);

test("a cold open aborted while its session chunk loads rejects at once and takes no lease", () => {
  const output = execFileSync(process.execPath, [fixture], { encoding: "utf8", timeout: 20_000 });
  expect(JSON.parse(output.trim().split("\n").at(-1)!)).toEqual({
    whileHeld: "EINTR",
    settled: "EINTR",
    disksOpenedAfterAbort: 0,
    leaseRequestsAfterAbort: 0,
    sessionsOpened: 0,
  });
}, 30_000);

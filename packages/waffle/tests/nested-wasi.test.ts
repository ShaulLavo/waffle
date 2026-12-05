import { test, setDefaultTimeout } from "bun:test";
import { nestedWasi } from "./fixtures/nested-wasi.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

for (const shared of [false, true])
  test(`nested native WASI I/O survives memory growth and context exit (shared=${shared})`, () => {
    nestedWasi(shared);
  });

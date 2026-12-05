import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRelayBrowserFixture } from "./network-relay-fixture.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

const stand = fileURLToPath(new URL("./fixtures/relay-late-close-server.ts", import.meta.url));

for (const delayed of ["close", "both"] as const)
  test(`idle waits for the log lines of every exchange the targets saw (${delayed} line delayed)`, async () => {
    const fixture = createRelayBrowserFixture({
      launcher: () => ({
        kind: "native",
        plan(config, scratch) {
          const file = join(scratch, "relay.json");
          writeFileSync(file, JSON.stringify(config));
          return { command: process.execPath, args: [stand, file, delayed] };
        },
      }),
    });
    try {
      await fixture.start("http://127.0.0.1:43912", false);
      const response = await fixture.idle();
      expect(response.ok).toBe(true);
      expect(fixture.logs()).toEqual([
        expect.objectContaining({ event: "open", id: 1 }),
        expect.objectContaining({ event: "close", id: 1, sentBytes: 6, receivedBytes: 6 }),
      ]);
    } finally {
      await fixture.close();
    }
  });

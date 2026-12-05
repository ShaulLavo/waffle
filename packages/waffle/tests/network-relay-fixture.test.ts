import { expect, setDefaultTimeout, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { createRelayBrowserFixture } from "./network-relay-fixture.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

const lateClose = fileURLToPath(new URL("./fixtures/relay-late-close-server.ts", import.meta.url));

test("idle waits for the close line of every opened stream, not only idle diagnostics", async () => {
  const fixture = createRelayBrowserFixture({
    launcher: () => ({
      kind: "native",
      plan: () => ({ command: process.execPath, args: [lateClose] }),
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

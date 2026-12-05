// A relay stand-in for network-relay-fixture.test.ts. Its diagnostics report no active stream from
// the start, while the `close` line for the stream it logs as opened reaches stdout only after a
// delay, as a busy relay's output can.
const CLOSE_DELAY_MS = 500;
const diagnostics = () => Response.json({ activeStreams: 0 });
const listen = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response("", { status: 404 }),
});
const diagnosticsServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: diagnostics });
const line = (value: object) => process.stdout.write(JSON.stringify(value) + "\n");
line({
  event: "ready",
  listen: { host: "127.0.0.1", port: listen.port },
  diagnostics: { host: "127.0.0.1", port: diagnosticsServer.port },
});
line({
  event: "open",
  id: 1,
  carrier: "websocket",
  destination: { host: "echo.waffle.test", port: 9000 },
});
setTimeout(
  () =>
    line({
      event: "close",
      id: 1,
      carrier: "websocket",
      reason: "fin",
      sentBytes: 6,
      receivedBytes: 6,
    }),
  CLOSE_DELAY_MS,
);
process.once("SIGTERM", () => {
  void Promise.all([listen.stop(true), diagnosticsServer.stop(true)]).then(() => process.exit(0));
});

// A relay stand-in for network-relay-fixture.test.ts. It relays one stream to the echo target named
// in its config, then reports ready with diagnostics that show no active stream. Its log lines
// for that stream reach stdout only later, as a busy relay's output can: with `close`, only the
// close line is held back; with `both`, the open and close lines are.
import { readFileSync } from "node:fs";
import { connect } from "node:net";

const LINE_DELAY_MS = 500;
const [configFile, delayed = "close"] = process.argv.slice(2);
const config = JSON.parse(readFileSync(configFile!, "utf8")) as {
  tcp: {
    destinations: {
      host: string;
      port: number;
      connect: { host: string; port: number };
    }[];
  };
};
const echo = config.tcp.destinations.find((entry) => entry.host === "echo.waffle.test")!;
const destination = { host: echo.host, port: echo.port };

// One complete exchange with the target, closed before the relay reports ready.
await new Promise<void>((resolve, reject) => {
  const socket = connect(echo.connect.port, echo.connect.host, () => socket.end("hello\n"));
  socket.on("data", () => {});
  socket.once("error", reject);
  socket.once("close", () => resolve());
});

const notFound = () => new Response("", { status: 404 });
const listen = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: notFound });
const diagnostics = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => Response.json({ activeStreams: 0 }),
});
const line = (value: object) => process.stdout.write(JSON.stringify(value) + "\n");
line({
  event: "ready",
  listen: { host: "127.0.0.1", port: listen.port },
  diagnostics: { host: "127.0.0.1", port: diagnostics.port },
});
const open = { event: "open", id: 1, carrier: "websocket", destination };
const close = {
  event: "close",
  id: 1,
  carrier: "websocket",
  destination,
  reason: "fin",
  sentBytes: 6,
  receivedBytes: 6,
};
if (delayed === "close") line(open);
setTimeout(() => {
  if (delayed === "both") line(open);
  line(close);
}, LINE_DELAY_MS);
process.once("SIGTERM", () => {
  void Promise.all([listen.stop(true), diagnostics.stop(true)]).then(() => process.exit(0));
});

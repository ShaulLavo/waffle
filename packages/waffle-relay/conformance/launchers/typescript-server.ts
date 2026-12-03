// Runs the current TypeScript relay the way `waffle-relay serve --config` does, from the built
// package, and adds the two things the conformance contract needs and the CLI lacks: one ready line
// with the bound ports, and a loopback diagnostics listener. Deleted with the TypeScript server.
//
//   node typescript-server.ts <dist dir> <config.json> <diagnostics host>
//
// Runs under Node (the deployed runtime) with native type stripping, so it uses erasable syntax only.
import { createServer, type Server } from "node:http";
import { EventEmitter, once } from "node:events";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { advertisedEndpoint } from "./advertised.ts";

const [dist, configPath, diagnosticsHost] = process.argv.slice(2);
if (!dist || !configPath || !diagnosticsHost)
  throw new TypeError("usage: typescript-server.ts <dist> <config> <diagnostics host>");
const load = (name: string) => import(pathToFileURL(join(dist, name)).href);
const { serveConfig, tcpStartup } = await load("cli-config.js");
const config = await serveConfig(["serve", "--config", configPath]);
const webtransport = config.options.tcp && "webtransport" in config.options.tcp;
// Within the harness's 20 s ready deadline, so a missing endpoint is reported as such.
const ADVERTISE_MS = 10_000;
// The relay's only rotation event is the line it writes when an endpoint starts serving.
const endpoints = new EventEmitter();
const write = process.stdout.write;
process.stdout.write = ((...args: unknown[]) => {
  const sent = Reflect.apply(write, process.stdout, args) as boolean;
  if (String(args[0]).includes('"result":"serving"')) endpoints.emit("serving");
  return sent;
}) as typeof process.stdout.write;
const relay = webtransport
  ? (await load("node-webtransport.js")).createNodeWebTransportRelayServer(config.options)
  : (await load("node.js")).createNodeRelayServer(config.options);

let diagnostics: Server | undefined;
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  diagnostics?.close();
  // The CLI's own shutdown: revoke every stream (4004 / code 4), join cleanup, exit 0.
  void relay.close().catch(() => {
    process.exitCode = 1;
  });
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
// The harness holds stdin open. If it dies without stopping this server, exit instead of lingering.
// Unref'd, so the watch never keeps a stopped server alive.
process.stdin.once("end", () => process.exit(1));
process.stdin.resume();
(process.stdin as unknown as { unref?: () => void }).unref?.();
void relay.tcp?.failure?.then((failure: { manualActionRequired: boolean }) => {
  if (failure.manualActionRequired) return;
  void relay.close().finally(() => process.exit(1));
});

interface Counters {
  readonly toTargetBytes: number;
  readonly toClientBytes: number;
  readonly readAheadBytes: number;
  readonly payloadHandedToCarrier?: number;
  readonly creditHandedToCarrier?: number;
  readonly creditApplied?: number;
}
function snapshot() {
  const counters: readonly Counters[] = relay.tcp?.counters ?? [];
  return {
    ready: !stopping,
    // The TypeScript server reserves one admission per upgraded WebSocket and per accepted
    // WebTransport stream, from upgrade to cleanup. That is its stream count.
    activeStreams: relay.tcp?.active ?? 0,
    activeSessions: null,
    activeLeases: null,
    flows: counters.map((value) => ({
      toTargetBytes: value.toTargetBytes,
      toClientBytes: value.toClientBytes,
      serverBufferedBytes: value.readAheadBytes,
      targetReadBytes: null,
      payloadHandedToCarrier: value.payloadHandedToCarrier ?? 0,
      creditHandedToCarrier: value.creditHandedToCarrier ?? 0,
      creditApplied: value.creditApplied ?? 0,
    })),
  };
}

// The config binds WebTransport to port 0, and only discovery names the port the endpoint got.
async function discover(port: number, signal: AbortSignal): Promise<string | undefined> {
  const { mintRelayToken } = await load("token.js");
  const { TCP_PATH } = await load("tcp-protocol.js");
  const exp = Math.floor(Date.now() / 1000) + 60;
  const token = await mintRelayToken(config.options.tcp.tokenSecret, { exp });
  const response = await fetch(`http://${config.listen.host}:${port}${TCP_PATH}/session`, {
    method: "POST",
    headers: { origin: config.options.allowedOrigins[0], authorization: `Bearer ${token}` },
    signal,
  });
  if (!response.ok) throw new Error(`WebTransport discovery ${response.status}`);
  const body = (await response.json()) as { webtransport: { url: string } | null };
  return body.webtransport?.url;
}

try {
  await tcpStartup(relay.tcp);
  await new Promise<void>((resolve, reject) => {
    relay.server.once("error", reject);
    relay.server.listen(config.listen.port, config.listen.host, () => {
      relay.server.removeListener("error", reject);
      resolve();
    });
  });
  diagnostics = createServer((request, response) => {
    if (request.url !== "/diagnostics") {
      response.writeHead(404).end();
      return;
    }
    response.setHeader("content-type", "application/json");
    response.setHeader("cache-control", "no-store");
    response.end(JSON.stringify(snapshot()));
  });
  await new Promise<void>((resolve, reject) => {
    diagnostics!.once("error", reject);
    diagnostics!.listen(0, diagnosticsHost, () => resolve());
  });
  const bound = relay.server.address();
  const diagnosticsBound = diagnostics.address();
  if (
    !bound ||
    typeof bound === "string" ||
    !diagnosticsBound ||
    typeof diagnosticsBound === "string"
  )
    throw new Error("listener address missing");
  const advertised = webtransport
    ? new URL(
        await advertisedEndpoint(
          (signal) => discover(bound.port, signal),
          (signal) => once(endpoints, "serving", { signal }),
          ADVERTISE_MS,
        ),
      )
    : undefined;
  process.stdout.write(
    JSON.stringify({
      event: "ready",
      listen: { host: bound.address, port: bound.port },
      diagnostics: { host: diagnosticsBound.address, port: diagnosticsBound.port },
      ...(advertised
        ? { webtransport: { host: advertised.hostname, port: Number(advertised.port) } }
        : {}),
    }) + "\n",
  );
} catch (error) {
  process.stderr.write(`relay startup failed: ${error instanceof Error ? error.message : error}\n`);
  diagnostics?.close();
  await relay.close().catch(() => {});
  process.exitCode = 1;
}

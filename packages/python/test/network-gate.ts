// Everything the Bun network gate acquires: lab DNS servers and a UDP echo peer as real sockets on
// this host's loopback, the HTTP server for the staged assets, and the runtime. Each resource is
// registered for teardown as soon as it exists, so a failed step during startup or shutdown never
// leaves a listener behind to keep Bun alive.
import { fileURLToPath } from "node:url";
import { createRuntime, type Runtime } from "@waffle-os/runtime";
import { DnsWorld } from "../../waffle/tests/dns-world.ts";
import { hostDnsTransport, hostUdpTransport } from "../../waffle/tests/host-udp.ts";
import { UdpEgressWorld } from "../../waffle/tests/udp-egress-world.ts";
import { serveTestFiles, type TestServer } from "./assets-server.ts";

const runtimeRoot = new URL(".", import.meta.resolve("@waffle-os/runtime"));
const packageRoot = fileURLToPath(new URL("..", import.meta.url));

export interface NetworkGate extends AsyncDisposable {
  readonly runtime: Runtime;
  readonly server: TestServer;
  readonly dns: DnsWorld;
  readonly udp: UdpEgressWorld;
}

export interface NetworkGateOptions {
  /** How teardown disposes the runtime. Tests inject a failing disposal. */
  readonly disposeRuntime?: (runtime: Runtime) => Promise<void>;
}

/**
 * Open the gate's resources. Disposing the result runs every teardown step in reverse order of
 * acquisition, even after one fails, and then rethrows what failed.
 */
export async function openNetworkGate(options: NetworkGateOptions = {}): Promise<NetworkGate> {
  const disposeRuntime = options.disposeRuntime ?? ((runtime: Runtime) => runtime.dispose());
  await using stack = new AsyncDisposableStack();
  const dns = stack.adopt(new DnsWorld(hostDnsTransport()), (world) => world.dispose());
  const udp = stack.adopt(new UdpEgressWorld(hostUdpTransport()), (world) => world.dispose());
  const server = stack.adopt(await serveTestFiles(packageRoot), (served) => served.close());
  const runtime = stack.adopt(
    createRuntime({
      workers: {
        fs: new URL("browser/fs-worker.ts", runtimeRoot),
        notification: new URL("browser/notification-worker.ts", runtimeRoot),
        processOwner: new URL("browser/process-owner-worker.ts", runtimeRoot),
      },
      filesystem: { storage: "memory" },
    }),
    disposeRuntime,
  );
  await udp.start();
  const owned = stack.move();
  return { runtime, server, dns, udp, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}

/** The Preview 1 worker the gate's Python launches run in. */
export const preview1WorkerUrl = new URL("browser/preview1-worker.ts", runtimeRoot);

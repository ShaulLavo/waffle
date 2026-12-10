// CPython's socket rows under Bun: lab DNS servers and a UDP echo peer are real sockets on this
// host's loopback, reached through the `resolve` and `datagram` egress of the record each Python
// launch carries. Needs staged assets (scripts/stage-assets.ts) and `bun run prepare:package`.
import { fileURLToPath } from "node:url";
import { createRuntime } from "@waffle-os/runtime";
import { DnsWorld } from "../../waffle/tests/dns-world.ts";
import { hostDnsTransport, hostUdpTransport } from "../../waffle/tests/host-udp.ts";
import { UdpEgressWorld } from "../../waffle/tests/udp-egress-world.ts";
import { serveTestFiles } from "./assets-server.ts";
import { runNetworkCases } from "./network-cases.ts";

const runtimeRoot = new URL(".", import.meta.resolve("@waffle-os/runtime"));
const dns = new DnsWorld(hostDnsTransport());
const udp = new UdpEgressWorld(hostUdpTransport());
const server = await serveTestFiles(fileURLToPath(new URL("..", import.meta.url)));
const runtime = createRuntime({
  workers: {
    fs: new URL("browser/fs-worker.ts", runtimeRoot),
    notification: new URL("browser/notification-worker.ts", runtimeRoot),
    processOwner: new URL("browser/process-owner-worker.ts", runtimeRoot),
  },
  filesystem: { storage: "memory" },
});
try {
  await udp.start();
  const outcome = await runNetworkCases(
    runtime,
    {
      workerUrl: new URL("browser/preview1-worker.ts", runtimeRoot),
      wasmUrl: new URL("/assets/python.wasm", server.origin),
      payloadUrl: new URL("/assets/python-stdlib.json", server.origin),
    },
    dns,
    udp,
  );
  console.log(JSON.stringify({ engine: "Bun", bun: Bun.version, ...outcome }));
} finally {
  await runtime.dispose();
  await server.close();
  udp.dispose();
  dns.dispose();
}

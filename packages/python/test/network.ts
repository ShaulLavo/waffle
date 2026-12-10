// CPython's socket rows under Bun: lab DNS servers and a UDP echo peer are real sockets on this
// host's loopback, reached through the `resolve` and `datagram` egress of the record each Python
// launch carries. Needs assets in assets/: a qualified artifact staged by scripts/stage-assets.ts,
// or a local build from scripts/build-test-assets.ts. Then `bun run prepare:package`.
import { openNetworkGate, preview1WorkerUrl } from "./network-gate.ts";
import { runNetworkCases } from "./network-cases.ts";

await using gate = await openNetworkGate();
const outcome = await runNetworkCases(
  gate.runtime,
  {
    workerUrl: preview1WorkerUrl,
    wasmUrl: new URL("/assets/python.wasm", gate.server.origin),
    payloadUrl: new URL("/assets/python-stdlib.json", gate.server.origin),
  },
  gate.dns,
  gate.udp,
);
console.log(JSON.stringify({ engine: "Bun", bun: Bun.version, ...outcome }));

import { createRuntime } from "@waffle-os/runtime";
import { DnsWorld, pageDnsTransport } from "../../waffle/tests/dns-world.ts";
import { pageTransport, UdpEgressWorld } from "../../waffle/tests/udp-egress-world.ts";
import { runNetworkCases } from "./network-cases.ts";

Reflect.set(
  globalThis,
  "pythonNetworkResult",
  (async () => {
    const dns = new DnsWorld(pageDnsTransport());
    const udp = new UdpEgressWorld(pageTransport());
    const runtime = createRuntime({
      workers: {
        fs: "/waffle-dist/browser/fs-worker.js",
        notification: "/waffle-dist/browser/notification-worker.js",
        processOwner: "/waffle-dist/browser/process-owner-worker.js",
      },
      filesystem: { storage: "memory" },
    });
    try {
      await udp.start();
      return await runNetworkCases(
        runtime,
        {
          workerUrl: new URL("/waffle-dist/browser/preview1-worker.js", location.href),
          wasmUrl: new URL("/assets/python.wasm", location.href),
          payloadUrl: new URL("/assets/python-stdlib.json", location.href),
        },
        dns,
        udp,
      );
    } finally {
      await runtime.dispose();
      udp.dispose();
      dns.dispose();
      document.body.dataset.disposed = String(runtime.disposed);
    }
  })(),
);

import { createRuntime } from "../runtime.js";
import { defineProgramPackage, installPrograms } from "../programs/index.js";
import { PAGE_PIN_TABLE_BYTES } from "../browser/net/socket-router.js";
import {
  buildNetParentSpawnEchoWasm,
  buildNetTcpLoopbackWasm,
  buildWasiEchoZeroNetWasm,
} from "./fixtures/n1-wasm-programs.js";
import { buildNetUdpLoopbackWasm } from "./fixtures/udp-wasm-program.js";
import { wasiCat } from "./fixtures/wasi-cat.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

interface N1BrowserReport {
  readonly pinTableDeltaOnNetworkActivate: number;
  readonly tcpExitCode: number;
  readonly tcpStdout: string;
  readonly inheritedExitCode: number;
  readonly inheritedStdout: string;
  readonly udpExitCode: number;
  readonly udpStdout: string;
}

/**
 * @browserEntry Exercises Slice N1-2 `runtime_net` inside real browser Workers across Chromium,
 * Firefox, and WebKit: pay-for-use zero activation, IPv4 TCP loopback round-trip, parent-to-child
 * inherited kernel socket into a zero-`runtime_net` WASI child, and a UDP loopback exchange.
 */
export async function runN1RuntimeNetBrowser(): Promise<N1BrowserReport> {
  const runtime = createRuntime({
    workers: {
      fs: "/fs-worker.js",
      preview1: "/preview1-worker.js",
      notification: "/notification-worker.js",
      processOwner: "/process-owner-worker.js",
    },
    filesystem: { storage: "memory" },
  });
  try {
    const childBytes = buildWasiEchoZeroNetWasm();
    const parentBytes = buildNetParentSpawnEchoWasm("browser-inherited-ok");
    const tcpBytes = buildNetTcpLoopbackWasm("browser-tcp-ok");
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "n1-browser",
        programs: [
          { path: "/usr/bin/cat", source: async () => wasiCat() },
          { path: "/usr/bin/echo-fd", source: async () => childBytes },
          { path: "/usr/bin/net-parent", source: async () => parentBytes },
          { path: "/usr/bin/net-tcp", source: async () => tcpBytes },
          {
            path: "/usr/bin/net-udp",
            source: async () => buildNetUdpLoopbackWasm("browser-udp-ok"),
          },
        ],
      }),
    ]);

    const countLivePinSized = () =>
      runtime.sharedMemory
        .snapshot()
        .holders.filter(
          (holder) =>
            holder.label === "control" &&
            holder.state === "live" &&
            holder.declaredBytes === PAGE_PIN_TABLE_BYTES,
        ).length;

    // 1. Non-socket program and helper-only runtime.network() must not allocate pagePinWords.
    const catRes = await runtime.run("/usr/bin/cat", ["/dev/stdin"], {
      stdin: enc.encode("plain"),
    });
    if (catRes.exit?.kind !== "exited" || catRes.exit.code !== 0) {
      throw new Error(`cat failed: ${JSON.stringify(catRes.exit)}`);
    }
    await new Promise((r) => setTimeout(r, 100));
    const beforeNet = countLivePinSized();
    await runtime.network();
    const afterHelperNet = countLivePinSized();
    if (afterHelperNet !== beforeNet) {
      throw new Error(
        `helper-only runtime.network() allocated pin table: ${afterHelperNet - beforeNet}`,
      );
    }

    // 2. IPv4 TCP loopback round-trip lazily activates KernelSocketRouter + 4 KiB pagePinWords.
    const tcpRes = await runtime.run("/usr/bin/net-tcp", []);
    const tcpExitCode = tcpRes.exit?.kind === "exited" ? tcpRes.exit.code : -1;
    const tcpStdout = dec.decode(tcpRes.stdout.bytes);
    await new Promise((r) => setTimeout(r, 100));
    const pinTableDeltaOnNetworkActivate = countLivePinSized() - beforeNet;

    // 3. Parent runtime_net socketpair inherited by child with ZERO runtime_net imports.
    const inhRes = await runtime.run("/usr/bin/net-parent", []);
    const inheritedExitCode = inhRes.exit?.kind === "exited" ? inhRes.exit.code : -1;
    const inheritedStdout = dec.decode(inhRes.stdout.bytes);

    // 4. UDP loopback: sendto/recvfrom with the source address and MSG_TRUNC.
    const udpRes = await runtime.run("/usr/bin/net-udp", []);
    const udpExitCode = udpRes.exit?.kind === "exited" ? udpRes.exit.code : -1;
    const udpStdout = dec.decode(udpRes.stdout.bytes);

    return {
      pinTableDeltaOnNetworkActivate,
      tcpExitCode,
      tcpStdout,
      inheritedExitCode,
      inheritedStdout,
      udpExitCode,
      udpStdout,
    };
  } finally {
    await runtime.dispose();
  }
}

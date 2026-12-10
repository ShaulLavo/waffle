import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { engines, runIsolatedPages } from "./isolated-page-runner.js";
import type { UdpRelayCase, UdpRelayReport } from "./udp-relay-browser.js";
import { ECHO_NAME, startUdpRelayWorld, type UdpRelayWorld } from "./udp-relay-world.js";

// Runs `libc-udp-relay` on real Waffle Workers in each engine against the native relay: the page's
// own WebSocket carries the UDP association. tooling/test-wasi-libc.ts builds the fixture and runs
// this in a network namespace whose loopback carries a public address.
const directory = process.env.WAFFLE_LIBC_FIXTURES;
if (!directory) throw new Error("set WAFFLE_LIBC_FIXTURES to the built libc fixture directory");
const wasm = new Uint8Array(readFileSync(resolve(directory, "libc-udp-relay.wasm")));
const WASM_PATH = "/libc-udp-relay.wasm";
/** The largest IPv4 UDP payload, which the fixture echoes last. */
const MAX_PAYLOAD = 65507;
const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines);

function check(engine: string, report: UdpRelayReport): void {
  const exit = report.exit as { kind?: unknown; code?: unknown } | null;
  const exited = exit?.kind === "exited" && exit.code === 0;
  if (exited && report.stdout === "udp-relay: ok\n" && report.stderr === "") return;
  throw new Error(`${engine}: udp-relay failed: ${JSON.stringify(report)}`);
}

/** One relay for every engine, started for the page origin the first page reports. */
let started: Promise<UdpRelayWorld> | undefined;

await runIsolatedPages({
  label: "udp-relay-browser",
  scratchRoot: resolve(process.env.WASI_LIBC_SCRATCH_ROOT ?? "/work/tmp"),
  scratchPrefix: "wudp-relay-",
  port: 0,
  sources: {
    "/tests.js": "udp-relay-browser.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
  },
  route: (path, headers) => {
    if (path !== WASM_PATH) return undefined;
    return new Response(wasm, { headers: { ...headers, "content-type": "application/wasm" } });
  },
  names,
  parallelEngines: true,
  async dispose() {
    const world = await started?.catch(() => undefined);
    if (!world) return;
    try {
      // Each engine sent one unnamed datagram, denied, and two named ones the echo returned.
      const totals = await world.server.until((value) => value.udp.associations === 0, 10_000);
      const lengths = world.echoed.map((bytes) => bytes.byteLength).toSorted((a, b) => a - b);
      const want = names.map(() => 5).concat(names.map(() => MAX_PAYLOAD));
      const counts = { denied: totals.udp.denied, sent: totals.udp.sent };
      const expected = { denied: names.length, sent: 2 * names.length };
      if (
        JSON.stringify(lengths) !== JSON.stringify(want) ||
        JSON.stringify(counts) !== JSON.stringify(expected)
      )
        throw new Error(`relay totals ${JSON.stringify({ lengths, counts })}`);
    } finally {
      await world.stop();
    }
  },
  async evaluate(page, context) {
    started ??= startUdpRelayWorld(new URL(context.url).origin);
    const world = await started;
    const relayCase: UdpRelayCase = {
      endpoint: world.server.endpoint,
      token: world.token,
      args: [ECHO_NAME, world.echo.address, String(world.echo.port)],
    };
    const report: UdpRelayReport = await page.evaluate(
      async ([wasmPath, value]) => {
        const path = "/tests.js";
        const module: typeof import("./udp-relay-browser.js") = await import(path);
        const source = new Uint8Array(await (await fetch(wasmPath)).arrayBuffer());
        return module.runUdpRelayCase(source, value);
      },
      [WASM_PATH, relayCase] as const,
    );
    console.log(JSON.stringify({ engine: context.engine, exit: report.exit }));
    check(context.engine, report);
    return { engine: context.engine, results: ["udp-relay"] };
  },
});

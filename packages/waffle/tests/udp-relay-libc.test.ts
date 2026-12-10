import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { relayServerBinary } from "../../waffle-relay/scripts/build-server.ts";
import { createNodeFetch } from "../../waffle-relay/src/node-fetch.ts";
import { createNodeWebSocket } from "../../waffle-relay/src/node-websocket.ts";
import { createRelayConnect } from "../../waffle-relay/src/tcp-client.ts";
import { runOk, withLibcRuntime } from "./libc-egress-runtime.js";
import { RELAY_BUILD_MS } from "./subprocess-caps.ts";
import {
  ECHO_NAME,
  publicLoopback,
  startUdpRelayWorld,
  type UdpRelayWorld,
} from "./udp-relay-world.js";

// A real C program's UDP through the relay: musl resolves the echo's name through the kernel
// forwarder and the relay client's `resolve`, the kernel hands the learned name with each datagram
// to the relay client's `datagram`, and the native relay admits the echo's address by that name.
// tooling/test-wasi-libc.ts builds the fixture and runs this file in a network namespace whose
// loopback carries a public address.
const fixtures = process.env.WAFFLE_LIBC_FIXTURES;
const PROGRAM = "/bin/udp-relay";
const FIXTURE = "libc-udp-relay.wasm";
const ORIGIN = "http://127.0.0.1:43914";
/** The largest IPv4 UDP payload, which the fixture echoes last. */
const MAX_PAYLOAD = 65507;
const RUN_MS = 120_000;
const TEARDOWN_MS = 60_000;

let world: UdpRelayWorld | undefined;

afterEach(async () => {
  await world?.stop();
  world = undefined;
}, TEARDOWN_MS);

describe.skipIf(!fixtures || !publicLoopback)("UDP through the relay (bun run test:libc)", () => {
  beforeAll(() => void relayServerBinary(), RELAY_BUILD_MS);

  test(
    "a C echo client's named datagrams cross the relay both ways; its unnamed one is denied",
    async () => {
      world = await startUdpRelayWorld(ORIGIN);
      const { server, token, echo } = world;
      const relay = createRelayConnect({
        endpoint: server.endpoint,
        getToken: () => token,
        fetch: createNodeFetch(ORIGIN),
        webSocket: createNodeWebSocket(ORIGIN),
        carriers: ["websocket"],
      });
      const egress = { resolve: relay.resolve, datagram: relay.datagram };
      let out = "";
      try {
        await withLibcRuntime(
          fixtures!,
          [{ path: PROGRAM, fixture: FIXTURE, egress }],
          async (rt) => {
            out = await runOk(rt, PROGRAM, [ECHO_NAME, echo.address, String(echo.port)]);
          },
        );
      } finally {
        await relay.close();
      }
      expect(out).toBe("udp-relay: ok\n");
      // The echo heard only the named datagrams: the unnamed one never left the relay.
      expect(world.echoed.map((bytes) => bytes.byteLength)).toEqual([5, MAX_PAYLOAD]);
      const totals = await server.until((value) => value.udp.associations === 0, 10_000);
      expect(totals.udp).toMatchObject({ denied: 1, sent: 2, received: 2 });
    },
    RUN_MS,
  );
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createSocket } from "node:dgram";
import { releaseWhen, runOk, withLibcRuntime, type Launcher } from "./libc-egress-runtime.js";
import { UdpEgressWorld, type TransportSocket, type UdpTransport } from "./udp-egress-world.js";

// A real C UDP client reaches native UDP peers on this host through the datagram egress of the
// record its process holds. tooling/test-wasi-libc.ts builds the fixtures.
const fixtures = process.env.WAFFLE_LIBC_FIXTURES;
const HOST = "127.0.0.1";
const UDP = "/bin/udp";
const FIXTURE = "libc-udp-egress.wasm";
const CLOSE_WAIT_MS = 30_000;

/** Host UDP sockets on the loopback interface, one per transport endpoint. */
const hostUdp: UdpTransport = {
  open(onMessage) {
    const socket = createSocket("udp4");
    socket.on("message", (message, from) => onMessage(new Uint8Array(message), from.port));
    return new Promise<TransportSocket>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, HOST, () => {
        socket.off("error", reject);
        resolve({
          port: socket.address().port,
          send: (bytes, port) => socket.send(bytes, port, HOST),
          close: () => socket.close(),
        });
      });
    });
  },
};

let world: UdpEgressWorld;

beforeEach(async () => {
  world = new UdpEgressWorld(hostUdp);
  await world.start();
});

afterEach(() => world.dispose());

function run(
  launchers: readonly Launcher[],
  path: string,
  args: readonly string[],
  onStdout?: (seen: string) => void,
): Promise<string> {
  let out = "";
  return withLibcRuntime(fixtures!, launchers, async (runtime) => {
    out = await runOk(runtime, path, args, onStdout);
  }).then(() => out);
}

const tags = () => world.opened.map((entry) => entry.tag);

describe.skipIf(!fixtures)("external UDP through datagram egress (bun run test:libc)", () => {
  test("sendto, recvfrom and a connected echo reach a host UDP peer", async () => {
    const out = await run([{ path: UDP, fixture: FIXTURE, egress: world.egress("A") }], UDP, [
      "echo",
    ]);
    expect(out).toBe("echo: ok\n");
    expect(tags()).toEqual(["A"]);
    expect(world.opened[0]!.family).toBe(4);
    expect(await world.allClosed(CLOSE_WAIT_MS)).toBe(true);
  }, 60_000);

  test("a nonblocking socket polls readable for the echo", async () => {
    const launchers = [{ path: UDP, fixture: FIXTURE, egress: world.egress("A") }];
    expect(await run(launchers, UDP, ["nonblock"])).toBe("nonblock: ok\n");
  }, 60_000);

  test("sends commit while the carrier is closed, up to the record bound, then leave in order", async () => {
    world.closeGate();
    const launchers = [{ path: UDP, fixture: FIXTURE, egress: world.egress("A") }];
    const out = await run(
      launchers,
      UDP,
      ["commit"],
      releaseWhen("full", () => world.openGate()),
    );
    expect(out).toBe("full\ncommit: ok\n");
  }, 60_000);

  test("a burst past the receive buffer keeps whole records and drops the rest", async () => {
    const launchers = [{ path: UDP, fixture: FIXTURE, egress: world.egress("A") }];
    expect(await run(launchers, UDP, ["drop"])).toBe("drop: kept 4 of 16\n");
  }, 60_000);

  test("an association stays bound to the record it opened with", async () => {
    const launchers = [
      { path: UDP, fixture: FIXTURE, egress: world.egress("A") },
      // Inherits the parent's record.
      { path: "/bin/udp-same", fixture: FIXTURE },
      { path: "/bin/udp-other", fixture: FIXTURE, egress: world.egress("B") },
    ];
    const out = await run(launchers, UDP, ["bound", "/bin/udp-same", "/bin/udp-other"]);
    expect(out).toBe("use: ok\nuse: eacces, own ok\nbound: ok\n");
    expect(tags()).toEqual(["A", "B"]);
  }, 60_000);

  test("a child spawned by a parent without a socket lane uses its captured record", async () => {
    const launchers = [
      { path: UDP, fixture: FIXTURE },
      { path: "/bin/spawner", fixture: "libc-egress-spawner.wasm", egress: world.egress("A") },
    ];
    expect(await run(launchers, "/bin/spawner", [UDP, "echo"])).toBe("echo: ok\n");
    expect(tags()).toEqual(["A"]);
  }, 60_000);

  test("closing the last descriptor releases the association", async () => {
    const launchers = [{ path: UDP, fixture: FIXTURE, egress: world.egress("A") }];
    expect(await run(launchers, UDP, ["release"])).toBe("release: ok\n");
  }, 60_000);

  test("process exit releases an association the guest never closed", async () => {
    const launchers = [{ path: UDP, fixture: FIXTURE, egress: world.egress("A") }];
    let closedBeforeDispose = false;
    await withLibcRuntime(fixtures!, launchers, async (runtime) => {
      expect(await runOk(runtime, UDP, ["leave"])).toBe("leave: ok\n");
      closedBeforeDispose = await world.allClosed(CLOSE_WAIT_MS);
    });
    expect(tags()).toEqual(["A"]);
    expect(closedBeforeDispose).toBe(true);
  }, 60_000);
});

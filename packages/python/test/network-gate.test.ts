import { expect, test } from "bun:test";
import { createSocket } from "node:dgram";
import { PeerPort } from "../../waffle/tests/udp-egress-world.ts";
import { openNetworkGate } from "./network-gate.ts";

const HOST = "127.0.0.1";

/** Binding succeeds only once the gate released the port: dgram sockets do not share addresses. */
function bindable(port: number): Promise<boolean> {
  const socket = createSocket("udp4");
  return new Promise((resolve) => {
    socket.once("error", () => resolve(false));
    socket.bind(port, HOST, () => socket.close(() => resolve(true)));
  });
}

test("a failed runtime disposal still closes the asset server and the UDP peers", async () => {
  const failure = new Error("filesystem worker failed during shutdown");
  const gate = await openNetworkGate({
    async disposeRuntime(runtime) {
      await runtime.dispose();
      throw failure;
    },
  });
  const peers = [PeerPort.Echo, PeerPort.Control, PeerPort.Probe].map((virtual) =>
    gate.udp.peerPort(virtual),
  );
  expect(peers.every((port) => port !== undefined)).toBe(true);
  expect(await bindable(peers[0] ?? 0)).toBe(false);
  expect((await fetch(new URL("/package.json", gate.server.origin))).status).toBe(200);

  await expect(gate[Symbol.asyncDispose]()).rejects.toBe(failure);
  const reached = await fetch(gate.server.origin).then(
    () => true,
    () => false,
  );
  expect(reached).toBe(false);
  for (const port of peers) expect(await bindable(port ?? 0)).toBe(true);
});

// The host side of the UDP echo through the relay: a lab DNS upstream on the loopback, a UDP echo
// on a public address, and the native relay server between them. The relay admits only globally
// routable peers, so the echo listens on `WAFFLE_PUBLIC_LOOPBACK`, a public address the test
// wrapper adds to the loopback interface of a private network namespace
// (tooling/test-wasi-libc.ts). Nothing here reaches another host.
import { createSocket, type Socket } from "node:dgram";
import {
  launchWith,
  type RunningServer,
  type ServerSpec,
} from "../../waffle-relay/conformance/launcher.ts";
import { binaryLauncher } from "../../waffle-relay/conformance/launchers/native.ts";
import { relayServerBinary } from "../../waffle-relay/scripts/build-server.ts";
import { mintRelayToken } from "../../waffle-relay/src/token.ts";
import { answer, type Zone } from "./dns-lab.js";

/** The public address on this namespace's loopback, or undefined outside the wrapper. */
export const publicLoopback = process.env.WAFFLE_PUBLIC_LOOPBACK;
/** The echo's name, served only by the lab upstream. */
export const ECHO_NAME = "echo.relay-lab.net";
const LOOPBACK = "127.0.0.1";
const TOKEN_SECONDS = 600;

export interface UdpRelayWorld {
  readonly server: RunningServer;
  readonly token: string;
  /** The echo's address and port, as the guest addresses it. */
  readonly echo: { readonly address: string; readonly port: number };
  /** Every payload the echo received, in order. */
  readonly echoed: Uint8Array[];
  stop(): Promise<void>;
}

function bound(socket: Socket, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, host, () => {
      socket.off("error", reject);
      resolve(socket.address().port);
    });
  });
}

const closed = (socket: Socket) => new Promise<void>((resolve) => socket.close(() => resolve()));

/** Starts the lab, the echo and a relay that admits Origin `origin`. Stop it in every case. */
export async function startUdpRelayWorld(origin: string): Promise<UdpRelayWorld> {
  const address = publicLoopback;
  if (!address) throw new Error("set WAFFLE_PUBLIC_LOOPBACK to a public loopback address");
  const stops: (() => Promise<unknown>)[] = [];
  const stop = async () => {
    for (const step of stops.splice(0).reverse()) await step();
  };
  try {
    const echoed: Uint8Array[] = [];
    const echo = createSocket("udp4");
    echo.on("message", (message, from) => {
      echoed.push(new Uint8Array(message));
      echo.send(message, from.port, from.address);
    });
    const echoPort = await bound(echo, address);
    stops.push(() => closed(echo));

    const zone: Zone = { [ECHO_NAME]: { A: [address] } };
    const lab = createSocket("udp4");
    lab.on("message", (message, from) => {
      const reply = answer(zone, new Uint8Array(message));
      if (reply) lab.send(reply.message, from.port, from.address);
    });
    const labPort = await bound(lab, LOOPBACK);
    stops.push(() => closed(lab));

    const spec: ServerSpec = {
      destinations: [{ host: ECHO_NAME, port: echoPort, udp: true }],
      origins: [origin],
      nameservers: [{ host: LOOPBACK, port: labPort }],
    };
    const server = await launchWith(spec, binaryLauncher(relayServerBinary()));
    stops.push(() => server.stop());
    const token = await mintRelayToken(server.secret, {
      exp: Math.floor(Date.now() / 1000) + TOKEN_SECONDS,
      sub: "udp-relay-libc",
      dst: [],
      udp: [{ host: ECHO_NAME, port: echoPort }],
    });
    return { server, token, echo: { address, port: echoPort }, echoed, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

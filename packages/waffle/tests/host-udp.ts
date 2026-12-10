// The Bun transports behind the DNS and UDP egress worlds: real UDP sockets on this host's
// loopback. Browser runs use the in-page transports in dns-world.ts and udp-egress-world.ts.
import { createSocket, type Socket } from "node:dgram";
import type { DnsTransport } from "./dns-world.js";
import { answer, type Zone } from "./dns-lab.js";
import type { TransportSocket, UdpTransport } from "./udp-egress-world.js";

const HOST = "127.0.0.1";

/** Host UDP DNS servers, one per lab zone, and a client socket per exchange. */
export function hostDnsTransport(): DnsTransport {
  const servers = new Map<Zone, Promise<{ socket: Socket; port: number }>>();
  const serve = (zone: Zone) => {
    const socket = createSocket("udp4");
    socket.on("message", (message, from) => {
      const answered = answer(zone, new Uint8Array(message));
      if (!answered) return;
      setTimeout(() => socket.send(answered.message, from.port, from.address), answered.delayMs);
    });
    return new Promise<{ socket: Socket; port: number }>((resolve) =>
      socket.bind(0, HOST, () => resolve({ socket, port: socket.address().port })),
    );
  };
  return {
    async exchange(zone, sent, signal) {
      let server = servers.get(zone);
      if (!server) servers.set(zone, (server = serve(zone)));
      const { port } = await server;
      const client = createSocket("udp4");
      return new Promise<Uint8Array>((resolve, reject) => {
        const done = () => {
          signal.removeEventListener("abort", aborted);
          client.close();
        };
        const aborted = () => {
          done();
          reject(new Error("aborted"));
        };
        signal.addEventListener("abort", aborted, { once: true });
        client.on("message", (message) => {
          done();
          resolve(new Uint8Array(message));
        });
        client.send(sent, port, HOST);
      });
    },
    dispose() {
      for (const server of servers.values()) void server.then(({ socket }) => socket.close());
      servers.clear();
    },
  };
}

/** Host UDP sockets on the loopback interface, one per transport endpoint. */
export function hostUdpTransport(): UdpTransport {
  return {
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
}

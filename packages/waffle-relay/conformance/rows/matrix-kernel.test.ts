// Group 5 through the Waffle kernel path: guest network peer -> NetHost -> NetHelper ->
// createRelayConnect (WebSocket, Node adapter) -> server. Guest close() uploads are asserted per
// trial at the target, and the errno table is asserted, not logged.
import { afterEach, expect } from "bun:test";
import { NetNamespace } from "../../../waffle/browser/net/helper.js";
import { networkPeers } from "../../../waffle/tests/network-worker-peer.js";
import { createRelayConnect } from "../../src/tcp-client.ts";
import { createNodeWebSocket } from "../../src/node-websocket.ts";
import { launch, type RunningServer } from "../launcher.ts";
import { TRIALS, expectClean, row } from "../support/rows.ts";
import { newSeed, payload, payloadDigest, PayloadCheck } from "../support/payload.ts";
import {
  digestAfterFin,
  echo,
  finFirst,
  paused,
  push,
  refusedPort,
  resetAfterFirstByte,
  silent,
  sink,
  stalledAccept,
  target,
  type Target,
} from "../support/targets.ts";
import { mint } from "../support/token.ts";

const networkPeer = networkPeers(afterEach);

const HOST = "relay.conformance.test";
const AGAIN = -2;
const many = { maxConnections: 256, maxConnectionsPerSubject: 128, attemptsPerMinute: 100_000 };
type Peer = ReturnType<typeof networkPeer>;

async function guest(
  server: RunningServer,
  run: (peer: Peer) => Promise<void>,
  options: { token?: () => string; origin?: string } = {},
): Promise<void> {
  const relay = createRelayConnect({
    endpoint: server.endpoint,
    getToken: options.token ?? (() => mint(server.secret, { sub: "kernel-guest" })),
    carriers: ["websocket"],
    webSocket: createNodeWebSocket(options.origin ?? server.origin),
  });
  const namespace = await NetNamespace.create();
  const peer = networkPeer(namespace, {}, relay.connect);
  try {
    await peer.ready;
    await run(peer);
    // Forced WebSocket; `carrier` stays null when no open ever succeeded.
    expect([null, "websocket"]).toContain(relay.carrier);
    expect(peer.failures).toEqual([]);
  } finally {
    peer.close();
    await relay.close().catch(() => {});
    namespace.dispose();
  }
}

async function waitFor<T>(
  operation: () => Promise<T>,
  done: (value: T) => boolean,
  ms = 20_000,
): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    const value = await operation();
    if (done(value)) return value;
    if (performance.now() > end) throw new Error(`timed out; last ${String(value)}`);
    await Bun.sleep(2);
  }
}

async function connect(peer: Peer, host: string, port: number): Promise<number> {
  const handle = await peer.call({ op: "connect", host, port });
  if (typeof handle !== "number" || handle <= 0)
    throw new Error(`connect ${host}:${port} -> ${handle}`);
  return handle;
}

async function opened(peer: Peer, handle: number): Promise<void> {
  await waitFor(
    () => peer.call({ op: "write", handle, bytes: new Uint8Array() }),
    (value) => value !== AGAIN,
  );
}

async function writeAll(peer: Peer, handle: number, bytes: Uint8Array): Promise<void> {
  const end = performance.now() + 60_000;
  for (let at = 0; at < bytes.length;) {
    const written = (await peer.call({ op: "write", handle, bytes: bytes.subarray(at) })) as number;
    if (written === AGAIN) {
      if (performance.now() > end) throw new Error("guest write made no progress for 60 s");
      await Bun.sleep(1);
      continue;
    }
    if (written < 0)
      throw new Error(`write ${written} ${await peer.call({ op: "error", handle })}`);
    at += written;
  }
}

async function readAll(
  peer: Peer,
  handle: number,
  onData: (bytes: Uint8Array) => void,
  limit = Infinity,
  pace = 0,
) {
  let total = 0;
  const end = performance.now() + 60_000;
  for (;;) {
    if (total >= limit) return { end: "limit" as const };
    const value = await peer.call({ op: "read", handle, cap: 65536 });
    if (value instanceof Uint8Array) {
      onData(value);
      total += value.length;
      if (pace) await Bun.sleep(pace);
      continue;
    }
    if (value === AGAIN) {
      if (performance.now() > end) throw new Error("guest read made no progress for 60 s");
      await Bun.sleep(1);
      continue;
    }
    if (value === 0) return { end: "eof" as const };
    const error = JSON.parse((await peer.call({ op: "error", handle })) as string) as {
      code: string;
    };
    return { end: "error" as const, code: error.code };
  }
}

async function errorCode(peer: Peer, handle: number): Promise<string> {
  const result = await readAll(peer, handle, () => {});
  return result.end === "error" ? result.code : result.end;
}

async function guestCloseTrial(peer: Peer, destination: Target, size: number) {
  const seed = newSeed();
  const before = destination.accepted.length;
  const handle = await connect(peer, HOST, 9000);
  await writeAll(peer, handle, payload(seed, size));
  expect(await peer.call({ op: "close", handle })).toBe(0);
  await destination.settled(before + 1, 30_000);
  const accepted = destination.accepted[before]!;
  expect({ bytes: accepted.bytes, eof: accepted.eof, reset: accepted.reset }).toEqual({
    bytes: size,
    eof: true,
    reset: false,
  });
  expect(accepted.digest).toBe(payloadDigest(seed, size));
  return seed;
}

row(
  "g5.kernel.guest-close",
  `guest close(): ${TRIALS} x 8 MiB, each delivered with its digest at target EOF`,
  async (context) => {
    const destination = await target(sink);
    const server = await launch({ destinations: [destination.destination(HOST)], limits: many });
    context.carrier("websocket");
    const seeds: number[] = [];
    await guest(server, async (peer) => {
      for (let i = 0; i < TRIALS; i++)
        seeds.push(await guestCloseTrial(peer, destination, 8 * 1024 * 1024));
    });
    context.evidence("seeds", seeds);
    await expectClean(server, [destination]);
    await server.stop();
  },
  60_000 + TRIALS * 10_000,
);

row(
  "g5.kernel.guest-close-slow-target",
  "guest close() to a target that stops reading for 1.5 s: delivered at EOF",
  async (context) => {
    const hold = paused();
    const destination = await target(hold);
    const server = await launch({ destinations: [destination.destination(HOST)], limits: many });
    context.carrier("websocket");
    const timer = setTimeout(() => hold.resume(), 1500);
    try {
      await guest(server, async (peer) => {
        await guestCloseTrial(peer, destination, 16 * 1024 * 1024);
      });
    } finally {
      clearTimeout(timer);
    }
    await expectClean(server, [destination]);
    await server.stop();
  },
  60_000,
  { qualification: true },
);

row(
  "g5.kernel.shutdown-half-close",
  "guest shutdown(SHUT_WR): the reply sent after FIN arrives, then EOF",
  async (context) => {
    const destination = await target(digestAfterFin);
    const server = await launch({ destinations: [destination.destination(HOST)] });
    context.carrier("websocket");
    await guest(server, async (peer) => {
      const seed = newSeed();
      const size = 3 * 1024 * 1024;
      const handle = await connect(peer, HOST, 9000);
      await writeAll(peer, handle, payload(seed, size));
      expect(await peer.call({ op: "shutdown", handle })).toBe(0);
      const chunks: Uint8Array[] = [];
      const result = await readAll(peer, handle, (bytes) => chunks.push(bytes.slice()));
      expect(result.end).toBe("eof");
      expect(Buffer.concat(chunks).toString()).toBe(`${size} ${payloadDigest(seed, size)}\n`);
      await peer.call({ op: "close", handle });
    });
    await expectClean(server, [destination]);
    await server.stop();
  },
);

row(
  "g5.kernel.peer-fin-first",
  "target FIN first: guest reads EOF, then its writes still reach the target",
  async (context) => {
    const destination = await target(finFirst("bye\n"));
    const server = await launch({ destinations: [destination.destination(HOST)] });
    context.carrier("websocket");
    await guest(server, async (peer) => {
      const handle = await connect(peer, HOST, 9000);
      const chunks: Uint8Array[] = [];
      expect((await readAll(peer, handle, (bytes) => chunks.push(bytes.slice()))).end).toBe("eof");
      expect(Buffer.concat(chunks).toString()).toBe("bye\n");
      await writeAll(peer, handle, new TextEncoder().encode("late-data"));
      await peer.call({ op: "close", handle });
    });
    await destination.settled(1);
    expect(destination.accepted[0]!.receivedAfterFin).toBe(9);
    await expectClean(server, [destination]);
    await server.stop();
  },
);

row(
  "g5.kernel.paused-guest",
  "guest pauses 1 s then reads slowly: every byte of 16 MiB arrives in order",
  async (context) => {
    const seed = newSeed();
    const size = 16 * 1024 * 1024;
    const destination = await target(push(seed, size));
    const server = await launch({ destinations: [destination.destination(HOST)] });
    context.carrier("websocket");
    await guest(server, async (peer) => {
      const handle = await connect(peer, HOST, 9000);
      await opened(peer, handle);
      await Bun.sleep(1000);
      const check = new PayloadCheck(seed);
      const result = await readAll(peer, handle, (bytes) => check.push(bytes), Infinity, 1);
      expect({ end: result.end, received: check.received, mismatch: check.firstMismatch }).toEqual({
        end: "eof",
        received: size,
        mismatch: -1,
      });
      await peer.call({ op: "close", handle });
    });
    await expectClean(server, [destination]);
    await server.stop();
  },
  90_000,
  { qualification: true },
);

/** One guest echo trial: writes `size` seeded bytes and checks every byte that comes back. */
async function echoTrial(peer: Peer, handle: number, size: number) {
  const check = new PayloadCheck(newSeed());
  const reading = readAll(peer, handle, (bytes) => check.push(bytes), size);
  await writeAll(peer, handle, payload(check.seed, size));
  await reading;
  expect({ received: check.received, mismatch: check.firstMismatch }).toEqual({
    received: size,
    mismatch: -1,
  });
  await peer.call({ op: "close", handle });
}

row(
  "g5.kernel.concurrency-32",
  "32 concurrent guest streams each echo their own trial intact",
  async (context) => {
    const destination = await target(echo);
    const server = await launch({ destinations: [destination.destination(HOST)], limits: many });
    context.carrier("websocket");
    await guest(server, async (peer) => {
      const handles = await Promise.all(
        Array.from({ length: 32 }, () => connect(peer, HOST, 9000)),
      );
      await Promise.all(handles.map((handle, i) => echoTrial(peer, handle, 256 * 1024 + i)));
    });
    await expectClean(server, [destination]);
    await server.stop();
  },
  60_000,
);

row(
  "g5.kernel.errno",
  "errno table: each relay outcome maps to the documented guest errno",
  async (context) => {
    const resetter = await target(resetAfterFirstByte);
    const stalled = await stalledAccept();
    const refused = await refusedPort();
    const server = await launch({
      destinations: [
        { host: HOST, port: 81, connect: { host: "127.0.0.1", port: refused } },
        { host: HOST, port: 12, connect: { host: "127.0.0.1", port: resetter.port } },
        { host: HOST, port: 13, connect: { host: "127.0.0.1", port: stalled.port } },
        { host: "nonexistent.invalid", port: 443 },
      ],
      limits: { connectTimeoutMs: 1000 },
    });
    context.carrier("websocket");
    const table: Record<string, string> = {};
    try {
      await guest(server, async (peer) => {
        for (const [label, host, port] of [
          ["refused", HOST, 81],
          ["dns-failure", "nonexistent.invalid", 443],
          ["not-allowlisted", "admin.conformance.test", 80],
          ["ip-literal", "10.0.0.1", 81],
          ["mail-port", HOST, 25],
          ["connect-timeout", HOST, 13],
        ] as const) {
          const handle = await connect(peer, host, port);
          table[label] = await errorCode(peer, handle);
          await peer.call({ op: "close", handle });
        }
        const handle = await connect(peer, HOST, 12);
        await writeAll(peer, handle, Uint8Array.of(1));
        table["target-reset"] = await errorCode(peer, handle);
        await peer.call({ op: "close", handle });
      });
      for (const [label, token] of [
        ["wrong-secret", () => mint("y".repeat(64))],
        ["expired", () => mint(server.secret, { exp: Math.floor(Date.now() / 1000) - 5 })],
      ] as const)
        await guest(
          server,
          async (peer) => {
            const handle = await connect(peer, HOST, 81);
            table[label] = await errorCode(peer, handle);
          },
          { token },
        );
      await guest(
        server,
        async (peer) => {
          const handle = await connect(peer, HOST, 81);
          table["bad-origin"] = await errorCode(peer, handle);
        },
        { origin: "http://evil.example" },
      );
      context.evidence("errno", table);
      expect(table).toEqual({
        refused: "ECONNREFUSED",
        "dns-failure": "ENOTFOUND",
        "not-allowlisted": "EACCES",
        "ip-literal": "EACCES",
        "mail-port": "EACCES",
        "connect-timeout": "ETIMEDOUT",
        "target-reset": "ECONNRESET",
        "wrong-secret": "EACCES",
        expired: "EACCES",
        "bad-origin": "EACCES",
      });
      await expectClean(server, [resetter]);
      await server.stop();
    } finally {
      await stalled.close();
    }
  },
  60_000,
);

row(
  "g5.kernel.limit-and-carrier-loss",
  "relay limit maps to ECONNREFUSED; relay SIGKILL resets live guest streams",
  async (context) => {
    const destination = await target(silent);
    const server = await launch({
      destinations: [destination.destination(HOST)],
      limits: { maxConnectionsPerSubject: 2 },
    });
    context.carrier("websocket");
    await guest(server, async (peer) => {
      const live = [await connect(peer, HOST, 9000), await connect(peer, HOST, 9000)];
      for (const handle of live) await opened(peer, handle);
      const over = await connect(peer, HOST, 9000);
      expect(await errorCode(peer, over)).toBe("ECONNREFUSED");
      await peer.call({ op: "close", handle: over });
      await server.stop("SIGKILL");
      const codes = await Promise.all(live.map((handle) => errorCode(peer, handle)));
      expect(codes).toEqual(["ECONNRESET", "ECONNRESET"]);
    });
    await destination.settled(2);
  },
);

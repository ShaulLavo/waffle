// Group 4 and gates A2/A3 on the WebSocket carrier: saturate each phase while an established
// stream keeps moving bytes, then check that counters return to zero and new streams succeed.
// WebTransport pre-auth (QUIC) phases run from S4.
import { expect } from "bun:test";
import { WebSocket } from "ws";
import { launch, type RunningServer } from "../launcher.ts";
import { expectClean, row, within } from "../support/rows.ts";
import { newSeed, payload, payloadDigest, PayloadCheck } from "../support/payload.ts";
import { echo, paused, stalledAccept, target } from "../support/targets.ts";
import { mint } from "../support/token.ts";
import { open, wsUrl, type WireStream } from "../support/websocket.ts";

const HOST = "relay.conformance.test";

/** Proves an established stream still moves bytes: a fresh offset-sensitive round trip. */
async function roundTrip(
  stream: WireStream,
  check: PayloadCheck,
  seed: number,
  size: number,
): Promise<void> {
  const before = check.received;
  await stream.write(payload(seed, size, before));
  await stream.until(() => check.received >= before + size, 10_000, "established stream echo");
  expect(check.firstMismatch).toBe(-1);
}

async function established(server: RunningServer, port: number) {
  const result = await open(
    server,
    { host: HOST, port },
    { token: mint(server.secret, { sub: "established" }) },
  );
  if (!result.ok) throw new Error(JSON.stringify(result));
  const seed = newSeed();
  const check = new PayloadCheck(seed);
  result.stream.setReader((bytes) => check.push(bytes));
  return { stream: result.stream, check, seed };
}

async function finish(stream: WireStream): Promise<void> {
  stream.fin();
  expect((await stream.close()).code).toBe(1000);
}

row(
  "g4.ws.preauth-saturation",
  "pre-auth sockets fill the budget: the next is refused, the live stream moves, release recovers",
  async (context) => {
    const healthy = await target(echo);
    const cap = 8;
    const server = await launch({
      destinations: [healthy.destination(HOST, 9001)],
      limits: { maxConnections: cap, headerTimeoutMs: 20_000 },
    });
    const live = await established(server, 9001);
    context.carrier(live.stream.carrier);
    const idle: WebSocket[] = [];
    for (let i = 1; i < cap; i++) {
      const ws = new WebSocket(wsUrl(server), { origin: server.origin });
      ws.on("error", () => {});
      await new Promise((resolve) => ws.once("open", resolve));
      idle.push(ws);
    }
    const saturated = await server.until((value) => value.activeStreams === cap, 5000, "saturated");
    expect(saturated.activeStreams).toBeLessThanOrEqual(cap);
    const refused = await open(server, { host: HOST, port: 9001 });
    expect(refused.ok ? "open" : refused.code).toBe("limit");
    await roundTrip(live.stream, live.check, live.seed, 256 * 1024);
    for (const ws of idle) ws.terminate();
    await server.until((value) => value.activeStreams === 1, 5000, "pre-auth released");
    const fresh = await open(server, { host: HOST, port: 9001 });
    expect(fresh.ok).toBe(true);
    if (fresh.ok) await finish(fresh.stream);
    await finish(live.stream);
    await expectClean(server, [healthy]);
    await server.stop();
  },
);

row(
  "g4.ws.pending-open-saturation",
  "opens stuck in the dial fill the budget; the live stream moves; deadlines release them",
  async (context) => {
    const healthy = await target(echo);
    const stalled = await stalledAccept();
    const cap = 6;
    const server = await launch({
      destinations: [
        healthy.destination(HOST, 9001),
        { host: HOST, port: 9000, connect: { host: "127.0.0.1", port: stalled.port } },
      ],
      limits: { maxConnections: cap, connectTimeoutMs: 1500 },
    });
    try {
      const live = await established(server, 9001);
      context.carrier(live.stream.carrier);
      const pending = Array.from({ length: cap - 1 }, (_, i) =>
        open(
          server,
          { host: HOST, port: 9000 },
          { token: mint(server.secret, { sub: `pending-${i}` }) },
        ),
      );
      await server.until((value) => value.activeStreams === cap, 5000, "saturated");
      const refused = await open(server, { host: HOST, port: 9001 });
      expect(refused.ok ? "open" : refused.code).toBe("limit");
      await roundTrip(live.stream, live.check, live.seed, 256 * 1024);
      const outcomes = await within(Promise.all(pending), 10_000, "pending opens");
      expect(outcomes.map((value) => (value.ok ? "open" : value.code))).toEqual(
        Array.from({ length: cap - 1 }, () => "target-timeout"),
      );
      await server.until((value) => value.activeStreams === 1, 5000, "pending released");
      const fresh = await open(server, { host: HOST, port: 9001 });
      expect(fresh.ok).toBe(true);
      if (fresh.ok) await finish(fresh.stream);
      await finish(live.stream);
      await expectClean(server, [healthy]);
      await server.stop();
    } finally {
      await stalled.close();
    }
  },
);

row(
  "g4.ws.stalled-output",
  "a target that stops reading holds at most one window; the neighbour keeps moving",
  async (context) => {
    const healthy = await target(echo);
    const hold = paused();
    const stuck = await target(hold);
    const window = 65536;
    const server = await launch({
      destinations: [healthy.destination(HOST, 9001), stuck.destination(HOST, 9000)],
      limits: { windowBytes: window },
    });
    const live = await established(server, 9001);
    context.carrier(live.stream.carrier);
    const stalledOpen = await open(server, { host: HOST, port: 9000 });
    if (!stalledOpen.ok) throw new Error(JSON.stringify(stalledOpen));
    const seed = newSeed();
    const size = 32 * 1024 * 1024;
    const upload = stalledOpen.stream.write(payload(seed, size), 60_000);
    void upload.catch(() => {});
    // Fill until the server withholds credit: the target socket buffers are full.
    await stalledOpen.stream.until(
      () => stalledOpen.stream.sendCredit === 0,
      10_000,
      "credit exhausted",
    );
    await Bun.sleep(500);
    // Two flows: the idle neighbour holds nothing, the stalled flow holds at most one window.
    const snapshot = await server.diagnostics();
    const held = snapshot.flows.map((flow) => flow.toTargetBytes);
    context.evidence("toTargetBytes", held);
    expect(held).toHaveLength(2);
    const occupied = held.filter((bytes) => bytes > 0);
    expect(occupied).toHaveLength(1);
    expect(occupied[0]!).toBeLessThanOrEqual(window);
    expect(stuck.accepted[0]!.bytes).toBeLessThan(size);
    await roundTrip(live.stream, live.check, live.seed, 256 * 1024);
    hold.resume();
    await within(upload, 60_000, "upload after resume");
    stalledOpen.stream.fin();
    expect((await stalledOpen.stream.close()).code).toBe(1000);
    await finish(live.stream);
    await expectClean(server, [healthy, stuck]);
    const delivered = stuck.accepted[0]!;
    expect({ bytes: delivered.bytes, eof: delivered.eof, digest: delivered.digest }).toEqual({
      bytes: size,
      eof: true,
      digest: payloadDigest(seed, size),
    });
    await server.stop();
  },
  90_000,
);

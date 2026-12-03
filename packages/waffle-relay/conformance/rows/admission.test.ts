// Group 3 admission and gate A7: the unmodified default (16 concurrent per subject, 30 per minute)
// and checkpoint (4 and 12) policies accept the expected opens, refuse the next with a denial, and
// admit again after release or rollover.
import { expect } from "bun:test";
import { launch, type RunningServer } from "../launcher.ts";
import { expectClean, row } from "../support/rows.ts";
import { silent, target } from "../support/targets.ts";
import { mint } from "../support/token.ts";
import { open, type WireStream } from "../support/websocket.ts";

const HOST = "relay.conformance.test";
const destinationOf = { host: HOST, port: 9000 };

async function attempt(
  server: RunningServer,
  token: string,
): Promise<{ result: string; stream?: WireStream }> {
  const value = await open(server, destinationOf, { token });
  return value.ok ? { result: "ok", stream: value.stream } : { result: value.code };
}

async function closeAll(streams: readonly WireStream[]): Promise<void> {
  for (const stream of streams) stream.fin();
  await Promise.all(streams.map((stream) => stream.close()));
}

for (const [label, limits, concurrent, perMinute] of [
  ["default", undefined, 16, 30],
  ["checkpoint", { maxConnectionsPerSubject: 4, attemptsPerMinute: 12, windowBytes: 65536 }, 4, 12],
] as const) {
  row(
    `g3.a7-${label}-concurrent`,
    `A7 ${label}: ${concurrent} concurrent per subject, the next is refused, release admits again`,
    async (context) => {
      const destination = await target(silent);
      const server = await launch({
        destinations: [destination.destination(HOST)],
        ...(limits ? { limits } : {}),
      });
      context.carrier("websocket");
      const token = mint(server.secret, { sub: `a7-${label}` });
      const held: WireStream[] = [];
      for (let i = 0; i < concurrent; i++) {
        const value = await attempt(server, token);
        expect(value.result).toBe("ok");
        held.push(value.stream!);
      }
      expect((await attempt(server, token)).result).toBe("limit");
      const other = await attempt(server, mint(server.secret, { sub: `a7-${label}-other` }));
      expect(other.result).toBe("ok");
      await closeAll([held.pop()!, other.stream!]);
      await server.until((value) => value.activeStreams === concurrent - 1, 5000, "release");
      const again = await attempt(server, token);
      expect(again.result).toBe("ok");
      await closeAll(held.concat(again.stream!));
      await expectClean(server, [destination]);
      await server.stop();
    },
  );

  row(
    `g3.a7-${label}-rate`,
    `A7 ${label}: ${perMinute} attempts per minute per subject, then refused`,
    async (context) => {
      const destination = await target(silent);
      const server = await launch({
        destinations: [destination.destination(HOST)],
        ...(limits ? { limits } : {}),
      });
      context.carrier("websocket");
      const token = mint(server.secret, { sub: `rate-${label}` });
      const results: string[] = [];
      for (let i = 0; i <= perMinute; i++) {
        const value = await attempt(server, token);
        results.push(value.result);
        if (value.stream) await closeAll([value.stream]);
      }
      expect(results).toEqual(Array.from({ length: perMinute }, () => "ok").concat("limit"));
      await expectClean(server, [destination]);
      await server.stop();
    },
  );
}

row(
  "g3.global-limit",
  "maxConnections is global across subjects and released on close",
  async (context) => {
    const destination = await target(silent);
    const server = await launch({
      destinations: [destination.destination(HOST)],
      limits: { maxConnections: 2 },
    });
    context.carrier("websocket");
    const first = await attempt(server, mint(server.secret, { sub: "one" }));
    const second = await attempt(server, mint(server.secret, { sub: "two" }));
    const third = await attempt(server, mint(server.secret, { sub: "three" }));
    expect([first.result, second.result, third.result]).toEqual(["ok", "ok", "limit"]);
    await closeAll([first.stream!]);
    await server.until((value) => value.activeStreams === 1, 5000, "release");
    const fourth = await attempt(server, mint(server.secret, { sub: "three" }));
    expect(fourth.result).toBe("ok");
    await closeAll([second.stream!, fourth.stream!]);
    await expectClean(server, [destination]);
    await server.stop();
  },
);

row(
  "g3.subject-from-token-hash",
  "without sub, each distinct token is its own subject",
  async (context) => {
    const destination = await target(silent);
    const server = await launch({
      destinations: [destination.destination(HOST)],
      limits: { maxConnectionsPerSubject: 1 },
    });
    context.carrier("websocket");
    const now = Math.floor(Date.now() / 1000);
    const a = mint(server.secret, { exp: now + 600 });
    const b = mint(server.secret, { exp: now + 601 });
    const first = await attempt(server, a);
    const sameToken = await attempt(server, a);
    const otherToken = await attempt(server, b);
    expect([first.result, sameToken.result, otherToken.result]).toEqual(["ok", "limit", "ok"]);
    await closeAll([first.stream!, otherToken.stream!]);
    await expectClean(server, [destination]);
    await server.stop();
  },
);

row(
  "g3.rollover-and-eviction",
  "minute rollover re-admits a rate-limited subject; a full subject table evicts an idle expired subject",
  async (context) => {
    const destination = await target(silent);
    const rate = await launch({
      destinations: [destination.destination(HOST)],
      limits: { attemptsPerMinute: 1 },
    });
    const table = await launch({
      destinations: [destination.destination(HOST)],
      limits: { maxSubjects: 1 },
    });
    context.carrier("websocket");
    const a = (server: RunningServer) => mint(server.secret, { sub: "subject-a" });
    const b = (server: RunningServer) => mint(server.secret, { sub: "subject-b" });
    const started = performance.now();
    for (const server of [rate, table]) {
      const first = await attempt(server, a(server));
      expect(first.result).toBe("ok");
      await closeAll([first.stream!]);
    }
    // Same minute: a is rate limited on one server, and b cannot enter the other's full table.
    expect([
      (await attempt(rate, a(rate))).result,
      (await attempt(table, b(table))).result,
    ]).toEqual(["limit", "limit"]);
    await Bun.sleep(Math.max(0, 61_000 - (performance.now() - started)));
    // After the window: a rolls over, and the idle expired a is evicted so b enters.
    const rolled = await attempt(rate, a(rate));
    const evicted = await attempt(table, b(table));
    expect([rolled.result, evicted.result]).toEqual(["ok", "ok"]);
    await closeAll([rolled.stream!, evicted.stream!]);
    context.evidence("waitedMs", Math.round(performance.now() - started));
    await expectClean(rate);
    await expectClean(table, [destination]);
    await Promise.all([rate.stop(), table.stop()]);
  },
  90_000,
);

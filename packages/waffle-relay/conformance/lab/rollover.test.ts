// Real-time admission rows that wait out a minute. They need no lab resources, but they run with
// the lab rows (conformance/lab/run.ts) so core CI keeps its fast same-minute check
// (g3.same-minute-limits) without a 61 s wait.
import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import type { Limits } from "../contract.ts";
import { launch, type RunningServer } from "../launcher.ts";
import { admissionLogMismatch, denialLogMismatch } from "../support/logs.ts";
import { expectClean, row } from "../support/rows.ts";
import { silent, target } from "../support/targets.ts";
import { mint } from "../support/token.ts";
import { open, type WireStream } from "../support/websocket.ts";

const HOST = "relay.conformance.test";

async function attempt(
  server: RunningServer,
  token: string,
): Promise<{ result: string; stream?: WireStream }> {
  const value = await open(server, { host: HOST, port: 9000 }, { token });
  return value.ok ? { result: "ok", stream: value.stream } : { result: value.code };
}

async function closeAll(streams: readonly WireStream[]): Promise<void> {
  for (const stream of streams) stream.fin();
  await Promise.all(streams.map((stream) => stream.close()));
}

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

/** The checkpoint image's limits, as the A7 rows read them. */
const CHECKPOINT: Limits = JSON.parse(
  readFileSync(new URL("../../container/relay.json", import.meta.url), "utf8"),
).tcp.limits;

/** Uses up a minute's attempts one stream at a time, then the next must be refused with its denial. */
async function exhaust(
  server: RunningServer,
  token: string,
  perMinute: number,
  divergence: boolean,
) {
  const closes = () => server.logs.filter((entry) => entry.event === "close").length;
  const closed = closes();
  for (let i = 0; i < perMinute; i++) {
    const value = await attempt(server, token);
    expect(value.result, `attempt ${i + 1}`).toBe("ok");
    await closeAll([value.stream!]);
  }
  await server.untilLog(() => closes() >= closed + perMinute, 5000);
  const before = server.logs.length;
  expect((await attempt(server, token)).result, `attempt ${perMinute + 1}`).toBe("limit");
  await server.untilLog((logs) => logs.length > before, 5000);
  expect(denialLogMismatch(server.logs.slice(before), "limit", divergence)).toBeUndefined();
}

row(
  "g3.a7-rollover",
  "A7 default (30 per minute) and checkpoint (12): the next attempt is refused undialled with its denial, and the next minute admits as many again",
  async (context) => {
    const divergence = Boolean(context.divergence);
    const destination = await target(silent);
    const cases = [];
    for (const [label, limits, perMinute] of [
      ["default", undefined, 30],
      ["checkpoint", CHECKPOINT, 12],
    ] as const) {
      const server = await launch({
        destinations: [destination.destination(HOST)],
        ...(limits ? { limits } : {}),
      });
      cases.push({ server, perMinute, token: mint(server.secret, { sub: `rollover-${label}` }) });
    }
    context.carrier("websocket");
    context.evidence("checkpointLimits", CHECKPOINT);
    expect(CHECKPOINT.attemptsPerMinute).toBe(12);
    // Each subject's minute starts at its first attempt; wait a full minute past the later one.
    let firstAttempt = 0;
    for (const { server, token, perMinute } of cases) {
      firstAttempt = performance.now();
      await exhaust(server, token, perMinute, divergence);
    }
    await Bun.sleep(Math.max(0, 61_000 - (performance.now() - firstAttempt)));
    for (const { server, token, perMinute } of cases)
      await exhaust(server, token, perMinute, divergence);
    for (const { server } of cases) await expectClean(server);
    await expectClean(cases[0]!.server, [destination]);
    expect(destination.accepted).toHaveLength(2 * (30 + 12));
    for (const { server, perMinute } of cases) {
      await server.stop();
      expect(
        admissionLogMismatch(server.logs, 2 * perMinute, "limit", divergence, 2),
      ).toBeUndefined();
    }
  },
  150_000,
);

// Real-time admission rows that wait out a minute. They need no lab resources, but they run with
// the lab rows (conformance/lab/run.ts) so core CI keeps its fast same-minute check
// (g3.same-minute-limits) without a 61 s wait.
import { expect } from "bun:test";
import { launch, type RunningServer } from "../launcher.ts";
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

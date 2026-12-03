// Group 3 admission and gate A7: the unmodified default (16 concurrent per subject, 30 per minute)
// and the checkpoint image's full limits (4 and 12, from container/relay.json) accept the expected
// opens, refuse the next with a `limit` reply and one denial log entry without dialling the target,
// and admit again after release.
import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { launch, type RunningServer } from "../launcher.ts";
import type { Limits } from "../contract.ts";
import { admissionLogMismatch, denialLogMismatch } from "../support/logs.ts";
import { expectClean, row } from "../support/rows.ts";
import { silent, target, type Target } from "../support/targets.ts";
import { mint } from "../support/token.ts";
import { open, type WireStream } from "../support/websocket.ts";

const HOST = "relay.conformance.test";
const destinationOf = { host: HOST, port: 9000 };

const limitsOf = (path: string): Limits =>
  JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")).tcp.limits;
/** The checkpoint image's limits. The native image must ship the same ones. */
const CHECKPOINT = limitsOf("container/relay.json");
if (JSON.stringify(limitsOf("container/native/relay.json")) !== JSON.stringify(CHECKPOINT))
  throw new Error("container/relay.json and container/native/relay.json limits differ");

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

const count = (logs: readonly { event: string }[], event: string) =>
  logs.filter((entry) => entry.event === event).length;

/**
 * An attempt that must be refused as a limit: a `limit` reply, then exactly one denial log entry
 * (under the TypeScript divergence, one close with reason carrier-loss and reset code 1). The open
 * and close entries of earlier streams must be in before the attempt, so `earlier` counts them.
 */
async function refused(
  server: RunningServer,
  token: string,
  earlier: { opened: number; closed: number },
  divergence: boolean,
): Promise<void> {
  await server.untilLog(
    (logs) => count(logs, "open") >= earlier.opened && count(logs, "close") >= earlier.closed,
    5000,
  );
  const before = server.logs.length;
  expect((await attempt(server, token)).result).toBe("limit");
  await server.untilLog((logs) => logs.length > before, 5000);
  expect(denialLogMismatch(server.logs.slice(before), "limit", divergence)).toBeUndefined();
}

/**
 * After cleanup: the target accepted exactly the admitted opens, so no refused one was dialled.
 * Then the server stops, and its complete log, output drained, holds those opens and their closes
 * and the one denial, with nothing later.
 */
async function dialledAndStopped(
  server: RunningServer,
  destination: Target,
  admitted: number,
  divergence: boolean,
) {
  await expectClean(server, [destination]);
  expect(destination.accepted).toHaveLength(admitted);
  await server.stop();
  expect(admissionLogMismatch(server.logs, admitted, "limit", divergence)).toBeUndefined();
}

for (const [label, limits, concurrent, perMinute] of [
  ["default", undefined, 16, 30],
  ["checkpoint", CHECKPOINT, 4, 12],
] as const) {
  row(
    `g3.a7-${label}-concurrent`,
    `A7 ${label}: ${concurrent} concurrent per subject, the next is refused undialled, release admits again`,
    async (context) => {
      const destination = await target(silent);
      const server = await launch({
        destinations: [destination.destination(HOST)],
        ...(limits ? { limits } : {}),
      });
      context.carrier("websocket");
      if (limits) context.evidence("limits", limits);
      const token = mint(server.secret, { sub: `a7-${label}` });
      const held: WireStream[] = [];
      for (let i = 0; i < concurrent; i++) {
        const value = await attempt(server, token);
        expect(value.result).toBe("ok");
        held.push(value.stream!);
      }
      await refused(server, token, { opened: concurrent, closed: 0 }, Boolean(context.divergence));
      const other = await attempt(server, mint(server.secret, { sub: `a7-${label}-other` }));
      expect(other.result).toBe("ok");
      await closeAll([held.pop()!, other.stream!]);
      await server.until((value) => value.activeStreams === concurrent - 1, 5000, "release");
      const again = await attempt(server, token);
      expect(again.result).toBe("ok");
      await closeAll(held.concat(again.stream!));
      await dialledAndStopped(server, destination, concurrent + 2, Boolean(context.divergence));
    },
  );

  row(
    `g3.a7-${label}-rate`,
    `A7 ${label}: ${perMinute} attempts per minute per subject, then refused undialled`,
    async (context) => {
      const destination = await target(silent);
      const server = await launch({
        destinations: [destination.destination(HOST)],
        ...(limits ? { limits } : {}),
      });
      context.carrier("websocket");
      if (limits) context.evidence("limits", limits);
      const token = mint(server.secret, { sub: `rate-${label}` });
      for (let i = 0; i < perMinute; i++) {
        const value = await attempt(server, token);
        expect(value.result, `attempt ${i + 1}`).toBe("ok");
        await closeAll([value.stream!]);
      }
      await refused(
        server,
        token,
        { opened: perMinute, closed: perMinute },
        Boolean(context.divergence),
      );
      await dialledAndStopped(server, destination, perMinute, Boolean(context.divergence));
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
  "g3.same-minute-limits",
  "within one minute a rate-limited subject is refused and a full subject table refuses a new subject",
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
    for (const server of [rate, table]) {
      const first = await attempt(server, mint(server.secret, { sub: "subject-a" }));
      expect(first.result).toBe("ok");
      await closeAll([first.stream!]);
    }
    expect([
      (await attempt(rate, mint(rate.secret, { sub: "subject-a" }))).result,
      (await attempt(table, mint(table.secret, { sub: "subject-b" }))).result,
    ]).toEqual(["limit", "limit"]);
    await expectClean(rate);
    await expectClean(table, [destination]);
    await Promise.all([rate.stop(), table.stop()]);
  },
);

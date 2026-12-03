// Group 5, direct protocol client: close-integrity uploads asserted per trial, concurrency, and
// relay restart. CONFORMANCE_TRIALS sets the fast-trial count (the lab runs 50; hosted CI runs 10).
import { expect } from "bun:test";
import { launch, type RunningServer } from "../launcher.ts";
import { expectClean, row } from "../support/rows.ts";
import { newSeed, payload, payloadDigest, PayloadCheck } from "../support/payload.ts";
import { echo, paused, silent, sink, target, type Target } from "../support/targets.ts";
import { open } from "../support/websocket.ts";

const HOST = "relay.conformance.test";
const TRIALS = Number(process.env.CONFORMANCE_TRIALS ?? 10);
const SLOW_TRIALS = Math.max(2, Math.round(TRIALS / 5));
const many = { maxConnections: 256, maxConnectionsPerSubject: 128, attemptsPerMinute: 100_000 };

/** One upload with FIN; asserts target EOF with this trial's bytes and digest and a 1000 close. */
async function uploadTrial(server: RunningServer, destination: Target, size: number, port: number) {
  const seed = newSeed();
  const before = destination.accepted.length;
  const started = performance.now();
  const result = await open(server, { host: HOST, port });
  if (!result.ok) throw new Error(`trial open failed: ${JSON.stringify(result)}`);
  await result.stream.write(payload(seed, size), 60_000);
  result.stream.fin();
  const closed = await result.stream.close(30_000);
  await destination.settled(before + 1, 30_000);
  const accepted = destination.accepted[before]!;
  const trial = {
    seed,
    bytes: accepted.bytes,
    eof: accepted.eof,
    reset: accepted.reset,
    code: closed.code,
  };
  expect(trial).toEqual({ seed, bytes: size, eof: true, reset: false, code: 1000 });
  expect(accepted.digest).toBe(payloadDigest(seed, size));
  return { ...trial, ms: Math.round(performance.now() - started) };
}

row(
  "g5.direct.upload-fin",
  `close integrity: ${TRIALS} x 8 MiB uploads with FIN, each asserted at target EOF`,
  async (context) => {
    const destination = await target(sink);
    const server = await launch({ destinations: [destination.destination(HOST)], limits: many });
    context.carrier("websocket");
    const trials = [];
    for (let i = 0; i < TRIALS; i++)
      trials.push(await uploadTrial(server, destination, 8 * 1024 * 1024, 9000));
    context.evidence(
      "trials",
      trials.map(({ seed, ms }) => ({ seed, ms })),
    );
    await expectClean(server, [destination]);
    await server.stop();
  },
  60_000 + TRIALS * 10_000,
);

row(
  "g5.direct.upload-fin-slow-target",
  `close integrity: ${SLOW_TRIALS} x 16 MiB to a target that stops reading for 1.5 s`,
  async (context) => {
    const trials = [];
    context.carrier("websocket");
    for (let i = 0; i < SLOW_TRIALS; i++) {
      const hold = paused();
      const destination = await target(hold);
      const server = await launch({ destinations: [destination.destination(HOST)], limits: many });
      const timer = setTimeout(() => hold.resume(), 1500);
      try {
        trials.push(await uploadTrial(server, destination, 16 * 1024 * 1024, 9000));
      } finally {
        clearTimeout(timer);
      }
      expect(trials.at(-1)!.ms).toBeGreaterThanOrEqual(1400);
      await expectClean(server, [destination]);
      await server.stop();
      await destination.close();
    }
    context.evidence(
      "trials",
      trials.map(({ seed, ms }) => ({ seed, ms })),
    );
  },
  60_000 + SLOW_TRIALS * 20_000,
);

row(
  "g5.direct.concurrency-64",
  "64 concurrent echo streams, each with its own trial, all intact and closed 1000",
  async (context) => {
    const destination = await target(echo);
    const server = await launch({ destinations: [destination.destination(HOST)], limits: many });
    context.carrier("websocket");
    const outcomes = await Promise.all(
      Array.from({ length: 64 }, async (_, i) => {
        const result = await open(server, { host: HOST, port: 9000 });
        if (!result.ok) return { i, error: result.code };
        const seed = newSeed();
        const size = 256 * 1024 + i;
        const check = new PayloadCheck(seed);
        result.stream.setReader((bytes) => check.push(bytes));
        await result.stream.write(payload(seed, size));
        result.stream.fin();
        const closed = await result.stream.close(30_000);
        return {
          i,
          received: check.received === size,
          mismatch: check.firstMismatch,
          code: closed.code,
        };
      }),
    );
    expect(outcomes).toEqual(
      Array.from({ length: 64 }, (_, i) => ({ i, received: true, mismatch: -1, code: 1000 })),
    );
    await expectClean(server, [destination]);
    await server.stop();
  },
  60_000,
);

row(
  "g5.direct.restart",
  "relay SIGTERM with live streams: 4004 each; SIGKILL: carrier loss; a restarted relay serves",
  async (context) => {
    const destination = await target(silent);
    const healthy = await target(echo);
    const destinations = [destination.destination(HOST), healthy.destination(HOST, 9001)];
    context.carrier("websocket");
    const codes: Record<string, number[]> = {};
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      const server = await launch({ destinations, limits: many });
      const streams = await Promise.all(
        Array.from({ length: 4 }, async () => {
          const result = await open(server, { host: HOST, port: 9000 });
          if (!result.ok) throw new Error(JSON.stringify(result));
          return result.stream;
        }),
      );
      const status = await server.stop(signal);
      codes[signal] = await Promise.all(streams.map(async (stream) => (await stream.close()).code));
      expect(signal === "SIGTERM" ? status.code : status.signal).toBe(
        signal === "SIGTERM" ? 0 : "SIGKILL",
      );
      const next = await launch({ destinations, limits: many });
      const result = await open(next, { host: HOST, port: 9001 });
      expect(result.ok).toBe(true);
      if (result.ok) {
        result.stream.fin();
        expect((await result.stream.close()).code).toBe(1000);
      }
      await expectClean(next);
      await next.stop();
    }
    expect(codes).toEqual({ SIGTERM: [4004, 4004, 4004, 4004], SIGKILL: [1006, 1006, 1006, 1006] });
    await destination.settled(8);
  },
);

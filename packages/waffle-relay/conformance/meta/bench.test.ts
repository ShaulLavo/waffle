// The bench measures payload transfer only. With every sender holding its FIN back for two seconds
// after its last byte, the interval's boundary must fall before the first FIN a receiver saw, by
// most of the delay. Asserting the boundary against the observed FIN, not a duration, sets no
// throughput floor on a slow host.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { benchDigest, FRAME } from "../bench/stream.ts";
import { PROFILE } from "../support/rows.ts";

const bench = join(import.meta.dir, "../bench/run.ts");
const DELAY_MS = 2000;

test("a bench upload spends partial credit without changing its stamped payload", async () => {
  const partial = FRAME - 3127;
  const seed = 42;
  const length = 2 * FRAME;
  const sizes: number[] = [];
  const digest = createHash("sha256");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, server) =>
      server.upgrade(request) ? undefined : new Response(null, { status: 400 }),
    websocket: {
      message(socket, message) {
        if (typeof message === "string") {
          socket.send(JSON.stringify({ ok: true, window: FRAME }));
          return;
        }
        if (message[0] === 1) {
          socket.close(1000);
          return;
        }
        sizes.push(message.length - 1);
        digest.update(message.subarray(1));
        const credit = Uint8Array.of(2, 0, 0, 0, 0);
        new DataView(credit.buffer).setUint32(1, sizes.length === 1 ? partial : FRAME - partial);
        socket.send(credit);
      },
    },
  });
  const endpoint = join(import.meta.dir, "../bench/endpoint.ts");
  const child = Bun.spawn(["bun", endpoint, "client", "up", String(seed), String(length)], {
    env: {
      ...process.env,
      BENCH_URL: `ws://127.0.0.1:${server.port}`,
      BENCH_ORIGIN: "https://bench.test",
      BENCH_TOKEN: "fixture",
      BENCH_HOST: "fixture.test",
      BENCH_PORT: "9000",
      BENCH_WINDOW: String(FRAME),
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    signal: AbortSignal.timeout(10_000),
  });
  try {
    child.stdin.write(`go ${process.pid}\n`);
    child.stdin.end();
    const stdout = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(stdout).toContain('{"event":"done","closeCode":1000}');
    expect(sizes).toEqual([FRAME, partial, FRAME - partial]);
    expect(digest.digest("hex")).toBe(benchDigest(seed, length));
  } finally {
    child.kill();
    await child.exited;
    await server.stop(true);
  }
}, 15_000);

// A live bench run: qualification only (test:conformance:qualification), not hosted CI.
test.skipIf(PROFILE !== "qualification")(
  "a delayed FIN stays outside the measured interval",
  () => {
    const started = performance.now();
    const run = spawnSync("bun", [bench, "--scenarios", "up1,down1", "--gib", "0.0625"], {
      env: { ...process.env, BENCH_FIN_DELAY_MS: String(DELAY_MS) },
      encoding: "utf8",
      timeout: 120_000,
    });
    // The control is in force: each scenario waited out its delay.
    expect(performance.now() - started).toBeGreaterThanOrEqual(2 * DELAY_MS);
    const report = JSON.parse(run.stdout) as {
      rejected?: string;
      rows: {
        scenario: string;
        seconds: number;
        serverCores: number;
        boundary: { lastByteMs: number; firstFinMs: number };
      }[];
    };
    expect(report.rejected).toBeUndefined();
    expect(report.rows.map((row) => row.scenario)).toEqual(["up1", "down1"]);
    for (const row of report.rows) {
      expect(row.boundary.lastByteMs).toBeCloseTo(row.seconds * 1000, 6);
      expect(row.boundary.firstFinMs - row.boundary.lastByteMs).toBeGreaterThan(DELAY_MS * 0.75);
      expect(Number.isFinite(row.serverCores)).toBe(true);
    }
  },
  150_000,
);

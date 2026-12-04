// The bench client sends under whatever credit it holds. A receiver may hold back credit below a
// quarter of its window (docs/reference.md, TCP protocol v1), and the native relay credits target
// writes as they complete, so with a 64 KiB window the client can hold less than one whole frame
// of credit while the relay waits for more data before crediting the rest. A client that waits for
// a whole frame of credit then never sends again. This stub relay credits like that: each DATA
// message reaches its "target" in 20,000-byte writes, and credit is sent only once a quarter
// window is pending, so 5,536 bytes of every 64 KiB frame stay uncredited until more data arrives.
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { benchDigest } from "../bench/stream.ts";

const WINDOW = 65536;
const WRITE = 20_000;
const LENGTH = 4 * 2 ** 20;
const SEED = 7;

test("an upload completes when credit arrives in pieces smaller than a frame", async () => {
  const hash = createHash("sha256");
  let received = 0;
  const server = Bun.serve<{ pending: number }>({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, server) =>
      server.upgrade(request, { data: { pending: 0 } })
        ? undefined
        : new Response(null, { status: 400 }),
    websocket: {
      message(ws, message) {
        if (typeof message === "string") {
          ws.send(JSON.stringify({ ok: true, window: WINDOW }));
          return;
        }
        const bytes = new Uint8Array(message);
        const data = ws.data;
        if (bytes[0] === 1) {
          if (data.pending) ws.send(credit(data.pending));
          data.pending = 0;
          ws.send(Uint8Array.of(1));
          ws.close(1000);
          return;
        }
        hash.update(bytes.subarray(1));
        received += bytes.length - 1;
        for (let written = 1; written < bytes.length; written += WRITE) {
          data.pending += Math.min(WRITE, bytes.length - written);
          if (data.pending < WINDOW / 4) continue;
          ws.send(credit(data.pending));
          data.pending = 0;
        }
      },
    },
  });
  const client = spawn(
    "bun",
    [join(import.meta.dir, "../bench/endpoint.ts"), "client", "up", String(SEED), String(LENGTH)],
    {
      env: {
        ...process.env,
        BENCH_URL: `ws://127.0.0.1:${server.port}/v1/tcp`,
        BENCH_ORIGIN: "http://127.0.0.1:1",
        BENCH_TOKEN: "stub",
        BENCH_HOST: "stub.test",
        BENCH_PORT: "9000",
        BENCH_WINDOW: String(WINDOW),
      },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  try {
    const events: Record<string, unknown>[] = [];
    const done = new Promise<Record<string, unknown>>((resolve, reject) => {
      createInterface({ input: client.stdout! }).on("line", (line) => {
        const event = JSON.parse(line) as Record<string, unknown>;
        events.push(event);
        if (event.event === "ready") client.stdin!.write(`go ${process.pid}\n`);
        if (event.event === "done") resolve(event);
        if (event.event === "error") reject(new Error(String(event.error)));
      });
      client.once("exit", (code) =>
        reject(
          new Error(`client exited ${code} after ${JSON.stringify(events.map((e) => e.event))}`),
        ),
      );
    });
    const result = await done;
    expect(result.closeCode).toBe(1000);
    expect(received).toBe(LENGTH);
    expect(hash.digest("hex")).toBe(benchDigest(SEED, LENGTH));
  } finally {
    client.kill("SIGKILL");
    await server.stop(true);
  }
}, 30_000);

function credit(bytes: number): Uint8Array {
  const frame = new Uint8Array(5);
  frame[0] = 2;
  new DataView(frame.buffer).setUint32(1, bytes);
  return frame;
}

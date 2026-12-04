// The published browser client (`createRelayConnect` from src/tcp-client.ts, bundled for the
// browser) against the server under test, in headless Chromium or Firefox. These rows keep the coverage the
// old WebTransport fixture gave the shipped client, on each forced carrier: echo with half-close,
// a paused reader and a backpressured writer across many windows, both slow half-close orders,
// and rediscovery across real certificate rotations.
import { afterAll, expect } from "bun:test";
import { closeCodes } from "../contract.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { launch, scratchRoot, type RunningServer, type ServerSpec } from "../launcher.ts";
import { createHash } from "node:crypto";
import { newSeed, payload, payloadDigest } from "../support/payload.ts";
import { expectClean, onTeardown, row } from "../support/rows.ts";
import { echo, paused, push, slowHalfClose, target } from "../support/targets.ts";
import { mint } from "../support/token.ts";
import { serverRole } from "../support/role.ts";
import type { Page } from "playwright";
import { closeBrowser, wtPage } from "../support/webtransport.ts";

const HOST = "relay.conformance.test";
const ROTATIONS = 3;

afterAll(async () => {
  await closeBrowser();
});

/** A page serving the client bundle at /client.js, and a server that allows the page. */
async function setup(spec: Omit<ServerSpec, "origins">) {
  const scratch = mkdtempSync(join(scratchRoot(), "relay-client-"));
  onTeardown(async () => rmSync(scratch, { recursive: true, force: true }));
  const bundle = join(scratch, "client.js");
  execFileSync(
    "bun",
    [
      "build",
      resolve(import.meta.dirname, "../../src/tcp-client.ts"),
      "--target=browser",
      `--outfile=${bundle}`,
    ],
    { stdio: "pipe" },
  );
  const page = await wtPage({ files: { "/client.js": bundle } });
  const server = await launch({ ...spec, origins: [page.origin] });
  return { page, server, token: mint(server.secret) };
}

/** Discovery's certificate hash, read as an allowed origin. */
async function currentHash(server: RunningServer, token: string): Promise<string | undefined> {
  const response = await fetch(`${server.endpoint}v1/tcp/session`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, origin: server.origin },
  });
  if (response.status !== 200) return undefined;
  const body = (await response.json()) as {
    webtransport?: { certificateHashes: { value: string }[] };
  };
  return body.webtransport?.certificateHashes[0]?.value;
}

async function nextHash(server: RunningServer, token: string, previous: string): Promise<string> {
  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    const hash = await currentHash(server, token).catch(() => undefined);
    if (hash && hash !== previous) return hash;
    await Bun.sleep(100);
  }
  throw new Error("the certificate did not rotate within 15 s");
}

for (const carrier of ["webtransport", "websocket"] as const)
  row(
    `g1.client.echo-${carrier}`,
    `published client forced to ${carrier}: three concurrent echoes with half-close`,
    async (context) => {
      const destination = await target(echo);
      const { page, server, token } = await setup({
        destinations: [destination.destination(HOST)],
        webtransport: carrier === "webtransport",
      });
      context.carrier(carrier);
      const result = await page.page.evaluate(
        async ({ endpoint, token, host, carrier }) => {
          const path = "/client.js";
          const { createRelayConnect } = await import(path);
          const relay = createRelayConnect({
            endpoint,
            getToken: () => token,
            carriers: [carrier],
            windowBytes: 16384,
          });
          try {
            const connections = await Promise.all(
              [0, 1, 2].map(() =>
                relay.connect({ host, port: 9000 }, new AbortController().signal),
              ),
            );
            const echoes = await Promise.all(
              connections.map(async (stream: any, index: number) => {
                const writer = stream.writable.getWriter();
                const reader = stream.readable.getReader();
                await writer.write(new TextEncoder().encode(`hello-${index}`));
                await writer.close();
                const chunks: number[] = [];
                for (;;) {
                  const next = await reader.read();
                  if (next.done) break;
                  chunks.push(...next.value);
                }
                return new TextDecoder().decode(new Uint8Array(chunks));
              }),
            );
            return { carrier: relay.carrier, echoes };
          } finally {
            await relay.close();
          }
        },
        { endpoint: server.endpoint, token, host: HOST, carrier },
      );
      expect(result).toEqual({ carrier, echoes: ["hello-0", "hello-1", "hello-2"] });
      await expectClean(server, [destination]);
      expect(destination.accepted.map((entry) => ({ bytes: entry.bytes, eof: entry.eof }))).toEqual(
        [0, 1, 2].map(() => ({ bytes: 7, eof: true })),
      );
      await server.stop();
    },
  );

if (serverRole().server === "native")
  row(
    "g1.client.reconnect-after-idle",
    "published client negotiates WebTransport again on its next connect after session idle",
    async (context) => {
      const destination = await target(echo);
      const { page, server, token } = await setup({
        destinations: [destination.destination(HOST)],
        limits: { idleTimeoutMs: 0 },
        webtransport: { sessionIdleTimeoutMs: 2_000 },
      });
      context.carrier("webtransport");
      const proof = await page.page.evaluate(
        async ({ endpoint, token, host }) => {
          const path = "/client.js";
          const { createRelayConnect }: typeof import("../../src/tcp-client.ts") = await import(
            path
          );
          const sessions: WebTransport[] = [];
          const relay = createRelayConnect({
            endpoint,
            getToken: () => token,
            webTransport: (url, options) => {
              const transport = new WebTransport(url, {
                serverCertificateHashes: options.serverCertificateHashes?.slice(),
              });
              sessions.push(transport);
              return transport;
            },
          });
          const exchange = async (message: string) => {
            const stream = await relay.connect({ host, port: 9000 }, new AbortController().signal);
            const writer = stream.writable.getWriter();
            await writer.write(new TextEncoder().encode(message));
            await writer.close();
            const reply = await new Response(stream.readable).text();
            return { carrier: relay.carrier, reply };
          };
          try {
            const before = await exchange("before idle");
            const first = sessions[0];
            if (!first) throw new Error("the first connect made no WebTransport session");
            const closed = await first.closed;
            const after = await exchange("after idle");
            return { before, closed, after, sessions: sessions.length };
          } finally {
            await relay.close();
          }
        },
        { endpoint: server.endpoint, token, host: HOST },
      );
      expect(proof).toEqual({
        before: { carrier: "webtransport", reply: "before idle" },
        closed: { closeCode: closeCodes.idle.webtransport, reason: "session-idle" },
        after: { carrier: "webtransport", reply: "after idle" },
        sessions: 2,
      });
      await expectClean(server, [destination]);
      await server.stop();
    },
  );

/** The published client's flow counters the credit rows read (src/tcp-protocol.ts). */
interface Counters {
  readonly payloadReceived: number;
  readonly consumerReleased: number;
  readonly creditHandedToCarrier: number;
  readonly payloadHandedToCarrier: number;
  readonly creditApplied: number;
  readonly sendOutstandingBytes: number;
}

/** Waits in the page until `predicate` holds over the flow's counters; returns them. */
async function untilCounters(page: Page, predicate: string, ms = 10_000): Promise<Counters> {
  return page.evaluate(
    async ([predicate, ms]) => {
      const test = new Function("c", `return ${predicate}`);
      const flow = (window as any).flow;
      const end = performance.now() + ms;
      while (!test(flow.stream.counters)) {
        if (performance.now() > end)
          throw new Error(`${predicate} not reached: ${JSON.stringify(flow.stream.counters)}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return { ...flow.stream.counters };
    },
    [predicate, ms] as const,
  );
}

const CLIENT_WINDOW = 16384;

for (const carrier of ["webtransport", "websocket"] as const)
  row(
    `g6.client.paused-reader-${carrier}`,
    `published client forced to ${carrier}: an unread stream holds one client window, credit follows reads`,
    async (context) => {
      // 64 client windows. The client returns credit for bytes its consumer read, never for bytes
      // that merely arrived: while nobody reads, the relay may send one window and no more.
      const size = 64 * CLIENT_WINDOW;
      const seed = newSeed();
      const destination = await target(push(seed, size));
      const { page, server, token } = await setup({
        destinations: [destination.destination(HOST)],
        webtransport: carrier === "webtransport",
      });
      context.carrier(carrier);
      await page.page.evaluate(
        async ({ endpoint, token, host, carrier, window: windowBytes }) => {
          const path = "/client.js";
          const { createRelayConnect } = await import(path);
          const relay = createRelayConnect({
            endpoint,
            getToken: () => token,
            carriers: [carrier],
            windowBytes,
          });
          const stream = await relay.connect({ host, port: 9000 }, new AbortController().signal);
          await stream.writable.getWriter().close();
          (window as any).flow = { relay, stream, reader: stream.readable.getReader() };
        },
        { endpoint: server.endpoint, token, host: HOST, carrier, window: CLIENT_WINDOW },
      );
      onTeardown(() => page.page.evaluate(() => (window as any).flow?.relay.close()));
      await untilCounters(page.page, `c.payloadReceived >= ${CLIENT_WINDOW}`);
      // Give a relay that wrongly got credit time to send more than the window.
      await Bun.sleep(500);
      const held = await untilCounters(page.page, "true");
      context.evidence("whilePaused", held);
      expect(held).toMatchObject({
        payloadReceived: CLIENT_WINDOW,
        consumerReleased: 0,
        creditHandedToCarrier: 0,
      });
      const read = await page.page.evaluate(async (seed) => {
        const flow = (window as any).flow;
        const fill = (window as any).fillPayload;
        let bytes = 0;
        let mismatch = -1;
        for (;;) {
          const next = await flow.reader.read();
          if (next.done) break;
          const expected = fill(seed, bytes, new Uint8Array(next.value.length));
          if (mismatch < 0) {
            const at = next.value.findIndex((byte: number, i: number) => byte !== expected[i]);
            if (at >= 0) mismatch = bytes + at;
          }
          bytes += next.value.length;
        }
        const counters = { ...flow.stream.counters };
        await flow.relay.close();
        return { bytes, mismatch, counters };
      }, seed);
      context.evidence("afterRead", read.counters);
      expect({ bytes: read.bytes, mismatch: read.mismatch }).toEqual({ bytes: size, mismatch: -1 });
      expect(read.counters.payloadReceived).toBe(size);
      expect(read.counters.consumerReleased).toBe(size);
      expect(read.counters.creditHandedToCarrier).toBeLessThanOrEqual(size);
      await expectClean(server, [destination]);
      expect(destination.accepted[0]!.written).toBe(size);
      await server.stop();
    },
    60_000,
  );

for (const carrier of ["webtransport", "websocket"] as const)
  row(
    `g6.client.backpressured-writer-${carrier}`,
    `published client forced to ${carrier}: a writer facing a paused target stops at the relay's window, then delivers every byte`,
    async (context) => {
      // 512 server windows: more than the window plus loopback socket buffers, so the upload
      // cannot finish while the target is paused.
      const serverWindow = 65536;
      const size = 512 * serverWindow;
      const seed = newSeed();
      const hold = paused();
      const destination = await target(hold);
      const { page, server, token } = await setup({
        destinations: [destination.destination(HOST)],
        limits: { windowBytes: serverWindow },
        webtransport: carrier === "webtransport",
      });
      context.carrier(carrier);
      await page.page.evaluate(
        async ({ endpoint, token, host, carrier, seed, size }) => {
          const path = "/client.js";
          const { createRelayConnect } = await import(path);
          const relay = createRelayConnect({
            endpoint,
            getToken: () => token,
            carriers: [carrier],
            windowBytes: 16384,
          });
          const stream = await relay.connect({ host, port: 9000 }, new AbortController().signal);
          const flow: any = { relay, stream, settled: false };
          const writer = stream.writable.getWriter();
          const fill = (window as any).fillPayload;
          flow.write = (async () => {
            for (let offset = 0; offset < size; offset += 65536)
              await writer.write(
                fill(seed, offset, new Uint8Array(Math.min(65536, size - offset))),
              );
            await writer.close();
            flow.settled = true;
          })();
          flow.write.catch(() => {});
          flow.drained = (async () => {
            const reader = stream.readable.getReader();
            while (!(await reader.read()).done);
          })();
          flow.drained.catch(() => {});
          (window as any).flow = flow;
        },
        { endpoint: server.endpoint, token, host: HOST, carrier, seed, size },
      );
      onTeardown(() => page.page.evaluate(() => (window as any).flow?.relay.close()));
      await untilCounters(page.page, `c.payloadHandedToCarrier >= ${serverWindow}`);
      await Bun.sleep(500);
      const held = await untilCounters(page.page, "true");
      const settled = await page.page.evaluate(() => (window as any).flow.settled);
      const queued = (await server.diagnostics()).flows.reduce(
        (sum, flow) => sum + flow.toTargetBytes,
        0,
      );
      context.evidence("whilePaused", { ...held, settled, serverQueued: queued });
      expect(settled).toBe(false);
      expect(held.payloadHandedToCarrier - held.creditApplied).toBeLessThanOrEqual(serverWindow);
      expect(held.payloadHandedToCarrier).toBeLessThan(size);
      expect(queued).toBeLessThanOrEqual(serverWindow);
      hold.resume();
      const done = await page.page.evaluate(async () => {
        const flow = (window as any).flow;
        await flow.write;
        await flow.drained;
        const counters = { ...flow.stream.counters };
        await flow.relay.close();
        return counters;
      });
      context.evidence("afterResume", done);
      expect(done.payloadHandedToCarrier).toBe(size);
      expect(done.sendOutstandingBytes).toBe(0);
      await expectClean(server, [destination]);
      expect(destination.accepted.map((entry) => [entry.bytes, entry.eof, entry.digest])).toEqual([
        [size, true, payloadDigest(seed, size)],
      ]);
      await server.stop();
    },
    90_000,
  );

const SLOW_MS = 5500;
const SLOW_BYTES = 131072;

for (const carrier of ["webtransport", "websocket"] as const)
  row(
    `g1.client.slow-half-close-${carrier}`,
    `published client forced to ${carrier}: both slow half-close orders deliver every byte and drain credit`,
    async (context) => {
      const down = newSeed();
      const up = newSeed();
      const destination = await target(slowHalfClose(SLOW_MS, down, SLOW_BYTES));
      const { page, server, token } = await setup({
        destinations: [destination.destination(HOST)],
        webtransport: carrier === "webtransport",
      });
      context.carrier(carrier);
      const results = await page.page.evaluate(
        async ({ endpoint, token, host, carrier, down, up, ms, length }) => {
          const path = "/client.js";
          const { createRelayConnect } = await import(path);
          const fill = (window as any).fillPayload;
          const delay = (wait: number) => new Promise((resolve) => setTimeout(resolve, wait));
          /** The first offset where `bytes`, received at `offset`, differ from trial `seed`. */
          const mismatchAt = (seed: number, offset: number, bytes: Uint8Array) => {
            const expected = fill(seed, offset, new Uint8Array(bytes.length));
            const at = bytes.findIndex((byte, i) => byte !== expected[i]);
            return at < 0 ? -1 : offset + at;
          };
          const run = async (order: "upload-first" | "download-first") => {
            const relay = createRelayConnect({
              endpoint,
              getToken: () => token,
              carriers: [carrier],
              windowBytes: 16384,
            });
            try {
              const stream = await relay.connect(
                { host, port: 9000 },
                new AbortController().signal,
              );
              const writer = stream.writable.getWriter();
              const reader = stream.readable.getReader();
              const started = performance.now();
              const request = order === "upload-first" ? "SLOWDOWN" : "SLOWUP";
              await writer.write(new TextEncoder().encode(request));
              if (order === "upload-first") await writer.close();
              const chunks: number[] = [];
              let mismatch = -1;
              for (;;) {
                const next = await reader.read();
                if (next.done) break;
                if (order === "upload-first" && mismatch < 0)
                  mismatch = mismatchAt(down, chunks.length, next.value);
                for (const byte of next.value) chunks.push(byte);
              }
              if (order === "download-first") {
                await delay(ms);
                await writer.write(fill(up, 0, new Uint8Array(length)));
                await writer.close();
              }
              const end = performance.now() + 4000;
              while (stream.counters.sendOutstandingBytes && performance.now() < end)
                await delay(5);
              return {
                order,
                bytes: chunks.length,
                text:
                  order === "download-first"
                    ? new TextDecoder().decode(Uint8Array.from(chunks))
                    : "",
                mismatch,
                elapsedMs: performance.now() - started,
                counters: { ...stream.counters },
              };
            } finally {
              await relay.close();
            }
          };
          return Promise.all([run("upload-first"), run("download-first")]);
        },
        {
          endpoint: server.endpoint,
          token,
          host: HOST,
          carrier,
          down,
          up,
          ms: SLOW_MS,
          length: SLOW_BYTES,
        },
      );
      context.evidence("orders", results);
      const [first, second] = results;
      expect(first).toMatchObject({ order: "upload-first", bytes: SLOW_BYTES, mismatch: -1 });
      expect(second).toMatchObject({ order: "download-first", bytes: 10, text: "target-fin" });
      for (const result of results) {
        expect(result.elapsedMs).toBeGreaterThan(SLOW_MS - 500);
        expect(result.counters.sendOutstandingBytes).toBe(0);
        expect(result.counters.consumerReleased).toBe(result.counters.payloadReceived);
      }
      await expectClean(server, [destination]);
      const upload = createHash("sha256")
        .update("SLOWUP")
        .update(payload(up, SLOW_BYTES))
        .digest("hex");
      expect(
        destination.accepted
          .map((entry) => [entry.bytes, entry.eof, entry.digest])
          .toSorted((a, b) => Number(a[0]) - Number(b[0])),
      ).toEqual([
        [8, true, createHash("sha256").update("SLOWDOWN").digest("hex")],
        [6 + SLOW_BYTES, true, upload],
      ]);
      await server.stop();
    },
    60_000,
  );

row(
  "g3.client.rediscovery",
  "published client across three certificate rotations: live stream per divergence, readiness gap, new sessions rediscover, old pin refused, WebSocket survives",
  async (context) => {
    const destination = await target(echo);
    const { page, server, token } = await setup({
      destinations: [destination.destination(HOST)],
      webtransport: { rotationMs: 2500 },
    });
    context.carrier("webtransport");
    context.carrier("websocket");
    await page.page.evaluate(
      async ({ endpoint, token, host }) => {
        // Every WebTransport session the page creates, with the hash it pins (base64url), so a
        // row can prove which session a connect used.
        const Native = window.WebTransport;
        const sessions: string[][] = [];
        const encode = (value: BufferSource) => {
          const bytes = ArrayBuffer.isView(value)
            ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
            : new Uint8Array(value);
          return btoa(String.fromCharCode(...bytes))
            .replace(/\+/g, "-")
            .replace(/\//g, "_")
            .replace(/=+$/, "");
        };
        window.WebTransport = class extends Native {
          constructor(url: string | URL, init?: WebTransportOptions) {
            super(url, init);
            sessions.push((init?.serverCertificateHashes ?? []).map((hash) => encode(hash.value!)));
          }
        };
        const path = "/client.js";
        const { createRelayConnect } = await import(path);
        const options = { endpoint, getToken: () => token };
        const wt = createRelayConnect({ ...options, carriers: ["webtransport"] });
        const ws = createRelayConnect({ ...options, carriers: ["websocket"] });
        const held = await ws.connect({ host, port: 9000 }, new AbortController().signal);
        // A published WebTransport stream open before the first swap, proven live.
        const live = await wt.connect({ host, port: 9000 }, new AbortController().signal);
        const liveWriter = live.writable.getWriter();
        const liveReader = live.readable.getReader();
        await liveWriter.write(new TextEncoder().encode("before"));
        const before = new TextDecoder().decode((await liveReader.read()).value);
        if (before !== "before") throw new Error(`live stream echoed ${before}`);
        (window as any).client = {
          wt,
          ws,
          host,
          writer: held.writable.getWriter(),
          reader: held.readable.getReader(),
          liveWriter,
          liveReader,
          sessions,
          // A separate published connector, for a server whose held session survives the swap.
          connector: () => createRelayConnect({ ...options, carriers: ["webtransport"] }),
        };
      },
      { endpoint: server.endpoint, token, host: HOST },
    );
    onTeardown(() =>
      page.page.evaluate(async () => {
        const state = (window as any).client;
        await Promise.allSettled([state?.wt.close(), state?.ws.close()]);
      }),
    );
    let previous = await currentHash(server, token);
    if (!previous) throw new Error("discovery advertised no certificate");
    const cycles: unknown[] = [];
    let liveEnded = false;
    for (let cycle = 0; cycle < ROTATIONS; cycle++) {
      const readiness = watchReadiness(server);
      const current = await nextHash(server, token, previous).finally(() => readiness.stop());
      const gap = await readiness.stop();
      // The stream opened before the first swap: its write and its read, each recorded apart.
      const live: { write: string; read: string } = liveEnded
        ? { write: "ended", read: "ended" }
        : await liveStep(page.page);
      liveEnded ||= live.read !== "live";
      const proof = await page.page.evaluate(
        async ({ cycle, oldHash, url, separate }) => {
          const state = (window as any).client;
          await state.writer.write(new TextEncoder().encode(`websocket-survived-${cycle}`));
          const survived = new TextDecoder().decode((await state.reader.read()).value);
          // TypeScript: the held connector reconnects. Native: its held session survives and would
          // be reused, so a separate connector must make its own handshake.
          const connector = separate ? state.connector() : state.wt;
          const known = state.sessions.length;
          const fresh = await connector.connect(
            { host: state.host, port: 9000 },
            new AbortController().signal,
          );
          const newSessions = state.sessions.slice(known);
          const writer = fresh.writable.getWriter();
          const reader = fresh.readable.getReader();
          await writer.write(new TextEncoder().encode("new-certificate"));
          await writer.close();
          const bytes: number[] = [];
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            bytes.push(...next.value);
          }
          const decode = (value: string) =>
            Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
              c.charCodeAt(0),
            );
          const old = new WebTransport(url, {
            serverCertificateHashes: [{ algorithm: "sha-256", value: decode(oldHash) }],
          });
          old.closed.catch(() => {});
          const oldAccepted = await old.ready.then(
            () => true,
            () => false,
          );
          old.close();
          const carrier = connector.carrier;
          if (separate) await connector.close();
          return {
            survived,
            carrier,
            freshEcho: new TextDecoder().decode(new Uint8Array(bytes)),
            newSessions,
            oldAccepted,
          };
        },
        {
          cycle,
          oldHash: previous,
          url: await wtUrl(server, token),
          separate: !context.divergence,
        },
      );
      cycles.push({ cycle: cycle + 1, ...proof, live, readyz: gap });
      if (context.divergence) {
        // Recorded TypeScript result: the swap resets the live stream, whose next read fails with
        // ECONNRESET on the first cycle, and /readyz answers 503 while the listener recycles.
        if (cycle === 0) expect(live.read).toBe("error:ECONNRESET");
        else expect(live).toEqual({ write: "ended", read: "ended" });
        expect(gap.unavailable).toBeGreaterThan(0);
      } else {
        expect(live).toEqual({ write: "ok", read: "live" });
      }
      // The fresh stream came from exactly one new session, pinned to the newly discovered hash.
      expect(proof).toEqual({
        survived: `websocket-survived-${cycle}`,
        carrier: "webtransport",
        freshEcho: "new-certificate",
        newSessions: [[current.replace(/=+$/, "")]],
        oldAccepted: false,
      });
      previous = current;
    }
    context.evidence("cycles", cycles);
    await page.page.evaluate(async (liveEnded) => {
      const state = (window as any).client;
      await state.writer.close();
      while (!(await state.reader.read()).done);
      if (!liveEnded) {
        await state.liveWriter.close();
        while (!(await state.liveReader.read()).done);
      }
      await state.wt.close();
      await state.ws.close();
    }, liveEnded);
    await page.closeSessions();
    await expectClean(server, [destination], 15_000);
    await server.stop();
  },
  60_000,
);

/** Writes to the stream held across the swaps, then reads it; each outcome recorded apart. */
function liveStep(page: Page): Promise<{ write: string; read: string }> {
  return page.evaluate(async () => {
    const state = (window as any).client;
    const message = (error: unknown) =>
      `error:${error instanceof Error ? error.message : String(error)}`;
    let write = "ok";
    try {
      await state.liveWriter.write(new TextEncoder().encode("live"));
    } catch (error) {
      write = message(error);
    }
    try {
      const next = await state.liveReader.read();
      return { write, read: next.done ? "eof" : new TextDecoder().decode(next.value) };
    } catch (error) {
      return { write, read: message(error) };
    }
  });
}

/**
 * Polls /readyz with four overlapping requests until stopped, so a recycle gap of a few
 * milliseconds is sampled; counts the 503 answers.
 */
function watchReadiness(server: RunningServer) {
  let running = true;
  const counts = { requests: 0, unavailable: 0 };
  const poll = async () => {
    while (running) {
      const response = await fetch(`${server.endpoint}readyz`).catch(() => undefined);
      await response?.arrayBuffer();
      counts.requests++;
      if (response?.status === 503) counts.unavailable++;
    }
  };
  const pollers = [poll(), poll(), poll(), poll()];
  let stopped: Promise<typeof counts> | undefined;
  return {
    stop() {
      running = false;
      stopped ??= Promise.all(pollers).then(() => counts);
      return stopped;
    },
  };
}

async function wtUrl(server: RunningServer, token: string): Promise<string> {
  const response = await fetch(`${server.endpoint}v1/tcp/session`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, origin: server.origin },
  });
  const body = (await response.json()) as { webtransport: { url: string } };
  return body.webtransport.url;
}

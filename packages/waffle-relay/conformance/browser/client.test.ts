// The published browser client (`createRelayConnect` from src/tcp-client.ts, bundled for the
// browser) against the server under test, in headless Chromium. These rows keep the coverage the
// old WebTransport fixture gave the shipped client: echo with half-close on each forced carrier,
// and rediscovery across real certificate rotations.
import { afterAll, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { launch, scratchRoot, type RunningServer, type ServerSpec } from "../launcher.ts";
import { expectClean, onTeardown, row } from "../support/rows.ts";
import { echo, target } from "../support/targets.ts";
import { mint } from "../support/token.ts";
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
      // The stream opened before the first swap: still echoing, or ended with the reset message.
      const live: string = liveEnded
        ? "ended"
        : await page.page.evaluate(async (): Promise<string> => {
            const state = (window as any).client;
            try {
              await state.liveWriter.write(new TextEncoder().encode("live"));
              return new TextDecoder().decode((await state.liveReader.read()).value);
            } catch (error) {
              return `error:${error instanceof Error ? error.message : String(error)}`;
            }
          });
      liveEnded ||= live.startsWith("error:");
      const proof = await page.page.evaluate(
        async ({ cycle, oldHash, url }) => {
          const state = (window as any).client;
          await state.writer.write(new TextEncoder().encode(`websocket-survived-${cycle}`));
          const survived = new TextDecoder().decode((await state.reader.read()).value);
          const fresh = await state.wt.connect(
            { host: state.host, port: 9000 },
            new AbortController().signal,
          );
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
          return {
            survived,
            carrier: state.wt.carrier,
            freshEcho: new TextDecoder().decode(new Uint8Array(bytes)),
            oldAccepted,
          };
        },
        { cycle, oldHash: previous, url: await wtUrl(server, token) },
      );
      cycles.push({ cycle: cycle + 1, ...proof, live, readyz: gap });
      if (context.divergence) {
        // Recorded TypeScript result: the swap resets the live stream on the first cycle, and
        // /readyz answers 503 while the listener recycles, on every cycle.
        expect(live).toBe(cycle === 0 ? "error:ECONNRESET" : "ended");
        expect(gap.unavailable).toBeGreaterThan(0);
      } else {
        expect(live).toBe("live");
      }
      expect(proof).toEqual({
        survived: `websocket-survived-${cycle}`,
        carrier: "webtransport",
        freshEcho: "new-certificate",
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

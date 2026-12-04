// WebTransport rows in a headless browser: Chromium, or Firefox with RELAY_ENGINE=firefox. Each row
// forces the WebTransport carrier by speaking it directly; nothing here can fall back to WebSocket.
// Needs the Playwright engine and, for the TypeScript server, the native addon prebuild
// (`bun scripts/prepare-native.ts`).
import { afterAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { closeCodes } from "../contract.ts";
import { join } from "node:path";
import { launch, scratchRoot, type RunningServer, type ServerSpec } from "../launcher.ts";
import { expectClean, onTeardown, row, type RowContext } from "../support/rows.ts";
import { newSeed, payloadDigest } from "../support/payload.ts";
import { mint } from "../support/token.ts";
import { serverRole } from "../support/role.ts";
import {
  digestAfterFin,
  echo,
  paused,
  push,
  refusedPort,
  resetAfterFirstByte,
  silent,
  sink,
  stalledAccept,
  target,
  type Target,
} from "../support/targets.ts";
import {
  closeBrowser,
  engine,
  readNetLog,
  wtPage,
  type WtOpen,
  type WtPage,
} from "../support/webtransport.ts";
import { open as openWebSocket } from "../support/websocket.ts";

const HOST = "relay.conformance.test";
afterAll(async () => {
  await closeBrowser();
});

async function setup(
  spec: Omit<ServerSpec, "origins" | "webtransport">,
  webtransport: ServerSpec["webtransport"] = true,
) {
  const page = await ownedPage();
  const server = await launch({ ...spec, origins: [page.origin], webtransport });
  expect(server.ready.webtransport).toBeTruthy();
  return { page, server, token: mint(server.secret) };
}

/**
 * Firefox 157 (the Playwright pin) rejects a read or write on a reset or stopped WebTransport stream
 * with a generic "Error in input stream" that carries no application code. Under Firefox the rows
 * assert that the server ended the stream without a graceful close, and keep the exact code for
 * Chromium.
 */
const codesHidden = engine === "firefox";

/**
 * Firefox 157 ends a closed page's WebTransport streams with a bare transport FIN, and keeps the
 * session and its QUIC connection open, answering keep-alives, until the browser exits, even after
 * the browser context is closed. Chromium stops answering with the page, so the relay ends its
 * streams and session at the QUIC idle timeout. The native relay reclaims Firefox's session
 * after its last stream closes.
 */
const sessionOutlivesPage = engine === "firefox";

/** A stream end that is the server's reset with `code`. */
function expectReset(end: string | null, code: number) {
  if (!codesHidden) return expect(end).toBe(`reset:${code}`);
  expect(end ?? "open").toMatch(new RegExp(`^(reset:${code}|error:.+)$`));
}

/** An open the server reset with `code` before any reply. */
function expectResetOpen(result: WtOpen, code: number) {
  if (!codesHidden) {
    expect(result).toMatchObject({ ok: false, code: "reset", error: String(code) });
    return;
  }
  expect(result.ok).toBe(false);
  // Without the code, a reset read and a write failed by the server's stop both stand for it.
  expect(["reset", "write"]).toContain(result.code ?? "missing");
  if (result.code === "reset") expect(["null", String(code)]).toContain(result.error ?? "missing");
}

/** A page the row owns: closed by the row's teardown, before the harness counts what is left. */
function ownedPage(netLog?: string): Promise<WtPage> {
  return wtPage({ netLog });
}

/** Closes the page's sessions, then A3: the server holds no stream, session, lease or flow. */
async function clean(page: WtPage, server: RunningServer, targets: readonly Target[], ms?: number) {
  await page.closeSessions();
  return expectClean(server, targets, ms);
}

function stream(server: RunningServer, token: string, port = 9000) {
  return { endpoint: server.endpoint, token, host: HOST, port };
}

async function opened(page: WtPage, options: Parameters<WtPage["open"]>[0]): Promise<number> {
  const result = await page.open(options);
  if (!result.ok || result.id === undefined)
    throw new Error(`open failed: ${JSON.stringify(result)}`);
  return result.id;
}

async function closeLog(server: RunningServer) {
  await server.untilLog(
    (logs) => logs.some((entry) => entry.event === "close"),
    10_000,
    "close log",
  );
  return server.logs.find((entry) => entry.event === "close");
}

/** Node-side discovery as an allowed origin, for rows whose page must not discover for itself. */
async function discover(
  server: RunningServer,
  token: string,
  origin = server.origin,
): Promise<unknown> {
  const response = await fetch(`${server.endpoint}v1/tcp/session`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, origin },
  });
  expect(response.status).toBe(200);
  return response.json();
}

row(
  "g1.wt.upload-fin",
  "upload with FIN: target EOF with the trial's bytes and digest, graceful close",
  async (context) => {
    const destination = await target(sink);
    const { page, server, token } = await setup({ destinations: [destination.destination(HOST)] });
    context.carrier("webtransport");
    const seed = newSeed();
    const size = 8 * 1024 * 1024;
    const id = await opened(page, stream(server, token));
    await page.write(id, seed, size);
    await page.fin(id);
    await destination.settled(1, 20_000);
    const status = await page.until(id, "s.end", 20_000);
    const accepted = destination.accepted[0]!;
    expect({
      bytes: accepted.bytes,
      eof: accepted.eof,
      reset: accepted.reset,
      digest: accepted.digest,
      end: status.end,
    }).toEqual({
      bytes: size,
      eof: true,
      reset: false,
      digest: payloadDigest(seed, size),
      end: "graceful",
    });
    expect(await closeLog(server)).toMatchObject({
      reason: "fin",
      receivedBytes: size,
      carrier: "webtransport",
    });
    await clean(page, server, [destination]);
    await server.stop();
  },
  60_000,
);

row(
  "g1.wt.download-eof",
  "download to target EOF: every byte in order, peer FIN, graceful close",
  async (context) => {
    const seed = newSeed();
    const size = 8 * 1024 * 1024;
    const destination = await target(push(seed, size));
    const { page, server, token } = await setup({ destinations: [destination.destination(HOST)] });
    context.carrier("webtransport");
    const id = await opened(page, { ...stream(server, token), seed });
    await page.until(id, "s.peerFin", 30_000);
    await page.fin(id);
    const status = await page.until(id, "s.end", 10_000);
    expect({ received: status.received, mismatch: status.mismatch, end: status.end }).toEqual({
      received: size,
      mismatch: -1,
      end: "graceful",
    });
    expect(await closeLog(server)).toMatchObject({
      reason: "fin",
      sentBytes: size,
      carrier: "webtransport",
    });
    await clean(page, server, [destination]);
    await server.stop();
  },
  60_000,
);

row(
  "g1.wt.target-reset",
  "target reset: stream reset with application code 1, logged as target-reset",
  async (context) => {
    const destination = await target(resetAfterFirstByte);
    const { page, server, token } = await setup({ destinations: [destination.destination(HOST)] });
    context.carrier("webtransport");
    const id = await opened(page, stream(server, token));
    await page.writeText(id, "RESET");
    expectReset((await page.until(id, "s.end", 10_000)).end, 1);
    expect(await closeLog(server)).toMatchObject({
      reason: "target-reset",
      resetCode: 1,
      carrier: "webtransport",
    });
    await clean(page, server, [destination]);
    await server.stop();
  },
);

row(
  "g1.wt.idle-expiry",
  "configured idle expiry: stream reset with application code 2",
  async (context) => {
    const destination = await target(silent);
    const { page, server, token } = await setup({
      destinations: [destination.destination(HOST)],
      limits: { idleTimeoutMs: 300 },
    });
    context.carrier("webtransport");
    const id = await opened(page, stream(server, token));
    expectReset((await page.until(id, "s.end", 10_000)).end, 2);
    expect(await closeLog(server)).toMatchObject({
      reason: "idle-timeout",
      resetCode: 2,
      carrier: "webtransport",
    });
    await clean(page, server, [destination]);
    await server.stop();
  },
);

row(
  "g1.wt.drain-expiry",
  "both FINs with credit withheld: the drain deadline resets the stream as a relay limit",
  async (context) => {
    const destination = await target(digestAfterFin);
    const { page, server, token } = await setup({ destinations: [destination.destination(HOST)] });
    context.carrier("webtransport");
    // Manual credit: the target's digest reply is never credited, so the close cannot complete.
    const id = await opened(page, { ...stream(server, token), credit: "manual", text: true });
    await page.writeText(id, "abc");
    await page.fin(id);
    await page.until(id, "s.peerFin", 5000);
    const status = await page.until(id, "s.end", 15_000);
    context.evidence("end", status.end);
    const close = await closeLog(server);
    if (!context.divergence) {
      expectReset(status.end, 3);
      expect(close).toMatchObject({
        reason: "drain-expired",
        resetCode: 3,
        carrier: "webtransport",
      });
      await clean(page, server, [destination]);
      await server.stop();
      return;
    }
    // Recorded TypeScript result: the wire reset is code 1 (target reset), while the log names
    // carrier loss with reset code 3. As on WebSocket the admission may be left unreleased; record
    // which one this run saw.
    expectReset(status.end, 1);
    expect(close).toMatchObject({ reason: "carrier-loss", resetCode: 3, carrier: "webtransport" });
    await Bun.sleep(500);
    const leaked = (await server.diagnostics()).activeStreams !== 0;
    context.evidence("admissionLeaked", leaked);
    await destination.settled(1);
    await page.closeSessions();
    // The leaked admission leaves relay.close() with unsettled cleanup, so the graceful stop exits 1
    // exactly when it leaked. The stop still checks every port.
    await server.stop("SIGTERM", leaked ? { code: 1, signal: null } : undefined);
  },
  30_000,
);

row(
  "g1.wt.limit",
  "a stream over the connection limit is reset with application code 3; the admitted one is untouched",
  async (context) => {
    const destination = await target(echo);
    const { page, server, token } = await setup({
      destinations: [destination.destination(HOST)],
      limits: { maxConnections: 1 },
    });
    context.carrier("webtransport");
    const first = await opened(page, { ...stream(server, token), session: "shared", text: true });
    // Reset on arrival: the reset can beat the header write out of the browser.
    const excess = await page.open({
      ...stream(server, token),
      session: "shared",
      resetOnWriteFailure: true,
    });
    expectResetOpen(excess, 3);
    await page.writeText(first, "still-open");
    expect((await page.until(first, "s.text === 'still-open'", 10_000)).text).toBe("still-open");
    await page.fin(first);
    expect((await page.until(first, "s.end", 10_000)).end).toBe("graceful");
    await destination.settled(1);
    expect(destination.accepted).toHaveLength(1);
    await clean(page, server, [destination]);
    await server.stop();
  },
);

row(
  "g1.wt.sigterm",
  "SIGTERM: every live stream reset with application code 4, exit 0, ports released",
  async (context) => {
    const destination = await target(silent);
    const { page, server, token } = await setup({ destinations: [destination.destination(HOST)] });
    context.carrier("webtransport");
    const ids = await Promise.all(
      Array.from({ length: 3 }, () =>
        opened(page, { ...stream(server, token), session: "shared" }),
      ),
    );
    await destination.waitAccepted(3);
    const status = await server.stop();
    const ends = await Promise.all(
      ids.map(async (id) => (await page.until(id, "s.end", 10_000)).end),
    );
    expect(status.code).toBe(0);
    for (const end of ends) expectReset(end, 4);
    await destination.settled(3);
  },
  60_000,
);

row(
  "g2.wt.fragmented-header",
  "open header written one byte per write is accepted",
  async (context) => {
    const destination = await target(echo);
    const { page, server, token } = await setup({ destinations: [destination.destination(HOST)] });
    context.carrier("webtransport");
    const id = await opened(page, { ...stream(server, token), bytewise: true, text: true });
    await page.writeText(id, "fragmented");
    await page.until(id, "s.text === 'fragmented'", 10_000);
    await page.fin(id);
    expect((await page.until(id, "s.end", 10_000)).end).toBe("graceful");
    await clean(page, server, [destination]);
    await server.stop();
  },
);

row(
  "g2.wt.coalesced-header",
  "data coalesced with the open header (before the reply) is a protocol error",
  async (context) => {
    const destination = await target(echo);
    const { page, server, token } = await setup({ destinations: [destination.destination(HOST)] });
    context.carrier("webtransport");
    const result = await page.open({ ...stream(server, token), merged: [0, 0, 0, 0, 1, 65] });
    expectServerEnded(context, result);
    expect(result).toMatchObject({ ok: false, code: "protocol" });
    await Bun.sleep(300);
    expect(destination.accepted).toHaveLength(0);
    await clean(page, server, [destination]);
    await server.stop();
  },
);

/**
 * A denied stream is ended by the server, not the client: after the whole reply it sends FIN and
 * nothing more, and it stops the client's direction with code 1, the code the server's close log
 * reports as `resetCode` (reference: "an open-error reply followed by carrier close"). The client
 * closes nothing until it has seen both. The stop follows the FIN, so a busy Chromium tab can
 * report it without its code (upstream candidate: "Chromium drops a WebTransport STOP_SENDING
 * code when the tab handles it after the same stream's FIN"); only that exact abort stands in.
 * Firefox reports every stop without its code, so under Firefox any stop stands in.
 */
const chromiumCodelessStop = "stopped:NetworkError: The stream was aborted by the remote server";
function expectServerEnded(context: RowContext, result: WtOpen) {
  context.evidence("terminal", result.terminal);
  expect(result.terminal).toMatchObject({ readable: "fin", extraBytes: 0 });
  const writable = result.terminal?.writable ?? "missing";
  if (codesHidden) return expect(writable).toStartWith("stopped:");
  expect(["stopped:1", chromiumCodelessStop]).toContain(writable);
}

/** One log event for a stream refused while opening, and never an open event. */
async function refusedOnce(server: RunningServer) {
  await server.untilLog((logs) => logs.length > 0, 10_000, "refusal log");
  await Bun.sleep(200);
  const events = server.logs.map((entry) => entry.event);
  expect(events).toHaveLength(1);
  expect(events).not.toContain("open");
  return events[0]!;
}

row(
  "g2.wt.early-input",
  "data written after the header while the dial is pending: protocol reset, no reply, one log",
  async (context) => {
    const stalled = await stalledAccept();
    onTeardown(() => stalled.close());
    const { page, server, token } = await setup({
      destinations: [
        { host: HOST, port: 9000, connect: { host: "127.0.0.1", port: stalled.port } },
      ],
    });
    context.carrier("webtransport");
    const result = await page.open({
      ...stream(server, token),
      after: { ms: 300, bytes: [0, 0, 0, 0, 1, 7] },
    });
    // No reply: the stream is reset with the protocol code, as WebSocket closes 1008.
    expectResetOpen(result, closeCodes.protocol.webtransport);
    await clean(page, server, []);
    await refusedOnce(server);
    await server.stop();
  },
);

row(
  "g2.wt.missing-window",
  "an open header without a window is a protocol refusal before any dial, one log",
  async (context) => {
    const destination = await target(echo);
    const { page, server, token } = await setup({ destinations: [destination.destination(HOST)] });
    context.carrier("webtransport");
    const result = await page.open({ ...stream(server, token), omitWindow: true });
    expectServerEnded(context, result);
    expect(result).toMatchObject({ ok: false, code: "protocol" });
    expect(destination.accepted).toHaveLength(0);
    await clean(page, server, [destination]);
    await refusedOnce(server);
    await server.stop();
  },
);

row(
  "g2.wt.denial-reply-target-refused",
  "a refused dial: the target-refused reply arrives whole before the stream is reset, one log",
  async (context) => {
    const refused = await refusedPort();
    const { page, server, token } = await setup({
      destinations: [{ host: HOST, port: 9000, connect: { host: "127.0.0.1", port: refused } }],
    });
    context.carrier("webtransport");
    // A reset that overtook the reply would surface as code "reset".
    const result = await page.open(stream(server, token));
    expectServerEnded(context, result);
    expect(result).toMatchObject({ ok: false, code: "target-refused" });
    await clean(page, server, []);
    context.evidence("log", await refusedOnce(server));
    await server.stop();
  },
);

row(
  "g2.wt.denial-reply-target-timeout",
  "a dial that never completes: the target-timeout reply arrives whole before the stream is reset, one log",
  async (context) => {
    const stalled = await stalledAccept();
    onTeardown(() => stalled.close());
    const { page, server, token } = await setup({
      destinations: [
        { host: HOST, port: 9000, connect: { host: "127.0.0.1", port: stalled.port } },
      ],
      limits: { connectTimeoutMs: 300 },
    });
    context.carrier("webtransport");
    const result = await page.open(stream(server, token));
    expectServerEnded(context, result);
    expect(result).toMatchObject({ ok: false, code: "target-timeout" });
    await clean(page, server, []);
    context.evidence("log", await refusedOnce(server));
    await server.stop();
  },
);

row(
  "g1.wt.stalled-beside-healthy",
  "a stalled stream does not block a healthy stream on the same session",
  async (context) => {
    const hold = paused();
    const stalled = await target(hold);
    const healthy = await target(echo);
    const { page, server, token } = await setup({
      destinations: [stalled.destination(HOST), healthy.destination(HOST, 9001)],
    });
    context.carrier("webtransport");
    const seed = newSeed();
    const size = 16 * 1024 * 1024;
    const blocked = await opened(page, { ...stream(server, token), session: "shared" });
    const upload = page.write(blocked, seed, size);
    await Bun.sleep(500);
    const echoSeed = newSeed();
    const echoSize = 1024 * 1024;
    const moving = await opened(page, {
      ...stream(server, token, 9001),
      session: "shared",
      seed: echoSeed,
    });
    await page.write(moving, echoSeed, echoSize);
    await page.fin(moving);
    const healthyStatus = await page.until(moving, "s.end", 20_000);
    expect({
      received: healthyStatus.received,
      mismatch: healthyStatus.mismatch,
      end: healthyStatus.end,
    }).toEqual({
      received: echoSize,
      mismatch: -1,
      end: "graceful",
    });
    expect(stalled.accepted[0]!.bytes).toBeLessThan(size);
    hold.resume();
    await upload;
    await page.fin(blocked);
    await stalled.settled(1, 30_000);
    expect({ bytes: stalled.accepted[0]!.bytes, digest: stalled.accepted[0]!.digest }).toEqual({
      bytes: size,
      digest: payloadDigest(seed, size),
    });
    expect((await page.until(blocked, "s.end", 10_000)).end).toBe("graceful");
    await clean(page, server, [stalled, healthy]);
    await server.stop();
  },
  90_000,
);

row(
  "g5.wt.carrier-loss",
  "abrupt page loss: targets torn down, admissions released, no graceful close",
  async (context) => {
    const destination = await target(silent);
    const sessionIdleTimeoutMs = 2_000;
    const assertSessionIdle = sessionOutlivesPage && serverRole().server === "native";
    const { page, server, token } = await setup(
      { destinations: [destination.destination(HOST)] },
      assertSessionIdle ? { sessionIdleTimeoutMs } : true,
    );
    context.carrier("webtransport");
    await Promise.all(
      Array.from({ length: 2 }, () =>
        opened(page, { ...stream(server, token), session: "shared" }),
      ),
    );
    await destination.waitAccepted(2);
    const lost = performance.now();
    await page.close();
    if (assertSessionIdle) {
      const clean = await expectClean(server, [destination], sessionIdleTimeoutMs + 10_000);
      context.evidence("sessionsAfterPageLoss", clean.activeSessions);
    }
    await server.untilLog(
      (logs) => logs.filter((entry) => entry.event === "close").length === 2,
      80_000,
      "two close logs",
    );
    context.evidence("teardownMs", Math.round(performance.now() - lost));
    const reasons = server.logs
      .filter((entry) => entry.event === "close")
      .map((entry) => ("reason" in entry ? entry.reason : ""));
    context.evidence("closeReasons", reasons);
    // Where the session dies with the page, every stream is lost with it. Firefox keeps the
    // session and ends its streams in-band, which the native server logs as a protocol error.
    if (sessionOutlivesPage) expect(reasons).not.toContain("fin");
    else expect(reasons).toEqual(["carrier-loss", "carrier-loss"]);
    if (assertSessionIdle) {
      await server.untilLog(
        (logs) => logs.some((entry) => entry.event === "session-idle"),
        5_000,
        "session-idle after page loss",
      );
      await server.stop();
      return;
    }
    if (sessionOutlivesPage) {
      await server.until(
        (snapshot) => snapshot.activeStreams === 0 && snapshot.flows.length === 0,
        15_000,
        "streams released",
      );
      await destination.settled(destination.accepted.length, 15_000);
      await closeBrowser();
    }
    await expectClean(server, [destination], sessionOutlivesPage ? 90_000 : 15_000);
    await server.stop();
  },
  150_000,
);

row(
  "g5.wt.close-under-backpressure",
  "FIN behind a paused target: every byte reaches target EOF with the trial digest",
  async (context) => {
    const hold = paused();
    const destination = await target(hold);
    const { page, server, token } = await setup({ destinations: [destination.destination(HOST)] });
    context.carrier("webtransport");
    const seed = newSeed();
    const size = 16 * 1024 * 1024;
    const id = await opened(page, stream(server, token));
    const started = performance.now();
    const timer = setTimeout(() => hold.resume(), 1500);
    try {
      await page.write(id, seed, size);
      await page.fin(id);
      await destination.settled(1, 30_000);
    } finally {
      clearTimeout(timer);
    }
    const accepted = destination.accepted[0]!;
    expect({ bytes: accepted.bytes, eof: accepted.eof, digest: accepted.digest }).toEqual({
      bytes: size,
      eof: true,
      digest: payloadDigest(seed, size),
    });
    expect(performance.now() - started).toBeGreaterThanOrEqual(1400);
    expect((await page.until(id, "s.end", 10_000)).end).toBe("graceful");
    await clean(page, server, [destination]);
    await server.stop();
  },
  60_000,
);

row(
  "g5.wt.negative-origin",
  "a session from an unlisted origin is refused before any stream; an allowed origin connects",
  async (context) => {
    const destination = await target(echo);
    const scratch = mkdtempSync(join(scratchRoot(), "relay-wt-origin-"));
    onTeardown(async () => rmSync(scratch, { recursive: true, force: true }));
    const allowed = await ownedPage(join(scratch, "allowed.json"));
    const refused = await ownedPage(join(scratch, "refused.json"));
    const server = await launch({
      destinations: [destination.destination(HOST)],
      origins: [allowed.origin],
      webtransport: true,
    });
    context.carrier("webtransport");
    const token = mint(server.secret);
    const discovered = await discover(server, token, allowed.origin);
    // Control: the same server and discovery from a listed origin reach CONNECTED.
    const control = await allowed.open({
      ...stream(server, token),
      discovered,
      session: "control",
    });
    expect(control.ok).toBe(true);
    const result = await refused.open({ ...stream(server, token), discovered });
    expect(result).toMatchObject({ ok: false, code: "session" });
    expect(destination.accepted).toHaveLength(1);
    await clean(allowed, server, [destination]);
    await refused.closeSessions();
    // The net log is written when its browser closes; it shows what the server sent, whatever
    // session.ready reported.
    await allowed.close();
    await refused.close();
    // Only Chromium writes a net log; elsewhere the session results above are the evidence. The
    // refusal is an answer, so the session fails before the page's 10 s ready cap.
    if (engine !== "chromium") {
      if (!context.divergence) expect(result.error).not.toContain("not ready in 10 s");
      await server.stop(context.divergence ? "SIGKILL" : "SIGTERM");
      return;
    }
    const seen = {
      allowed: await readNetLog(join(scratch, "allowed.json")),
      refused: await readNetLog(join(scratch, "refused.json")),
    };
    context.evidence("netLog", seen);
    expect(seen.allowed.states).toContain("CONNECTED");
    expect(seen.allowed.responseFrames).toBeGreaterThan(0);
    expect(seen.refused.states).not.toContain("CONNECTED");
    if (context.divergence) {
      // Recorded TypeScript result: the server never answers the CONNECT.
      expect(seen.refused).toEqual({ states: ["CONNECTING"], responseFrames: 0 });
    } else {
      // The refusal is a response on the request stream that fails the session.
      expect(seen.refused.responseFrames).toBeGreaterThan(0);
      expect(seen.refused.states).toContain("FAILED");
      expect(result.error).not.toContain("not ready in 10 s");
    }
    const stopping = performance.now();
    // Recorded TypeScript result: with the unanswered CONNECT outstanding, a graceful stop blocks
    // in the QUIC library's stopServer and the process then dies by SIGSEGV, so it is killed.
    await server.stop(context.divergence ? "SIGKILL" : "SIGTERM");
    context.evidence("stopMs", Math.round(performance.now() - stopping));
  },
  45_000,
);

for (const [label, code, tokenFor, port] of [
  ["wrong-secret", "relay-auth", () => mint("not-the-relay-secret"), 9000],
  [
    "expired",
    "relay-auth",
    (secret: string) => mint(secret, { exp: Math.floor(Date.now() / 1000) - 10 }),
    9000,
  ],
  ["not-allowlisted", "destination-denied", (secret: string) => mint(secret), 9001],
] as const) {
  row(
    `g5.wt.negative-${label}`,
    `open denied with ${code}, no target connection, admission released`,
    async (context) => {
      const destination = await target(echo);
      const { page, server, token } = await setup({
        destinations: [destination.destination(HOST)],
      });
      context.carrier("webtransport");
      const result = await page.open({
        ...stream(server, tokenFor(server.secret), port),
        sessionToken: token,
      });
      // The whole reply arrives before the stream is reset: a reset first would read as "reset".
      expectServerEnded(context, result);
      expect(result).toMatchObject({ ok: false, code });
      await Bun.sleep(200);
      expect(destination.accepted).toHaveLength(0);
      await clean(page, server, [destination]);
      await refusedOnce(server);
      await server.stop();
    },
  );
}

row(
  "g6.wt.paused-credit",
  "paused consumer: target reads minus released bytes stay within the window",
  async (context) => {
    const WINDOW = 262144;
    const STEP = 65536;
    const seed = newSeed();
    const size = 16 * 1024 * 1024;
    const destination = await target(push(seed, size));
    const { page, server, token } = await setup({ destinations: [destination.destination(HOST)] });
    context.carrier("webtransport");
    const id = await opened(page, {
      ...stream(server, token),
      window: WINDOW,
      credit: "manual",
      seed,
    });
    const allowance = context.divergence ? STEP : 0;
    const read = async () => {
      const [flow] = (await server.diagnostics()).flows;
      if (!flow) throw new Error("flow missing from diagnostics");
      if (!context.divergence) expect(flow.targetReadBytes).not.toBeNull();
      return {
        flow,
        read: flow.targetReadBytes ?? flow.payloadHandedToCarrier + flow.serverBufferedBytes,
      };
    };
    await page.until(id, `s.received >= ${WINDOW}`, 10_000);
    await Bun.sleep(300);
    const full = await read();
    let status = await page.status(id);
    expect(status.received).toBe(WINDOW);
    expect(full.read - status.released).toBeLessThanOrEqual(WINDOW + allowance);
    await Bun.sleep(300);
    expect((await read()).read).toBe(full.read);
    const samples: object[] = [{ barrier: 0, released: status.released, targetRead: full.read }];
    let previous = full.read;
    for (let step = 1; step <= 4; step++) {
      await page.release(id, STEP);
      await page.until(id, `s.received >= ${WINDOW + step * STEP}`, 10_000);
      await Bun.sleep(200);
      const after = await read();
      status = await page.status(id);
      expect(status.received).toBe(WINDOW + step * STEP);
      expect(after.read - previous).toBeLessThanOrEqual(STEP + allowance);
      expect(after.read - status.released).toBeLessThanOrEqual(WINDOW + allowance);
      expect(after.flow.creditApplied).toBe(status.creditHanded);
      expect(status.creditHanded).toBe(status.released);
      samples.push({ barrier: step, released: status.released, targetRead: after.read });
      previous = after.read;
    }
    context.evidence("barriers", samples);
    await page.resume(id);
    await page.until(id, "s.peerFin", 30_000);
    await page.fin(id);
    status = await page.until(id, "s.end", 10_000);
    expect({ received: status.received, mismatch: status.mismatch, end: status.end }).toEqual({
      received: size,
      mismatch: -1,
      end: "graceful",
    });
    await clean(page, server, [destination]);
    await server.stop();
  },
  60_000,
);

/**
 * Chromium rejects createBidirectionalStream when the peer's stream limit is used up. Firefox waits
 * for more stream credit, as the WebTransport spec says, so with the TypeScript server's 63 usable
 * streams the 64th open never settles while the other 63 stay open.
 */
const creditWaits = engine === "firefox";

type Admitted = { id: number; seed: number; size: number };

function admittedStream(open: WtOpen, seed: number, i: number): Admitted[] {
  if (!open.ok || open.id === undefined) return [];
  return [{ id: open.id, seed, size: 64 * 1024 + i }];
}

async function expectIntact(page: WtPage, admitted: readonly Admitted[]) {
  const ends = await Promise.all(
    admitted.map(async ({ id, seed, size }) => {
      await page.write(id, seed, size);
      await page.fin(id);
      const status = await page.until(id, "s.end", 30_000);
      return { received: status.received - size, mismatch: status.mismatch, end: status.end };
    }),
  );
  expect(ends).toEqual(admitted.map(() => ({ received: 0, mismatch: -1, end: "graceful" })));
}

/**
 * The TypeScript divergence under Firefox: 63 opens are admitted, the 64th waits for stream credit
 * without reaching the server, and it opens and completes once the other 63 have ended.
 */
async function waitsForCredit(
  context: RowContext,
  page: WtPage,
  destination: Target,
  pending: readonly Promise<WtOpen>[],
  seeds: readonly number[],
) {
  const settled: (WtOpen | undefined)[] = pending.map(() => undefined);
  let count = 0;
  let reached63: () => void = () => {};
  const sixtyThree = new Promise<void>((resolve) => (reached63 = resolve));
  pending.forEach((open, i) =>
    open.then((result) => {
      settled[i] = result;
      count += 1;
      if (count === 63) reached63();
    }),
  );
  await sixtyThree;
  const waiting = settled.flatMap((open, i) => (open ? [] : [i]));
  context.evidence("waiting", waiting);
  expect(waiting).toHaveLength(1);
  const first = settled.flatMap((open, i) => (open ? admittedStream(open, seeds[i]!, i) : []));
  expect(first).toHaveLength(63);
  expect(destination.accepted).toHaveLength(63);
  await expectIntact(page, first);
  const last = waiting[0]!;
  const late = admittedStream(await pending[last]!, seeds[last]!, last);
  expect(late).toHaveLength(1);
  expect(destination.accepted).toHaveLength(64);
  await expectIntact(page, late);
}

row(
  "g5.wt.concurrency-64",
  "64 admitted streams doing I/O on one WebTransport session",
  async (context) => {
    const destination = await target(echo);
    const { page, server, token } = await setup({
      destinations: [destination.destination(HOST)],
      limits: { maxConnections: 128, maxConnectionsPerSubject: 128, attemptsPerMinute: 100_000 },
    });
    context.carrier("webtransport");
    const seeds = Array.from({ length: 64 }, () => newSeed());
    // Admission barrier: every stream is created and answered before any stream writes data.
    const pending = seeds.map((seed) =>
      page.open({ ...stream(server, token), session: "shared", seed }),
    );
    if (context.divergence && creditWaits) {
      await waitsForCredit(context, page, destination, pending, seeds);
      await clean(page, server, [destination], 20_000);
      await server.stop();
      return;
    }
    const opens = await Promise.all(pending);
    const refused = opens.flatMap((open, i) => (open.ok ? [] : [{ i, code: open.code }]));
    context.evidence("refused", refused);
    context.evidence(
      "errors",
      opens.flatMap((open) => (open.error ? [open.error] : [])),
    );
    const admitted = opens.flatMap((open, i) => admittedStream(open, seeds[i]!, i));
    if (context.divergence) {
      // Recorded TypeScript result: exactly one stream is never created; the server refuses none.
      expect(refused).toHaveLength(1);
      expect(refused[0]!.code).toBe("stream");
    } else {
      expect(refused).toEqual([]);
    }
    expect(destination.accepted).toHaveLength(admitted.length);
    // Every admitted stream then completes its I/O intact.
    await expectIntact(page, admitted);
    await clean(page, server, [destination], 20_000);
    await server.stop();
  },
  90_000,
);

row(
  "g1.wt.rotation",
  "certificate rotation: new hash advertised, old pin refused, WebSocket survives, live session per divergence",
  async (context) => {
    const destination = await target(echo);
    const { page, server, token } = await setup(
      { destinations: [destination.destination(HOST)] },
      { rotationMs: 2000 },
    );
    context.carrier("webtransport");
    context.carrier("websocket");
    const before = await page.discovery(server.endpoint, token);
    expect(before.cache).toContain("no-store");
    const live = await opened(page, { ...stream(server, token), session: "before", text: true });
    const ws = await openWebSocket(
      server,
      { host: HOST, port: 9000 },
      { origin: page.origin, token },
    );
    if (!ws.ok) throw new Error(JSON.stringify(ws));
    const hashOf = (body: unknown) =>
      (body as { webtransport: { certificateHashes: { value: string }[] } }).webtransport
        .certificateHashes[0]!.value;
    const deadline = performance.now() + 15_000;
    let after = before;
    while (performance.now() < deadline) {
      await Bun.sleep(250);
      const next = await page.discovery(server.endpoint, token).catch(() => undefined);
      if (
        next?.status === 200 &&
        (next.body as { webtransport: unknown } | null)?.webtransport &&
        hashOf(next.body) !== hashOf(before.body)
      ) {
        after = next;
        break;
      }
    }
    expect(hashOf(after.body)).not.toBe(hashOf(before.body));
    // The WebSocket stream survives the rotation.
    const echoed: Uint8Array[] = [];
    ws.stream.setReader((bytes) => echoed.push(bytes));
    await ws.stream.write(new TextEncoder().encode("websocket-survived"));
    await ws.stream.until(
      () => Buffer.concat(echoed).toString() === "websocket-survived",
      10_000,
      "websocket echo",
    );
    // A new session pinned to the new hash works; one pinned to the old hash is refused.
    const fresh = await opened(page, { ...stream(server, token), session: "after", text: true });
    await page.writeText(fresh, "new-certificate");
    await page.until(fresh, "s.text === 'new-certificate'", 10_000);
    const old = await page.open({
      ...stream(server, token),
      session: "old-pin",
      discovered: after.body,
      pin: (
        before.body as {
          webtransport: { certificateHashes: { algorithm: string; value: string }[] };
        }
      ).webtransport.certificateHashes,
    });
    expect(old).toMatchObject({ ok: false, code: "session" });
    // The session opened before the swap.
    await page.writeText(live, "live").catch(() => {});
    const liveStatus = await page.until(live, "s.end || s.text === 'live'", 10_000);
    context.evidence("liveSession", liveStatus.end ?? "survived");
    // Recorded TypeScript result: the swap resets the live session with code 4 (shutdown/rotation).
    if (context.divergence) expectReset(liveStatus.end, 4);
    else
      expect({ end: liveStatus.end, text: liveStatus.text }).toEqual({ end: null, text: "live" });
    for (const id of [fresh].concat(liveStatus.end ? [] : [live])) {
      await page.fin(id);
      await page.until(id, "s.end", 10_000);
    }
    ws.stream.fin();
    expect((await ws.stream.close()).code).toBe(1000);
    await clean(page, server, [destination], 15_000);
    await server.stop();
  },
  60_000,
);

row(
  "g3.wt.discovery",
  "authenticated discovery advertises the WebTransport URL and hashes with no-store",
  async (context) => {
    const destination = await target(echo);
    const { page, server, token } = await setup({ destinations: [destination.destination(HOST)] });
    context.carrier("webtransport");
    const found = await page.discovery(server.endpoint, token);
    const body = found.body as {
      webtransport: { url: string; certificateHashes: { algorithm: string; value: string }[] };
    };
    expect(found.status).toBe(200);
    expect(found.cache).toContain("no-store");
    expect(body.webtransport.url).toStartWith("https://127.0.0.1:");
    expect(body.webtransport.certificateHashes).toHaveLength(1);
    expect(body.webtransport.certificateHashes[0]!.algorithm).toBe("sha-256");
    const denied = await page.discovery(server.endpoint, "v1.garbage.token");
    expect(denied.status).toBe(401);
    await server.stop();
  },
);

/** A WebSocket echo stream from the page's origin, proven live. */
async function webSocketStream(server: RunningServer, page: WtPage, token: string) {
  const ws = await openWebSocket(
    server,
    { host: HOST, port: 9000 },
    { origin: page.origin, token },
  );
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  return ws.stream;
}

async function closeWebSocket(stream: Awaited<ReturnType<typeof webSocketStream>>) {
  stream.fin();
  expect((await stream.close()).code).toBe(1000);
}

row(
  "g3.wt.cross-carrier-global",
  "maxConnections counts WebSocket and WebTransport streams together",
  async (context) => {
    const destination = await target(echo);
    const { page, server } = await setup({
      destinations: [destination.destination(HOST)],
      limits: { maxConnections: 2 },
    });
    context.carrier("webtransport");
    context.carrier("websocket");
    const tokenFor = (sub: string) => mint(server.secret, { sub });
    const ws = await webSocketStream(server, page, tokenFor("a"));
    const wt = await opened(page, { ...stream(server, tokenFor("b")), session: "shared" });
    // Both carriers' slots are taken: a third stream is refused on either carrier.
    const excessWt = await page.open({
      ...stream(server, tokenFor("c")),
      session: "shared",
      resetOnWriteFailure: true,
    });
    expectResetOpen(excessWt, 3);
    const excessWs = await openWebSocket(
      server,
      { host: HOST, port: 9000 },
      { origin: page.origin, token: tokenFor("c") },
    );
    expect(excessWs.ok ? "open" : excessWs.code).toBe("limit");
    // Ending the WebSocket stream frees a slot a WebTransport stream can take.
    await closeWebSocket(ws);
    await server.until((value) => value.activeStreams === 1, 5000, "WebSocket slot released");
    const next = await opened(page, { ...stream(server, tokenFor("c")), session: "shared" });
    for (const id of [wt, next]) {
      await page.fin(id);
      expect((await page.until(id, "s.end", 10_000)).end).toBe("graceful");
    }
    await clean(page, server, [destination]);
    await server.stop();
  },
);

row(
  "g3.wt.cross-carrier-subject",
  "maxConnectionsPerSubject counts one subject's streams on both carriers together",
  async (context) => {
    const destination = await target(echo);
    const { page, server } = await setup({
      destinations: [destination.destination(HOST)],
      limits: { maxConnectionsPerSubject: 1 },
    });
    context.carrier("webtransport");
    context.carrier("websocket");
    const subject = mint(server.secret, { sub: "shared-subject" });
    const ws = await webSocketStream(server, page, subject);
    const denied = await page.open({ ...stream(server, subject), session: "s" });
    expectServerEnded(context, denied);
    expect(denied).toMatchObject({ ok: false, code: "limit" });
    // Another subject is not affected, and the subject's slot comes back when its stream ends.
    const other = await opened(page, {
      ...stream(server, mint(server.secret, { sub: "other" })),
      session: "s",
    });
    await closeWebSocket(ws);
    await server.until((value) => value.activeStreams === 1, 5000, "subject slot released");
    const again = await opened(page, { ...stream(server, subject), session: "s" });
    for (const id of [other, again]) {
      await page.fin(id);
      expect((await page.until(id, "s.end", 10_000)).end).toBe("graceful");
    }
    // The denied WebTransport open never reached the target.
    expect(destination.accepted).toHaveLength(3);
    await clean(page, server, [destination]);
    await server.stop();
  },
);

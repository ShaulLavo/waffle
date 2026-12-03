// An independent protocol v1 client for the WebTransport carrier, run in a headless browser (the
// pinned Node WebTransport client sends no Origin). The page speaks the length-framed stream
// protocol from docs/reference.md directly; it imports no relay code. `RELAY_ENGINE` picks the
// Playwright engine: chromium (default) or firefox.
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { chromium, firefox, type Browser, type Page } from "playwright";
import { fillPayload } from "./payload.ts";
import { refuseLate } from "./ownership.ts";
import { onTeardown } from "./rows.ts";

export interface WtStatus {
  readonly received: number;
  readonly released: number;
  readonly creditHanded: number;
  readonly sendCredit: number;
  readonly peerWindow: number;
  readonly peerFin: boolean;
  readonly mismatch: number;
  /**
   * `graceful` (transport EOF after both protocol FINs and full credit both ways), `eof:<what was
   * missing>`, `reset:<code>`, `error:<message>` or null while open.
   */
  readonly end: string | null;
  readonly text: string;
}

/** What the server did to a denied stream before the client touched it. */
export interface WtTerminal {
  readonly readable: string;
  readonly writable: string;
  readonly extraBytes: number;
}

export interface WtOpen {
  readonly ok: boolean;
  readonly terminal?: WtTerminal;
  readonly id?: number;
  readonly code?: string;
  readonly error?: string;
  readonly remote?: unknown;
}

/** One Chromium page on a loopback origin. The relay under test must allow `origin`. */
export interface WtPage {
  readonly origin: string;
  readonly page: Page;
  open(options: {
    endpoint: string;
    token: string;
    host: string;
    port: number;
    window?: number;
    credit?: "auto" | "manual";
    /** Header written one byte per write. */
    bytewise?: boolean;
    /** Extra bytes written in the same write as the header (merged rest). */
    merged?: number[];
    /** Session key: streams with the same key share one WebTransport session. */
    session?: string;
    /** Payload seed checked byte by byte on receipt. */
    seed?: number;
    /** Keep received text (small replies). */
    text?: boolean;
    /** Token for discovery when it differs from the open header's token. */
    sessionToken?: string;
    /** A discovery body fetched elsewhere; the page then makes no discovery request. */
    discovered?: unknown;
    /** Certificate hashes to pin instead of the discovered ones. */
    pin?: readonly { algorithm: string; value: string }[];
    /** Bytes written `ms` after the header, before any reply (input while the dial is pending). */
    after?: { ms: number; bytes: number[] };
    /** Sends the open header without its `window` field. */
    omitWindow?: boolean;
    /**
     * For a stream the server resets as it arrives (a limit): when the header write fails, report
     * the readable side's RESET_STREAM code. Off by default, so a failed write elsewhere (the
     * `after` input of an early-input row) stays a write failure and cannot pass as a reset.
     */
    resetOnWriteFailure?: boolean;
  }): Promise<WtOpen>;
  write(id: number, seed: number, length: number): Promise<void>;
  writeText(id: number, text: string): Promise<void>;
  raw(id: number, bytes: number[]): Promise<void>;
  fin(id: number): Promise<void>;
  release(id: number, bytes: number): Promise<void>;
  resume(id: number): Promise<void>;
  status(id: number): Promise<WtStatus>;
  until(id: number, predicate: string, ms?: number): Promise<WtStatus>;
  closeSession(session: string): Promise<void>;
  /** Closes every session the page opened. A row calls it before asserting the server is clean. */
  closeSessions(): Promise<void>;
  discovery(
    endpoint: string,
    token: string,
  ): Promise<{ status: number; cache: string | null; body: unknown }>;
  close(): Promise<void>;
}

/** The browser engine the rows run in. Chromium alone writes a net log. */
export const engine: "chromium" | "firefox" = (() => {
  const name = process.env.RELAY_ENGINE ?? "chromium";
  if (name !== "chromium" && name !== "firefox") throw new Error(`unknown RELAY_ENGINE ${name}`);
  return name;
})();
const launcher = { chromium, firefox }[engine];

let browser: Browser | undefined;
const pages = new Set<WtPage>();

async function sharedBrowser(): Promise<Browser> {
  // Bun's test runner kills processes left by a failed row, the browser included.
  if (!browser?.isConnected()) browser = await launcher.launch({ headless: true });
  return browser;
}

/** Closes every page and the browser. */
export async function closeBrowser(): Promise<number> {
  const open = pages.size;
  await Promise.allSettled(Array.from(pages, (entry) => entry.close()));
  await browser?.close();
  browser = undefined;
  return open;
}

/**
 * A page on its own loopback origin. With `netLog` on Chromium, the page gets a dedicated browser
 * that writes a net log there when the page closes, so a row can read the HTTP/3 status the server
 * sent whatever the WebTransport API reports; other engines ignore it. `files` serves extra scripts
 * by URL path.
 */
export async function wtPage(
  options: { netLog?: string; files?: Readonly<Record<string, string>> } = {},
): Promise<WtPage> {
  refuseLate("page");
  const server: Server = createServer((request, response) => {
    const file = options.files?.[request.url ?? ""];
    response.setHeader("content-type", file ? "text/javascript" : "text/html");
    if (file) createReadStream(file).pipe(response);
    else response.end("<!doctype html><title>relay conformance</title>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("page server address");
  const origin = `http://127.0.0.1:${address.port}`;
  const own =
    options.netLog && engine === "chromium"
      ? await chromium.launch({
          headless: true,
          args: [`--log-net-log=${options.netLog}`, "--net-log-capture-mode=Everything"],
        })
      : undefined;
  const context = await (own ?? (await sharedBrowser())).newContext();
  const page = await context.newPage();
  await page.goto(origin);
  await page.evaluate(`window.fillPayload = ${fillPayload.toString()}`);
  await page.evaluate(pageClient);
  let closing: Promise<void> | undefined;
  const value: WtPage = {
    origin,
    page,
    open: (options) => page.evaluate((o) => (window as any).relay.open(o), options),
    write: (id, seed, length) =>
      page.evaluate(([i, s, l]) => (window as any).relay.write(i, s, l), [id, seed, length]),
    writeText: (id, text) =>
      page.evaluate(([i, t]) => (window as any).relay.writeText(i, t), [id, text] as const),
    raw: (id, bytes) =>
      page.evaluate(([i, b]) => (window as any).relay.raw(i, b), [id, bytes] as const),
    fin: (id) => page.evaluate((i) => (window as any).relay.fin(i), id),
    release: (id, bytes) =>
      page.evaluate(([i, b]) => (window as any).relay.release(i, b), [id, bytes]),
    resume: (id) => page.evaluate((i) => (window as any).relay.resume(i), id),
    status: (id) => page.evaluate((i) => (window as any).relay.status(i), id),
    until: (id, predicate, ms = 10_000) =>
      page.evaluate(([i, p, m]) => (window as any).relay.until(i, p, m), [
        id,
        predicate,
        ms,
      ] as const),
    closeSession: (session) => page.evaluate((s) => (window as any).relay.closeSession(s), session),
    closeSessions: () => page.evaluate(() => (window as any).relay.closeSessions()),
    discovery: (endpoint, token) =>
      page.evaluate(([e, t]) => (window as any).relay.discovery(e, t), [endpoint, token]),
    close() {
      closing ??= (async () => {
        pages.delete(value);
        await context.close();
        await own?.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      })();
      return closing;
    },
  };
  pages.add(value);
  // The row that opened the page owns it; one opened after its row ended is closed at once.
  onTeardown(() => value.close());
  return value;
}

/**
 * Runs in the page. Plain JavaScript: it is evaluated as a string. Exported so a meta test can run
 * it against a scripted WebTransport stand-in.
 */
export const pageClient = `(() => {
  const sessions = new Map();
  const opened = new Set();
  const streams = new Map();
  let next = 0;
  const b64 = (value) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  async function discovery(endpoint, token) {
    const response = await fetch(endpoint + "v1/tcp/session", { method: "POST", cache: "no-store", headers: { authorization: "Bearer " + token } });
    return { status: response.status, cache: response.headers.get("cache-control"), body: await response.json().catch(() => null) };
  }
  // Concurrent opens with one key share one session: the pending connect is cached, not its result.
  function session(o) {
    const key = o.session;
    if (key && sessions.has(key)) return sessions.get(key);
    const pending = connect(o);
    if (key) { sessions.set(key, pending); pending.catch(() => sessions.delete(key)); }
    return pending;
  }
  async function connect(o) {
    const found = o.discovered ? { body: o.discovered } : await discovery(o.endpoint, o.sessionToken ?? o.token);
    if (!found.body || !found.body.webtransport) throw new Error("no webtransport discovery");
    const hashes = (o.pin ?? found.body.webtransport.certificateHashes).map((h) => ({ algorithm: h.algorithm, value: b64(h.value) }));
    const wt = new WebTransport(found.body.webtransport.url, { serverCertificateHashes: hashes });
    opened.add(wt);
    wt.closed.catch(() => {});
    let timer;
    const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("session not ready in 10 s")), 10000); });
    try { await Promise.race([wt.ready, expired]); } catch (e) { wt.close(); throw e; } finally { clearTimeout(timer); }
    return wt;
  }
  // Readable: "fin" (server FIN), "reset:<code>" or "open" after 5 s. Writable: "stopped:<code>"
  // (server STOP_SENDING) or "open" after a further 1 s. Extra bytes after the reply are counted.
  async function serverTerminal(reader, writer, extra) {
    const code = (e) => (e && typeof e === "object" && "streamErrorCode" in e ? e.streamErrorCode : String(e));
    const capped = (promise, ms, fallback) => Promise.race([promise, new Promise((r) => setTimeout(() => r(fallback), ms))]);
    const readable = await capped((async () => {
      try {
        for (;;) { const next = await reader.read(); if (next.done) return "fin"; extra += next.value.length; }
      } catch (e) { return "reset:" + code(e); }
    })(), 5000, "open");
    const writable = await capped(writer.closed.then(() => "closed", (e) => "stopped:" + code(e)), 1000, "open");
    return { readable, writable, extraBytes: extra };
  }
  // A server that resets a stream as it arrives (a limit) can stop it before the header write left
  // the browser. Chromium then rejects that write with a generic abort and no code; the server's
  // code is on the readable side's RESET_STREAM. Only opens that ask (resetOnWriteFailure) take
  // that code as the outcome.
  async function writeFailure(reader, error) {
    const read = await Promise.race([
      reader.read().then(() => null, (e) => (e && typeof e === "object" && "streamErrorCode" in e ? e.streamErrorCode : null)),
      new Promise((r) => setTimeout(() => r(null), 1000)),
    ]);
    reader.cancel().catch(() => {});
    return read === null ? { ok: false, code: "write", error: String(error) } : { ok: false, code: "reset", error: String(read) };
  }
  function u32(value) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, value); return b; }
  function concat(a, b) { const r = new Uint8Array(a.length + b.length); r.set(a); r.set(b, a.length); return r; }
  async function open(o) {
    let wt;
    try { wt = await session(o); } catch (e) { return { ok: false, code: "session", error: String(e) }; }
    let bidi;
    try { bidi = await wt.createBidirectionalStream(); } catch (e) { return { ok: false, code: "stream", error: String(e) }; }
    const writer = bidi.writable.getWriter();
    const reader = bidi.readable.getReader();
    writer.closed.catch(() => {});
    reader.closed.catch(() => {});
    const window = o.window ?? 262144;
    const fields = o.omitWindow ? { v: 1, token: o.token, host: o.host, port: o.port } : { v: 1, token: o.token, host: o.host, port: o.port, window };
    const json = new TextEncoder().encode(JSON.stringify(fields));
    const header = new Uint8Array(json.length + 2);
    new DataView(header.buffer).setUint16(0, json.length);
    header.set(json, 2);
    try {
      if (o.bytewise) for (const byte of header) await writer.write(Uint8Array.of(byte));
      else if (o.merged) await writer.write(concat(header, Uint8Array.from(o.merged)));
      else await writer.write(header);
      if (o.after) { await new Promise((r) => setTimeout(r, o.after.ms)); await writer.write(Uint8Array.from(o.after.bytes)); }
    } catch (e) {
      if (o.resetOnWriteFailure) return writeFailure(reader, e);
      return { ok: false, code: "write", error: String(e) };
    }
    let buffer = new Uint8Array();
    const code = (e) => (e && typeof e === "object" && "streamErrorCode" in e ? e.streamErrorCode : null);
    try {
      while (buffer.length < 2 || buffer.length < new DataView(buffer.buffer).getUint16(0) + 2) {
        const next = await reader.read();
        if (next.done) return { ok: false, code: "eof-before-reply" };
        buffer = concat(buffer, next.value);
      }
    } catch (e) { return { ok: false, code: "reset", error: String(code(e)) }; }
    const length = new DataView(buffer.buffer).getUint16(0);
    const reply = JSON.parse(new TextDecoder().decode(buffer.subarray(2, 2 + length)));
    if (!reply.ok) {
      // The server must end a denied stream itself: observe its action on both directions under a
      // hang cap before the client closes anything.
      const terminal = await serverTerminal(reader, writer, buffer.length - 2 - length);
      reader.cancel().catch(() => {}); writer.abort().catch(() => {});
      return { ok: false, code: reply.code, terminal };
    }
    const id = ++next;
    const s = { wt, writer, reader, window, peerWindow: reply.window, sendCredit: reply.window, received: 0, released: 0, consumed: 0,
      creditHanded: 0, peerFin: false, localFin: false, end: null, mismatch: -1, seed: o.seed, text: "", keepText: !!o.text,
      mode: o.credit ?? "auto", waiters: new Set(), scratch: new Uint8Array(65536), nativeClosed: false };
    streams.set(id, s);
    pump(s, buffer.subarray(2 + length));
    return { ok: true, id, remote: reply.remote };
  }
  function wake(s) { for (const w of s.waiters) w(); s.waiters.clear(); }
  // A transport EOF is a graceful relay close only at a frame boundary, after both protocol FINs,
  // with every byte credited both ways (the server's close condition). Anything else is the EOF it
  // is.
  function endOf(s, midFrame) {
    const missing = [];
    if (midFrame) missing.push("mid-frame");
    if (!s.peerFin) missing.push("no-peer-fin");
    if (!s.localFin) missing.push("no-local-fin");
    if (s.sendCredit !== s.peerWindow) missing.push("send-credit " + s.sendCredit + "/" + s.peerWindow);
    if (s.creditHanded !== s.received) missing.push("credit-handed " + s.creditHanded + "/" + s.received);
    return missing.length ? "eof:" + missing.join(",") : "graceful";
  }
  function sendCredit(s, bytes) {
    if (bytes <= 0 || s.end) return;
    s.creditHanded += bytes;
    s.writer.write(concat(Uint8Array.of(2), u32(bytes))).catch(() => {});
  }
  function maybeFinish(s) {
    if (s.nativeClosed || !s.localFin || !s.peerFin) return;
    if (s.sendCredit !== s.peerWindow || s.creditHanded !== s.received) return;
    s.nativeClosed = true;
    s.writer.close().catch(() => {});
  }
  function onData(s, bytes) {
    if (s.seed !== undefined) {
      if (s.scratch.length < bytes.length) s.scratch = new Uint8Array(bytes.length);
      const expected = window.fillPayload(s.seed, s.received, s.scratch.subarray(0, bytes.length));
      if (s.mismatch < 0) for (let i = 0; i < bytes.length; i++) if (bytes[i] !== expected[i]) { s.mismatch = s.received + i; break; }
    }
    if (s.keepText) s.text += new TextDecoder().decode(bytes);
    s.received += bytes.length;
    if (s.mode === "auto") {
      s.consumed = s.received; s.released = s.received;
      if (s.consumed - s.creditHanded >= s.window / 4) sendCredit(s, s.consumed - s.creditHanded);
    }
  }
  async function pump(s, rest) {
    let pending = rest;
    let type = null, need = 0, header = new Uint8Array();
    const feed = (chunk) => {
      let at = 0;
      while (at < chunk.length) {
        if (need > 0 && type === 0) {
          const n = Math.min(need, chunk.length - at);
          onData(s, chunk.subarray(at, at + n));
          at += n; need -= n;
          if (!need) type = null;
          continue;
        }
        if (type === null) { type = chunk[at++]; header = new Uint8Array(); if (type === 1) { s.peerFin = true; sendCredit(s, s.consumed - s.creditHanded); type = null; } continue; }
        const take = Math.min(4 - header.length, chunk.length - at);
        header = concat(header, chunk.subarray(at, at + take)); at += take;
        if (header.length < 4) continue;
        const value = new DataView(header.buffer).getUint32(0);
        if (type === 0) need = value;
        else if (type === 2) { s.sendCredit += value; type = null; }
        else throw new Error("unknown frame " + type);
      }
    };
    try {
      if (pending.length) feed(pending);
      for (;;) {
        wake(s); maybeFinish(s);
        const next = await s.reader.read();
        if (next.done) { s.end = endOf(s, type !== null); break; }
        feed(next.value);
      }
    } catch (e) {
      s.end = e && typeof e === "object" && "streamErrorCode" in e ? "reset:" + e.streamErrorCode : "error:" + String(e);
    }
    wake(s);
  }
  async function until(id, predicate, ms) {
    const s = streams.get(id);
    const test = new Function("s", "return " + predicate);
    const end = performance.now() + ms;
    while (!test(s)) {
      if (performance.now() > end) throw new Error("condition " + predicate + " not reached: " + JSON.stringify(status(id)));
      await new Promise((resolve) => { s.waiters.add(resolve); setTimeout(resolve, 20); });
    }
    return status(id);
  }
  async function write(id, seed, length) {
    const s = streams.get(id);
    const chunk = new Uint8Array(65536);
    for (let at = 0; at < length;) {
      if (s.end) throw new Error("stream ended during write: " + s.end);
      if (s.sendCredit === 0) { await until(id, "s.sendCredit > 0 || s.end", 30000); continue; }
      const n = Math.min(65536, s.sendCredit, length - at);
      const bytes = window.fillPayload(seed, at, chunk.subarray(0, n));
      s.sendCredit -= n; at += n;
      await s.writer.write(concat(concat(Uint8Array.of(0), u32(n)), bytes));
    }
  }
  async function writeText(id, text) {
    const s = streams.get(id);
    const bytes = new TextEncoder().encode(text);
    s.sendCredit -= bytes.length;
    await s.writer.write(concat(concat(Uint8Array.of(0), u32(bytes.length)), bytes));
  }
  function status(id) {
    const s = streams.get(id);
    return { received: s.received, released: s.released, creditHanded: s.creditHanded, sendCredit: s.sendCredit, peerWindow: s.peerWindow,
      peerFin: s.peerFin, mismatch: s.mismatch, end: s.end, text: s.text };
  }
  window.relay = {
    open, write, writeText, until, discovery,
    raw: async (id, bytes) => { await streams.get(id).writer.write(Uint8Array.from(bytes)).catch(() => {}); },
    fin: async (id) => { const s = streams.get(id); s.localFin = true; await s.writer.write(Uint8Array.of(1)); maybeFinish(s); },
    release: (id, bytes) => { const s = streams.get(id); const n = Math.min(bytes, s.received - s.consumed); s.consumed += n; s.released += n; sendCredit(s, s.consumed - s.creditHanded); maybeFinish(s); },
    resume: (id) => { const s = streams.get(id); s.mode = "auto"; s.consumed = s.received; s.released = s.received; sendCredit(s, s.consumed - s.creditHanded); maybeFinish(s); },
    status,
    closeSessions: async () => { sessions.clear(); for (const wt of Array.from(opened)) { try { wt.close(); } catch {} } opened.clear(); },
    closeSession: async (key) => { const pending = sessions.get(key); sessions.delete(key); (await pending?.catch(() => null))?.close(); },
  };
})()`;

/** What a page's Chromium net log shows about its WebTransport sessions. */
export interface WtNetLog {
  /** Client state transitions in order, e.g. `CONNECTING`, `CONNECTED`, `FAILED`. */
  readonly states: readonly string[];
  /** Frames received on the CONNECT request stream (stream 0): the server's response, if any. */
  readonly responseFrames: number;
}

/** Reads a net log written by a page opened with `netLog`, after that page closed. */
export async function readNetLog(file: string): Promise<WtNetLog> {
  const log = (await Bun.file(file).json()) as {
    constants: { logEventTypes: Record<string, number> };
    events: { type: number; params?: Record<string, unknown> }[];
  };
  const types = log.constants.logEventTypes;
  const changed = types.QUIC_SESSION_WEBTRANSPORT_CLIENT_STATE_CHANGED;
  const frame = types.QUIC_SESSION_STREAM_FRAME_RECEIVED;
  const states = log.events
    .filter((event) => event.type === changed)
    .map((event) => String(event.params?.next_state));
  const responseFrames = log.events.filter(
    (event) => event.type === frame && event.params?.stream_id === 0,
  ).length;
  return { states, responseFrames };
}

// An independent protocol v1 client for the WebSocket carrier, written from docs/reference.md
// ("TCP protocol v1"). It imports no relay code, so it can drive any server.
import { randomBytes } from "node:crypto";
import { connect, type Socket } from "node:net";
import { WebSocket } from "ws";
import type { RunningServer } from "../launcher.ts";
import { refuseLate, Tracked, waitFor, type Owner } from "./ownership.ts";
import { mint } from "./token.ts";

export interface OpenOptions {
  readonly token?: string;
  readonly window?: number;
  /** Origin header value(s); `null` sends none. */
  readonly origin?: string | readonly string[] | null;
  /** Raw first message instead of the JSON header. */
  readonly rawFirst?: string | Uint8Array;
  /** Sends the JSON header as a fragmented WebSocket text message. */
  readonly fragmented?: boolean;
  /** Credit mode: `auto` credits consumed bytes at a quarter window and on peer FIN. */
  readonly credit?: "auto" | "manual";
  /** Called before the header is sent, with the open socket. */
  readonly beforeHeader?: (ws: WebSocket) => void;
  /** Called right after the (unfragmented) header is sent, before any reply can arrive. */
  readonly afterHeader?: (ws: WebSocket) => void;
  readonly ms?: number;
}

export type OpenResult =
  | { readonly ok: true; readonly stream: WireStream; readonly reply: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly code: string;
      /** Close code of the carrier, when it closed. */
      readonly close?: number;
      readonly reply?: Record<string, unknown>;
      readonly closed: Promise<{ code: number; at: number }>;
    };

export interface CloseResult {
  readonly code: number;
  readonly reason: string;
  readonly at: number;
}

const sockets = new Tracked<WebSocket>("socket");

export function wsUrl(server: RunningServer): string {
  return server.endpoint.replace(/^http/, "ws") + "v1/tcp";
}

/** An open header's destination; `names` are a numeric `host`'s pinned-admission candidates. */
export interface OpenDestination {
  readonly host: string;
  readonly port: number;
  readonly names?: readonly string[];
}

/** Opens one stream (one WebSocket) and resolves after the open reply or a pre-open failure. */
export function open(
  server: RunningServer,
  destination: OpenDestination,
  options: OpenOptions = {},
): Promise<OpenResult> {
  const origin = options.origin === undefined ? server.origin : options.origin;
  const headers: Record<string, string | string[]> = {};
  if (typeof origin === "string") headers.Origin = origin;
  else if (origin) headers.Origin = origin.slice();
  refuseLate("socket");
  const ws = new WebSocket(wsUrl(server), { headers, perMessageDeflate: false });
  // Before tracking: a socket destroyed as a late arrival must not raise an unhandled error.
  ws.on("error", () => {});
  sockets.add(ws);
  ws.binaryType = "nodebuffer";
  const window = options.window ?? 262144;
  const closed = new Promise<{ code: number; at: number }>((resolve) =>
    ws.once("close", (code) => {
      sockets.delete(ws);
      resolve({ code, at: performance.now() });
    }),
  );
  ws.on("error", () => {});
  const ms = options.ms ?? 15_000;
  const reply = new Promise<OpenResult>((resolve) => {
    let settled = false;
    const done = (result: OpenResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.removeListener("message", onMessage);
      resolve(result);
    };
    const timer = setTimeout(() => {
      ws.terminate();
      done({ ok: false, code: "open-hang", closed });
    }, ms);
    ws.once("open", () => {
      options.beforeHeader?.(ws);
      if (options.rawFirst !== undefined) {
        ws.send(options.rawFirst);
        return;
      }
      const header = JSON.stringify({
        v: 1,
        token: options.token ?? mint(server.secret),
        host: destination.host,
        port: destination.port,
        ...(destination.names ? { names: destination.names } : {}),
        window,
      });
      if (!options.fragmented) {
        ws.send(header);
        options.afterHeader?.(ws);
        return;
      }
      ws.send(header.slice(0, 7), { fin: false });
      ws.send(header.slice(7, 20), { fin: false });
      ws.send(header.slice(20), { fin: true });
    });
    void closed.then(({ code }) =>
      done({ ok: false, code: "carrier-closed", close: code, closed }),
    );
    const onMessage = (data: Buffer, binary: boolean) => {
      if (binary) {
        done({ ok: false, code: "binary-before-reply", closed });
        return;
      }
      const reply = JSON.parse(data.toString()) as Record<string, unknown>;
      if (reply.ok !== true) {
        done({ ok: false, code: String(reply.code), reply, closed });
        return;
      }
      const stream = new WireStream(
        ws,
        window,
        Number(reply.window),
        options.credit ?? "auto",
        closed,
      );
      done({ ok: true, stream, reply });
    };
    ws.on("message", onMessage);
  });
  return waitFor("open", () => reply);
}

/** One open stream with explicit receive accounting. */
export class WireStream {
  readonly carrier = "websocket" as const;
  /** Credit the peer granted us that we have not used. */
  sendCredit: number;
  /** Cumulative payload received. */
  received = 0;
  /** Cumulative payload released to the consumer (credited or eligible for credit). */
  released = 0;
  /** Cumulative credit sent to the peer. */
  creditHanded = 0;
  /** Cumulative payload sent. */
  sent = 0;
  /** Every CREDIT increment the peer sent, in order, with when it arrived. */
  readonly creditFrames: { readonly bytes: number; readonly at: number }[] = [];
  /** Highest received-but-uncredited count. Never above our advertised window. */
  maxUncredited = 0;
  peerFin = false;
  localFin = false;
  readonly closed: Promise<CloseResult>;
  private consumed = 0;
  private waiters = new Set<() => void>();
  private onData: (bytes: Uint8Array) => void = () => {};
  private isClosed = false;
  constructor(
    readonly ws: WebSocket,
    readonly window: number,
    readonly peerWindow: number,
    private mode: "auto" | "manual",
    carrierClosed: Promise<{ code: number; at: number }>,
  ) {
    this.sendCredit = peerWindow;
    this.closed = new Promise((resolve) => {
      ws.once("close", (code, reason) => {
        this.isClosed = true;
        this.wake();
        resolve({ code, reason: reason.toString(), at: performance.now() });
      });
    });
    void carrierClosed;
    ws.on("message", (data: Buffer, binary: boolean) => this.frame(data, binary));
  }
  /** Bytes received and not yet credited to the peer. */
  get uncredited(): number {
    return this.received - this.creditHanded;
  }
  get isOpen(): boolean {
    return !this.isClosed && this.ws.readyState === WebSocket.OPEN;
  }
  setReader(onData: (bytes: Uint8Array) => void): void {
    this.onData = onData;
  }
  /** Manual mode: releases `bytes` of received payload to the consumer and credits them now. */
  release(bytes: number): void {
    const amount = Math.min(bytes, this.received - this.consumed);
    this.consumed += amount;
    this.released += amount;
    this.credit(this.consumed - this.creditHanded);
  }
  /** Switches to automatic credit and releases everything received. */
  resume(): void {
    this.mode = "auto";
    this.release(Infinity);
  }
  private frame(data: Buffer, binary: boolean): void {
    if (!binary) throw new Error("text message after open");
    const type = data[0];
    if (type === 0) {
      const bytes = new Uint8Array(data.buffer, data.byteOffset + 1, data.length - 1);
      this.received += bytes.length;
      this.maxUncredited = Math.max(this.maxUncredited, this.uncredited);
      this.onData(bytes);
      if (this.mode === "auto") {
        this.consumed = this.received;
        this.released = this.received;
        if (this.consumed - this.creditHanded >= this.window / 4)
          this.credit(this.consumed - this.creditHanded);
      }
    } else if (type === 1) {
      this.peerFin = true;
      // Peer-FIN flush: credit every consumed byte at once (S0 clarification).
      this.credit(this.consumed - this.creditHanded);
    } else if (type === 2) {
      const bytes = data.readUInt32BE(1);
      this.sendCredit += bytes;
      this.creditFrames.push({ bytes, at: performance.now() });
    }
    this.wake();
  }
  private credit(bytes: number): void {
    if (bytes <= 0 || !this.isOpen) return;
    const frame = Buffer.alloc(5);
    frame[0] = 2;
    frame.writeUInt32BE(bytes, 1);
    this.ws.send(frame);
    this.creditHanded += bytes;
  }
  private wake(): void {
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }
  /** Waits for a condition re-checked on every frame and close, with a hang cap. */
  until(predicate: () => boolean, ms = 10_000, label = "stream condition"): Promise<void> {
    return waitFor(`stream.until: ${label}`, async () => {
      const end = performance.now() + ms;
      while (!predicate()) {
        const remaining = end - performance.now();
        if (remaining <= 0) throw new Error(`${label} not reached in ${ms} ms`);
        await Promise.race([
          new Promise<void>((resolve) => this.waiters.add(resolve)),
          Bun.sleep(Math.min(remaining, 50)),
        ]);
      }
    });
  }
  /** Sends bytes as DATA frames of at most 64 KiB, waiting for credit. */
  write(bytes: Uint8Array, ms = 30_000): Promise<void> {
    return waitFor("stream.write", () => this.send(bytes, ms));
  }
  private async send(bytes: Uint8Array, ms: number): Promise<void> {
    for (let at = 0; at < bytes.length;) {
      if (!this.isOpen) throw new Error("carrier closed during write");
      if (this.sendCredit === 0) {
        await this.until(() => this.sendCredit > 0 || !this.isOpen, ms, "send credit");
        continue;
      }
      const length = Math.min(65536, this.sendCredit, bytes.length - at);
      const frame = Buffer.alloc(length + 1);
      frame.set(bytes.subarray(at, at + length), 1);
      this.ws.send(frame);
      this.sendCredit -= length;
      this.sent += length;
      at += length;
    }
  }
  fin(): void {
    this.localFin = true;
    this.ws.send(Uint8Array.of(1));
  }
  /**
   * Resolves once the relay has read every message sent before it. The relay reads carrier frames
   * in order and answers a ping only after it has handled the messages ahead of it.
   */
  async barrier(ms = 10_000): Promise<void> {
    const token = Buffer.from(crypto.randomUUID());
    const answered = new Promise<boolean>((resolve) => {
      const onPong = (data: Buffer) => {
        if (!token.equals(data)) return;
        this.ws.off("pong", onPong);
        resolve(true);
      };
      this.ws.on("pong", onPong);
    });
    this.ws.ping(token);
    const pong = await waitFor("stream.barrier", () =>
      Promise.race([answered, Bun.sleep(ms).then(() => false)]),
    );
    if (!pong) throw new Error(`no pong within ${ms} ms`);
  }
  /** Sends a raw binary or text message (protocol violation rows). */
  raw(message: Uint8Array | string): void {
    this.ws.send(message);
  }
  terminate(): void {
    this.ws.terminate();
  }
  /** Resolves with the close, or fails after `ms`. */
  async close(ms = 10_000): Promise<CloseResult> {
    const result = await waitFor("stream.close", () =>
      Promise.race([this.closed, Bun.sleep(ms).then(() => undefined)]),
    );
    if (!result) throw new Error(`stream did not close within ${ms} ms`);
    return result;
  }
}

/**
 * Records a WebSocket another route's client opened against the current row, so teardown
 * terminates it with the row's TCP sockets. Resolves with its close.
 */
export function trackSocket(ws: WebSocket): Promise<CloseResult> {
  refuseLate("socket");
  // Before tracking: a socket destroyed as a late arrival must not raise an unhandled error.
  ws.on("error", () => {});
  sockets.add(ws);
  return new Promise<CloseResult>((resolve) =>
    ws.once("close", (code, reason) => {
      sockets.delete(ws);
      resolve({ code, reason: reason.toString(), at: performance.now() });
    }),
  );
}

/** Terminates the sockets `owner` still holds (all without an owner). Returns how many. */
export function terminateAll(owner?: Owner): number {
  const open = sockets.take(owner);
  for (const ws of open) ws.terminate();
  const raw = rawSockets.take(owner);
  for (const socket of raw) socket.destroy();
  return open.length + raw.length;
}

const rawSockets = new Tracked<Socket>("socket");

/** A client frame: FIN set and masked (RFC 6455 section 5.2). Payloads under 64 KiB. */
function clientFrame(opcode: number, payload: Uint8Array): Buffer {
  const short = payload.length < 126;
  const head = Buffer.alloc(short ? 6 : 8);
  head[0] = 0x80 | opcode;
  head[1] = 0x80 | (short ? payload.length : 126);
  if (!short) head.writeUInt16BE(payload.length, 2);
  const mask = randomBytes(4);
  mask.copy(head, head.length - 4);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i]! ^= mask[i % 4]!;
  return Buffer.concat([head, body]);
}

/** One complete server frame at the start of `buffer`, if it holds one. Server frames are unmasked. */
function serverFrame(
  buffer: Buffer,
): { opcode: number; payload: Buffer; size: number } | undefined {
  if (buffer.length < 2) return undefined;
  const short = buffer[1]! & 0x7f;
  const offset = short === 126 ? 4 : short === 127 ? 10 : 2;
  if (buffer.length < offset) return undefined;
  const length =
    short === 126
      ? buffer.readUInt16BE(2)
      : short === 127
        ? Number(buffer.readBigUInt64BE(2))
        : short;
  if (buffer.length < offset + length) return undefined;
  const payload = buffer.subarray(offset, offset + length);
  return { opcode: buffer[0]! & 0x0f, payload, size: offset + length };
}

export type EarlyOpen =
  | { readonly reply: Record<string, unknown> }
  | { readonly close: number | undefined };

/**
 * Upgrades a raw TCP connection, then writes the JSON header and a binary message of `early` in
 * one socket write, so the server reads both before it can reply. Resolves with the server's first
 * message: the open reply, or the close code (undefined when the connection ends without one).
 */
export async function openWithEarlyInput(
  server: RunningServer,
  destination: { host: string; port: number },
  early: Uint8Array,
  ms = 15_000,
): Promise<EarlyOpen> {
  refuseLate("socket");
  const url = new URL(wsUrl(server));
  const socket = connect({ host: url.hostname, port: Number(url.port) });
  rawSockets.add(socket);
  socket.on("error", () => {});
  let buffered = Buffer.alloc(0);
  let ended = false;
  let wake = () => {};
  socket.on("data", (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    wake();
  });
  socket.on("close", () => {
    ended = true;
    wake();
  });
  const timer = setTimeout(() => socket.destroy(), ms);
  const more = () => new Promise<void>((resolve) => (wake = resolve));
  try {
    socket.write(
      `GET ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\nUpgrade: websocket\r\n` +
        `Connection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n` +
        `Sec-WebSocket-Version: 13\r\nOrigin: ${server.origin}\r\n\r\n`,
    );
    while (!ended && !buffered.includes("\r\n\r\n")) await more();
    const end = buffered.indexOf("\r\n\r\n");
    if (end < 0 || !buffered.subarray(0, end).toString().startsWith("HTTP/1.1 101"))
      throw new Error(`upgrade refused: ${buffered.subarray(0, 200).toString()}`);
    buffered = buffered.subarray(end + 4);
    const header = JSON.stringify({
      v: 1,
      token: mint(server.secret),
      host: destination.host,
      port: destination.port,
      window: 262144,
    });
    socket.write(
      Buffer.concat([clientFrame(1, new TextEncoder().encode(header)), clientFrame(2, early)]),
    );
    return await firstMessage();
  } finally {
    clearTimeout(timer);
    socket.destroy();
    rawSockets.delete(socket);
  }

  async function firstMessage(): Promise<EarlyOpen> {
    for (;;) {
      const frame = serverFrame(buffered);
      if (!frame && ended) return { close: undefined };
      if (!frame) {
        await more();
        continue;
      }
      buffered = buffered.subarray(frame.size);
      if (frame.opcode === 1) return { reply: JSON.parse(frame.payload.toString()) };
      if (frame.opcode === 8)
        return { close: frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005 };
    }
  }
}

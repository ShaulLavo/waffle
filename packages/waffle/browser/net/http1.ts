// Just enough HTTP/1.1 for preview connections: serialize a browser request into the bytes a guest
// server reads, and parse the bytes it writes back into a response head plus a body stream.

import { HttpMethod } from "./net-constants.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Headers the bridge sets itself (framing and connection management). */
const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "keep-alive",
  "content-length",
  "transfer-encoding",
  "upgrade",
]);

export interface PreviewRequest {
  method: string;
  /** Path and query, like "/api?x=1". */
  target: string;
  headers: [string, string][];
  body: Uint8Array | null;
}

/** `GET /path HTTP/1.1` + headers + body. One request per connection (`Connection: close`). */
export function serializeRequest(req: PreviewRequest, host: string): Uint8Array {
  const lines = [`${req.method} ${req.target} HTTP/1.1`, `host: ${host}`];
  for (const [name, value] of req.headers) {
    if (!HOP_BY_HOP.has(name.toLowerCase())) lines.push(`${name}: ${value}`);
  }
  const body = req.body ?? new Uint8Array();
  if (body.length > 0 || (req.method !== HttpMethod.Get && req.method !== HttpMethod.Head))
    lines.push(`content-length: ${body.length}`);
  lines.push("connection: close", "", "");
  const head = encoder.encode(lines.join("\r\n"));
  const out = new Uint8Array(head.length + body.length);
  out.set(head);
  out.set(body, head.length);
  return out;
}

/** Upgrade requests retain Connection and Upgrade fields and have no synthesized body framing. */
export function serializeUpgrade(
  request: Pick<PreviewRequest, "method" | "target" | "headers">,
  host: string,
): Uint8Array {
  const lines = [`${request.method} ${request.target} HTTP/1.1`, `Host: ${host}`];
  for (const [name, value] of request.headers) {
    if (name.toLowerCase() !== "host") lines.push(`${name}: ${value}`);
  }
  lines.push("", "");
  return encoder.encode(lines.join("\r\n"));
}

export interface ResponseHead {
  status: number;
  statusText: string;
  headers: [string, string][];
}

export interface ResponseSink {
  head(head: ResponseHead): void;
  data(chunk: Uint8Array<ArrayBuffer>): void | Promise<void>;
  end(): void;
  error(message: string): void;
}

type State =
  | "head"
  | "length"
  | "chunk-size"
  | "chunk-data"
  | "chunk-crlf"
  | "trailers"
  | "close"
  | "done";

const NO_BODY = new Set([204, 304]);
const MAX_HEAD_BYTES = 64 * 1024;
const MAX_CHUNK_LINE_BYTES = 8 * 1024;
const MAX_TRAILER_BYTES = 64 * 1024;
const MIN_STORE_BYTES = 128;
const EMPTY = new Uint8Array(0);

/** Incremental HTTP/1.1 response parser. Feed it with `push`, then `end` when the connection closes. */
export class ResponseParser {
  private pending: Uint8Array = EMPTY;
  /** Owned storage for unfinished metadata; within one push `pending` may view caller bytes. */
  private store: Uint8Array = EMPTY;
  /** Leading `pending` bytes already searched for the current delimiter. */
  private scanned = 0;
  private state: State = "head";
  private remaining = 0;
  private trailerBytes = 0;

  constructor(
    private sink: ResponseSink,
    /** Responses to HEAD have no body whatever their headers say. */
    private isHead = false,
  ) {}

  get done(): boolean {
    return this.state === "done";
  }

  push(bytes: Uint8Array): void {
    if (this.state === "done") return;
    try {
      while (bytes.length > 0 && !this.done) {
        // Recheck framing after each bounded metadata slice; body delivery has no byte cap.
        const count = this.inputCount(bytes.length);
        this.append(bytes.subarray(0, count));
        bytes = bytes.subarray(count);
        this.process();
      }
      this.retain();
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err));
    }
  }

  private inputCount(available: number): number {
    let limit = available;
    switch (this.state) {
      case "length":
      case "chunk-data":
        limit = this.remaining;
        break;
      case "head":
        limit = MAX_HEAD_BYTES - this.pending.length;
        break;
      case "chunk-size":
        limit = MAX_CHUNK_LINE_BYTES - this.pending.length;
        break;
      case "trailers":
        limit = MAX_TRAILER_BYTES - this.trailerBytes - this.pending.length;
        break;
      case "chunk-crlf":
        limit = 2 - this.pending.length;
        break;
    }
    if (limit === 0) throw new Error(`${this.state} metadata limit exceeded`);
    return Math.min(available, limit);
  }

  private append(bytes: Uint8Array): void {
    const kept = this.pending.length;
    if (kept === 0) {
      // Pending bytes must be fixed and unshared; a fixed caller view is decoded in place.
      this.pending = isSpecialBacking(bytes.buffer) ? new Uint8Array(bytes) : bytes;
      return;
    }
    const owned = this.pending.buffer === this.store.buffer;
    if (!owned || this.pending.byteOffset + kept + bytes.length > this.store.length)
      this.moveToStore(kept + bytes.length);
    const start = this.pending.byteOffset;
    this.store.set(bytes, start + kept);
    this.pending = this.store.subarray(start, start + kept + bytes.length);
  }

  /** A short unfinished line must not retain a caller's or a coalesced body's backing buffer. */
  private retain(): void {
    const length = this.pending.length;
    if (length === 0) {
      this.pending = this.store = EMPTY;
      return;
    }
    if (this.pending.buffer !== this.store.buffer || this.store.length > storeCeiling(length))
      this.moveToStore(length);
  }

  /** Moves `pending` to the front of owned storage with room for `size` bytes. */
  private moveToStore(size: number): void {
    // Leaving at least `size` bytes free keeps fragmented metadata linear; metadata ceilings
    // bound `size`, so the store never exceeds twice the largest ceiling.
    const capacity = this.store.length;
    const store =
      capacity >= size * 2 && capacity <= storeCeiling(size)
        ? this.store
        : new Uint8Array(Math.max(size * 2, MIN_STORE_BYTES));
    store.set(this.pending);
    this.pending = store.subarray(0, this.pending.length);
    this.store = store;
  }

  private consume(count: number): void {
    this.pending = this.pending.subarray(count);
    this.scanned = 0;
  }

  /** The guest closed the connection. */
  end(): void {
    if (this.state === "done") return;
    if (this.state === "close") return this.finish();
    this.fail(
      this.state === "head"
        ? "the server closed the connection without a response"
        : "the server closed the connection mid-response",
    );
  }

  private process(): void {
    for (;;) {
      const progressed = this.step();
      if (!progressed || this.state === "done") return;
    }
  }

  /** Handles what it can in the current state; false when more bytes are needed. */
  private step(): boolean {
    switch (this.state) {
      case "head":
        return this.parseHead();
      case "length":
        return this.passBody();
      case "close":
        return this.passBody();
      case "chunk-size":
        return this.parseChunkSize();
      case "chunk-data":
        return this.passBody();
      case "chunk-crlf":
        return this.skipCrlf();
      case "trailers":
        return this.skipTrailers();
      case "done":
        return false;
    }
  }

  private metadataEnd(limit: number, delimiterBytes = 2): number {
    const bytes = this.pending.subarray(0, limit);
    // Resume after bytes already searched; a delimiter may straddle the previous end.
    const from = Math.max(0, this.scanned - delimiterBytes + 1);
    const end = delimiterBytes === 4 ? indexOfCrlfCrlf(bytes, from) : indexOfCrlf(bytes, from);
    if (end >= 0) return end;
    this.scanned = bytes.length;
    if (this.pending.length > limit) throw new Error(`${this.state} metadata limit exceeded`);
    return -1;
  }

  private parseHead(): boolean {
    const end = this.metadataEnd(MAX_HEAD_BYTES, 4);
    if (end < 0) return false;
    const text = decoder.decode(this.pending.subarray(0, end));
    this.consume(end + 4);
    const [statusLine = "", ...headerLines] = text.split("\r\n");
    const match = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(statusLine);
    if (!match)
      throw new Error(`malformed status line: ${JSON.stringify(statusLine.slice(0, 80))}`);
    const status = Number(match[1]);
    const headers: [string, string][] = [];
    for (const line of headerLines) {
      const colon = line.indexOf(":");
      const name = line.slice(0, colon);
      const value = line.slice(colon + 1);
      if (
        colon <= 0 ||
        !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) ||
        !/^[\t\x20-\x7e\u0080-\u{10ffff}]*$/u.test(value)
      )
        throw new Error("malformed response header");
      headers.push([name.toLowerCase(), value.replace(/^[ \t]+|[ \t]+$/g, "")]);
    }
    // Interim responses (100 Continue, 103 Early Hints) precede the real one.
    if (status >= 100 && status < 200 && status !== 101) return true;
    this.sink.head({ status, statusText: match[2] ?? "", headers });
    this.state = this.bodyFraming(status, headers);
    if (this.state === "done") this.finish();
    return true;
  }

  private bodyFraming(status: number, headers: [string, string][]): State {
    if (this.isHead || NO_BODY.has(status) || status < 200) return "done";
    const get = (name: string) => headers.find(([n]) => n === name)?.[1];
    if (get("transfer-encoding")?.toLowerCase().includes("chunked")) return "chunk-size";
    const length = get("content-length");
    if (length === undefined) return "close";
    this.remaining = Number(length);
    if (!Number.isSafeInteger(this.remaining) || this.remaining < 0)
      throw new Error(`bad content-length: ${length}`);
    return this.remaining === 0 ? "done" : "length";
  }

  /** Passes body bytes through: all of them (until close), or up to `remaining`. */
  private passBody(): boolean {
    if (this.pending.length === 0) return false;
    const bounded = this.state !== "close";
    const count = bounded ? Math.min(this.remaining, this.pending.length) : this.pending.length;
    this.sink.data(this.pending.slice(0, count));
    this.consume(count);
    if (!bounded) return false;
    this.remaining -= count;
    if (this.remaining > 0) return false;
    if (this.state === "chunk-data") this.state = "chunk-crlf";
    else this.finish();
    return true;
  }

  private parseChunkSize(): boolean {
    const eol = this.metadataEnd(MAX_CHUNK_LINE_BYTES);
    if (eol < 0) return false;
    const line = decoder.decode(this.pending.subarray(0, eol));
    this.consume(eol + 2);
    const token = line.split(";", 1)[0]!.trim();
    const size = /^[0-9a-f]+$/i.test(token) ? Number.parseInt(token, 16) : NaN;
    if (!Number.isSafeInteger(size))
      throw new Error(`bad chunk size: ${JSON.stringify(line.slice(0, 40))}`);
    this.remaining = size;
    this.state = size === 0 ? "trailers" : "chunk-data";
    return true;
  }

  private skipCrlf(): boolean {
    if (this.pending.length < 2) return false;
    if (this.pending[0] !== 13 || this.pending[1] !== 10)
      throw new Error("bad chunk terminator: expected CRLF");
    this.consume(2);
    this.state = "chunk-size";
    return true;
  }

  private skipTrailers(): boolean {
    const eol = this.metadataEnd(MAX_TRAILER_BYTES - this.trailerBytes);
    if (eol < 0) return false;
    this.trailerBytes += eol + 2;
    this.consume(eol + 2);
    if (eol === 0) this.finish();
    return true;
  }

  private finish(): void {
    this.state = "done";
    this.pending = this.store = EMPTY;
    this.scanned = 0;
    this.sink.end();
  }

  private fail(message: string): void {
    if (this.state === "done") return;
    this.state = "done";
    this.pending = this.store = EMPTY;
    this.scanned = 0;
    this.sink.error(message);
  }
}

/** Largest store a `size`-byte tail may keep, so a short line does not pin a long head's. */
function storeCeiling(size: number): number {
  return Math.max(size, MIN_STORE_BYTES) * 8;
}

function isSpecialBacking(buffer: ArrayBufferLike): boolean {
  return (
    Reflect.get(buffer, "resizable") === true ||
    Object.prototype.toString.call(buffer) === "[object SharedArrayBuffer]"
  );
}

function indexOfCrlf(bytes: Uint8Array, from: number): number {
  for (let i = from; i + 1 < bytes.length; i++)
    if (bytes[i] === 13 && bytes[i + 1] === 10) return i;
  return -1;
}

function indexOfCrlfCrlf(bytes: Uint8Array, from: number): number {
  for (let i = from; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10)
      return i;
  }
  return -1;
}

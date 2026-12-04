// A bench endpoint process: a target or a protocol v1 client, each in its own process so the
// coordinator measures its CPU apart from the server's. Received bytes are hashed in a worker
// thread, off the receive loop. The measured interval ends at the last payload byte: a receiver
// emits `last` when its expected byte count has arrived, a sender when it wrote its last byte, each
// with its own CPU and the server's sampled at that moment. EOF, close and the digest are reported
// afterwards in `done` and checked separately. Talks to the coordinator in JSON lines (stdout) and
// commands (stdin: `go <server pid>`, answered with `armed`).
//
//   bun endpoint.ts target sink [<bytes>]           (`last` once <bytes> arrived on a connection)
//   bun endpoint.ts target push <seed> <bytes>      (pushes after the client's one-byte request)
//   bun endpoint.ts client up|down <seed> <bytes>   (BENCH_URL, BENCH_ORIGIN, BENCH_TOKEN,
//   bun endpoint.ts client latency|burst <count> <seconds>
//                                                   BENCH_HOST, BENCH_PORT, BENCH_WINDOW)
//     (rounds of <count> opens, sequential or at once, until <seconds> have passed since go)
//
// BENCH_FIN_DELAY_MS holds a sender's FIN back after its last byte: a control proving that FIN
// and close are outside the measured interval.
//
// The client speaks the WebSocket carrier with the runtime's built-in WebSocket. It imports no
// relay code.
import { createServer, type Socket } from "node:net";
import type { HasherMessage } from "./hasher.ts";
import { BLOCK, FRAME, benchBlock, benchFrame, processCpu } from "./stream.ts";
import { describe } from "../support/describe.ts";

const [role, mode, ...rest] = process.argv.slice(2);
const now = () => performance.timeOrigin + performance.now();
const emit = (value: object) => process.stdout.write(JSON.stringify(value) + "\n");
const finDelay = Number(process.env.BENCH_FIN_DELAY_MS ?? 0);

/** Resolves with the server's pid on the coordinator's `go` line. */
const go = new Promise<number>((resolve) => {
  let buffered = "";
  process.stdin.on("data", (chunk: Buffer) => {
    buffered += chunk.toString();
    const match = /^go (\d+)$/m.exec(buffered);
    if (match) resolve(Number(match[1]));
  });
});
let serverPid = 0;
void go.then((pid) => {
  serverPid = pid;
  emit({ event: "armed" });
});

/** The end of the measured interval for this endpoint: now, its CPU and the server's. */
function last(extra: object = {}): void {
  const at = now();
  emit({
    event: "last",
    ...extra,
    at,
    self: processCpu(process.pid),
    server: processCpu(serverPid),
  });
}

const later = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function hasher() {
  const worker = new Worker(new URL("./hasher.ts", import.meta.url).href);
  const pending = new Map<number, (digest: string) => void>();
  worker.onmessage = (event: MessageEvent<{ id: number; digest: string }>) => {
    pending.get(event.data.id)?.(event.data.digest);
    pending.delete(event.data.id);
  };
  return {
    update(id: number, buffer: ArrayBuffer, offset: number) {
      const message: HasherMessage = { id, buffer, offset };
      worker.postMessage(message, [buffer]);
    },
    digest(id: number): Promise<string> {
      const message: HasherMessage = { id, end: true };
      return new Promise((resolve) => {
        pending.set(id, resolve);
        worker.postMessage(message);
      });
    },
  };
}

/**
 * A socket chunk's buffer, ready to transfer to the hasher. The runtime hands each chunk its own
 * ArrayBuffer, which moves without a copy; a chunk sharing a pooled buffer is copied first. The
 * copy was a quarter of the sink's main-thread time against a fast server.
 */
function own(chunk: Buffer): ArrayBuffer {
  const whole = chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength;
  return whole && chunk.buffer instanceof ArrayBuffer ? chunk.buffer : new Uint8Array(chunk).buffer;
}

function sink(expected: number): void {
  const hashing = hasher();
  let next = 0;
  const server = createServer({ allowHalfOpen: true, noDelay: true }, (socket) => {
    const id = next++;
    let bytes = 0;
    socket.on("data", (chunk: Buffer) => {
      const before = bytes;
      bytes += chunk.length;
      hashing.update(id, own(chunk), 0);
      if (expected > 0 && before < expected && bytes >= expected) last({ id });
    });
    socket.on("end", () => {
      const finAt = now();
      socket.end();
      void hashing
        .digest(id)
        .then((digest) => emit({ event: "done", id, bytes, eof: true, finAt, digest }));
    });
    socket.on("error", (error) => emit({ event: "error", id, error: String(error) }));
  });
  listen(server);
}

function push(seed: number, length: number): void {
  const block = benchBlock(seed);
  const server = createServer({ allowHalfOpen: true, noDelay: true }, (socket) => {
    socket.once("data", () => pump(socket, block, length));
    socket.on("end", () => {});
    socket.on("close", () => emit({ event: "done", sent: length }));
    socket.on("error", (error) => emit({ event: "error", error: String(error) }));
  });
  listen(server);
}

function pump(socket: Socket, block: Uint8Array, length: number): void {
  let offset = 0;
  const write = () => {
    while (offset < length) {
      const chunk = Buffer.allocUnsafe(Math.min(BLOCK, length - offset));
      for (let at = 0; at < chunk.length; at += FRAME)
        benchFrame(block, offset + at, chunk.subarray(at, Math.min(chunk.length, at + FRAME)));
      offset += chunk.length;
      const flushed = socket.write(chunk);
      if (offset >= length) break;
      if (!flushed) return void socket.once("drain", write);
    }
    last();
    void later(finDelay).then(() => socket.end());
  };
  write();
}

function listen(server: ReturnType<typeof createServer>): void {
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("listen failed");
    emit({ event: "ready", port: address.port });
  });
}

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

interface Carrier {
  readonly ws: WebSocket;
  readonly peerWindow: number;
  readonly openMs: number;
  readonly closed: Promise<number>;
}

/** Opens one stream: WebSocket, open header, open reply. */
async function connect(window: number): Promise<Carrier> {
  const started = now();
  const ws = new WebSocket(env("BENCH_URL"), {
    headers: { Origin: env("BENCH_ORIGIN") },
  } as unknown as string[]);
  ws.binaryType = "arraybuffer";
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener("close", (e) => resolve(e.code)),
  );
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("websocket error")), { once: true });
  });
  ws.send(
    JSON.stringify({
      v: 1,
      token: env("BENCH_TOKEN"),
      host: env("BENCH_HOST"),
      port: Number(env("BENCH_PORT")),
      window,
    }),
  );
  const reply = await new Promise<{ ok: boolean; window: number; code?: string }>((resolve) =>
    ws.addEventListener("message", (event) => resolve(JSON.parse(String(event.data))), {
      once: true,
    }),
  );
  if (!reply.ok) throw new Error(`open refused: ${reply.code}`);
  return { ws, peerWindow: reply.window, openMs: now() - started, closed };
}

const credit = (bytes: number) => {
  const frame = new Uint8Array(5);
  frame[0] = 2;
  new DataView(frame.buffer).setUint32(1, bytes);
  return frame;
};

/**
 * One DATA message carrying `bytes` of the stamped frame in `frame` (type byte at 0) from
 * `offset`: the frame itself when it goes whole, else a copy into `piece`.
 */
function dataMessage(
  frame: Uint8Array<ArrayBuffer>,
  piece: Uint8Array<ArrayBuffer>,
  offset: number,
  bytes: number,
  size: number,
): Uint8Array<ArrayBuffer> {
  if (offset === 0 && bytes === size) return frame.subarray(0, 1 + size);
  piece.set(frame.subarray(1 + offset, 1 + offset + bytes), 1);
  return piece.subarray(0, 1 + bytes);
}

async function upload(carrier: Carrier, seed: number, length: number) {
  const block = benchBlock(seed);
  let sendCredit = carrier.peerWindow;
  let wake = () => {};
  carrier.ws.addEventListener("message", (event) => {
    const bytes = new Uint8Array(event.data as ArrayBuffer);
    if (bytes[0] === 2) sendCredit += new DataView(bytes.buffer).getUint32(1);
    wake();
  });
  // send() copies the frame out, so one buffer serves every frame. A payload frame is stamped at
  // its absolute offset (stream.ts), then sent in as many DATA messages as the credit allows: a
  // receiver may hold back credit below a quarter of its window, so with a window of one frame,
  // waiting for a whole frame of credit could wait forever.
  const scratch = new Uint8Array(1 + FRAME);
  const piece = new Uint8Array(1 + FRAME);
  for (let sent = 0; sent < length;) {
    const size = Math.min(FRAME, length - sent);
    benchFrame(block, sent, scratch.subarray(1, 1 + size));
    for (let offset = 0; offset < size;) {
      while (sendCredit <= 0) await new Promise<void>((resolve) => (wake = resolve));
      const bytes = Math.min(size - offset, sendCredit);
      carrier.ws.send(dataMessage(scratch, piece, offset, bytes, size));
      sendCredit -= bytes;
      offset += bytes;
    }
    sent += size;
  }
  last();
  await later(finDelay);
  carrier.ws.send(Uint8Array.of(1));
  return { closeCode: await carrier.closed };
}

async function download(carrier: Carrier, window: number, expected: number) {
  const hashing = hasher();
  let received = 0;
  let credited = 0;
  let fin = false;
  let finAt = 0;
  carrier.ws.addEventListener("message", (event) => {
    const buffer = event.data as ArrayBuffer;
    const type = new Uint8Array(buffer, 0, 1)[0];
    if (type === 0) {
      const before = received;
      received += buffer.byteLength - 1;
      hashing.update(0, buffer, 1);
      if (before < expected && received >= expected) last();
      if (received - credited >= window / 4) {
        carrier.ws.send(credit(received - credited));
        credited = received;
      }
      return;
    }
    if (type !== 1) return;
    fin = true;
    finAt = now();
    if (received > credited) carrier.ws.send(credit(received - credited));
    credited = received;
    carrier.ws.send(Uint8Array.of(1));
  });
  // The push target starts on this one-byte request, after the coordinator's go.
  carrier.ws.send(Uint8Array.of(0, 0x47));
  const closeCode = await carrier.closed;
  return { closeCode, bytes: received, fin, finAt, digest: await hashing.digest(0) };
}

async function opens(kind: "latency" | "burst", count: number, seconds: number, window: number) {
  const once = async () => {
    const carrier = await connect(window);
    carrier.ws.send(Uint8Array.of(1));
    const code = await carrier.closed;
    if (code !== 1000) throw new Error(`close ${code}`);
    return carrier.openMs;
  };
  await go;
  const started = now();
  let times: number[] = [];
  let rounds = 0;
  while (rounds === 0 || now() - started < seconds * 1000) {
    times = times.concat(await round(kind, count, once));
    rounds++;
  }
  return { times, rounds };
}

/** One round: `count` opens one after another, or all at once. */
async function round(
  kind: "latency" | "burst",
  count: number,
  once: () => Promise<number>,
): Promise<number[]> {
  if (kind === "burst") return Promise.all(Array.from({ length: count }, once));
  const times: number[] = [];
  for (let i = 0; i < count; i++) times.push(await once());
  return times;
}

async function client(): Promise<void> {
  const window = Number(env("BENCH_WINDOW"));
  if (mode === "latency" || mode === "burst") {
    emit({ event: "ready" });
    emit({ event: "done", ...(await opens(mode, Number(rest[0]), Number(rest[1]), window)) });
    return;
  }
  const carrier = await connect(window);
  emit({ event: "ready" });
  await go;
  const result =
    mode === "up"
      ? await upload(carrier, Number(rest[0]), Number(rest[1]))
      : await download(carrier, window, Number(rest[1]));
  emit({ event: "done", ...result });
}

if (role === "target" && mode === "sink") sink(Number(rest[0] ?? 0));
else if (role === "target" && mode === "push") push(Number(rest[0]), Number(rest[1]));
else if (role === "client")
  client().catch((error) => {
    emit({ event: "error", error: describe(error) });
    process.exit(1);
  });
else throw new TypeError(`unknown endpoint ${role} ${mode}`);

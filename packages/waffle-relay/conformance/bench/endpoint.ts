// A bench endpoint process: a target or a protocol v1 client, each in its own process so the
// coordinator measures its CPU apart from the server's. Received bytes are hashed in a worker
// thread, off the receive loop; the receiver records when the last byte arrived and reports the
// digest afterwards. Talks to the coordinator in JSON lines (stdout) and commands (stdin: go).
//
//   bun endpoint.ts target sink
//   bun endpoint.ts target push <seed> <bytes>      (pushes after the client's one-byte request)
//   bun endpoint.ts client up|down <seed> <bytes>   (BENCH_URL, BENCH_ORIGIN, BENCH_TOKEN,
//   bun endpoint.ts client latency|burst <count>     BENCH_HOST, BENCH_PORT, BENCH_WINDOW)
//
// The client speaks the WebSocket carrier with the runtime's built-in WebSocket. It imports no
// relay code.
import { createServer, type Socket } from "node:net";
import type { HasherMessage } from "./hasher.ts";
import { BLOCK, FRAME, benchBlock, benchFrame } from "./stream.ts";

const [role, mode, ...rest] = process.argv.slice(2);
const now = () => performance.timeOrigin + performance.now();
const emit = (value: object) => process.stdout.write(JSON.stringify(value) + "\n");

/** Resolves on the coordinator's `go` line. */
const go = new Promise<void>((resolve) => {
  let buffered = "";
  process.stdin.on("data", (chunk: Buffer) => {
    buffered += chunk.toString();
    if (buffered.includes("go\n")) resolve();
  });
});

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

/** A private copy of a socket chunk, so its buffer can be transferred. */
function own(chunk: Buffer): ArrayBuffer {
  return new Uint8Array(chunk).buffer;
}

function sink(): void {
  const hashing = hasher();
  let next = 0;
  const server = createServer({ allowHalfOpen: true, noDelay: true }, (socket) => {
    const id = next++;
    let bytes = 0;
    socket.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      hashing.update(id, own(chunk), 0);
    });
    socket.on("end", () => {
      const lastByteAt = now();
      socket.end();
      void hashing
        .digest(id)
        .then((digest) => emit({ event: "done", id, bytes, digest, lastByteAt }));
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
      if (!socket.write(chunk)) return void socket.once("drain", write);
    }
    socket.end();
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

async function upload(carrier: Carrier, seed: number, length: number) {
  const block = benchBlock(seed);
  let sendCredit = carrier.peerWindow;
  let wake = () => {};
  carrier.ws.addEventListener("message", (event) => {
    const bytes = new Uint8Array(event.data as ArrayBuffer);
    if (bytes[0] === 2) sendCredit += new DataView(bytes.buffer).getUint32(1);
    wake();
  });
  for (let sent = 0; sent < length;) {
    const size = Math.min(FRAME, length - sent);
    while (sendCredit < size) await new Promise<void>((resolve) => (wake = resolve));
    const frame = new Uint8Array(1 + size);
    benchFrame(block, sent, frame.subarray(1));
    carrier.ws.send(frame);
    sendCredit -= size;
    sent += size;
  }
  carrier.ws.send(Uint8Array.of(1));
  return { closeCode: await carrier.closed };
}

async function download(carrier: Carrier, window: number) {
  const hashing = hasher();
  let received = 0;
  let credited = 0;
  let lastByteAt = 0;
  carrier.ws.addEventListener("message", (event) => {
    const buffer = event.data as ArrayBuffer;
    const type = new Uint8Array(buffer, 0, 1)[0];
    if (type === 0) {
      received += buffer.byteLength - 1;
      hashing.update(0, buffer, 1);
      if (received - credited >= window / 4) {
        carrier.ws.send(credit(received - credited));
        credited = received;
      }
      return;
    }
    if (type !== 1) return;
    lastByteAt = now();
    if (received > credited) carrier.ws.send(credit(received - credited));
    credited = received;
    carrier.ws.send(Uint8Array.of(1));
  });
  // The push target starts on this one-byte request, after the coordinator's go.
  carrier.ws.send(Uint8Array.of(0, 0x47));
  const closeCode = await carrier.closed;
  return { closeCode, bytes: received, digest: await hashing.digest(0), lastByteAt };
}

async function opens(kind: "latency" | "burst", count: number, window: number) {
  const once = async () => {
    const carrier = await connect(window);
    carrier.ws.send(Uint8Array.of(1));
    const code = await carrier.closed;
    if (code !== 1000) throw new Error(`close ${code}`);
    return carrier.openMs;
  };
  await go;
  const times: number[] = [];
  if (kind === "latency") for (let i = 0; i < count; i++) times.push(await once());
  else times.push(...(await Promise.all(Array.from({ length: count }, once))));
  return { times };
}

async function client(): Promise<void> {
  const window = Number(env("BENCH_WINDOW"));
  if (mode === "latency" || mode === "burst") {
    emit({ event: "ready" });
    emit({ event: "done", ...(await opens(mode, Number(rest[0]), window)) });
    return;
  }
  const carrier = await connect(window);
  emit({ event: "ready" });
  await go;
  const result =
    mode === "up"
      ? await upload(carrier, Number(rest[0]), Number(rest[1]))
      : await download(carrier, window);
  emit({ event: "done", ...result });
}

if (role === "target" && mode === "sink") sink();
else if (role === "target" && mode === "push") push(Number(rest[0]), Number(rest[1]));
else if (role === "client")
  client().catch((error) => {
    emit({ event: "error", error: String(error) });
    process.exit(1);
  });
else throw new TypeError(`unknown endpoint ${role} ${mode}`);

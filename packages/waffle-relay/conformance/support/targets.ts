// Loopback destinations. Each target records what it observed per accepted connection, so rows
// assert delivery at the destination: bytes and digest at EOF, reset versus orderly end, and the
// accepted socket's endpoints.
import { refuseLate, Tracked, type Owner } from "./ownership.ts";
import { createHash, type Hash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, connect, type Server, type Socket } from "node:net";
import { fillPayload } from "./payload.ts";

export interface Accepted {
  readonly socket: Socket;
  readonly local: { address: string; port: number };
  readonly remote: { address: string; port: number };
  /** Bytes received from the relay. */
  bytes: number;
  /** Bytes written to the relay and accepted by the kernel. */
  written: number;
  /** SHA-256 of every received byte, set when the relay's FIN arrives. */
  digest: string | undefined;
  /** The relay's FIN arrived (orderly end of the upload direction). */
  eof: boolean;
  /** The connection ended with an error or reset instead of an orderly close. */
  reset: boolean;
  /** Bytes received after this target sent its own FIN. */
  receivedAfterFin: number;
  readonly closed: Promise<void>;
  readonly hash: Hash;
}

/** Return `"half-open"` to keep sending after the relay's FIN instead of ending at EOF. */
export type Handler = (connection: Accepted) => void | "half-open";

export interface Target {
  readonly port: number;
  readonly accepted: Accepted[];
  readonly destination: (
    host: string,
    port?: number,
  ) => {
    host: string;
    port: number;
    connect: { host: string; port: number };
  };
  /** Waits until `count` connections were accepted and all of them closed. */
  settled(count?: number, ms?: number): Promise<void>;
  /** Waits until `count` connections were accepted. */
  waitAccepted(count: number, ms?: number): Promise<void>;
  close(): Promise<void>;
}

const targets = new Tracked<Target>("target");
const children = new Tracked<ChildProcess>("child process");

export async function target(handler: Handler): Promise<Target> {
  refuseLate("target");
  const accepted: Accepted[] = [];
  const server: Server = createServer({ allowHalfOpen: true, noDelay: true }, (socket) => {
    let finished = false;
    const hash = createHash("sha256");
    const record: Accepted = {
      socket,
      local: { address: socket.localAddress!, port: socket.localPort! },
      remote: { address: socket.remoteAddress!, port: socket.remotePort! },
      bytes: 0,
      written: 0,
      digest: undefined,
      eof: false,
      reset: false,
      receivedAfterFin: 0,
      closed: new Promise<void>((resolve) => socket.once("close", () => resolve())),
      hash,
    };
    socket.on("error", () => {
      record.reset = true;
    });
    socket.on("data", (bytes: Buffer) => {
      record.bytes += bytes.length;
      if (finished) record.receivedAfterFin += bytes.length;
      if (!record.eof) hash.update(bytes);
    });
    socket.on("end", () => {
      record.eof = true;
      record.digest = hash.digest("hex");
    });
    socket.on("finish", () => {
      finished = true;
    });
    socket.on("close", (hadError) => {
      if (hadError) record.reset = true;
    });
    accepted.push(record);
    // By default a target ends its side when the relay's FIN arrives, like an ordinary server.
    if (handler(record) !== "half-open")
      socket.on("end", () => {
        if (!socket.writableEnded) socket.end();
      });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("target address missing");
  const value: Target = {
    port: address.port,
    accepted,
    destination: (host, port = 9000) => ({
      host,
      port,
      connect: { host: "127.0.0.1", port: address.port },
    }),
    async waitAccepted(count, ms = 10_000) {
      const end = performance.now() + ms;
      while (accepted.length < count) {
        if (performance.now() > end)
          throw new Error(`target accepted ${accepted.length} of ${count}`);
        await Bun.sleep(5);
      }
    },
    async settled(count = accepted.length, ms = 10_000) {
      const end = performance.now() + ms;
      while (accepted.length < count) {
        if (performance.now() > end)
          throw new Error(`target accepted ${accepted.length} of ${count}`);
        await Bun.sleep(5);
      }
      const all = Promise.all(accepted.map((entry) => entry.closed));
      if (
        !(await Promise.race([
          all.then(() => true),
          Bun.sleep(Math.max(0, end - performance.now())).then(() => false),
        ]))
      )
        throw new Error("target connections did not close");
    },
    async close() {
      targets.delete(value);
      for (const entry of accepted) entry.socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  targets.add(value);
  return value;
}

/** Reads to EOF, then ends its own side. Delivery is recorded at EOF. */
export const sink: Handler = () => {};

/** Echoes every byte and ends after the relay's FIN. */
export const echo: Handler = (connection) => {
  connection.socket.on("data", (bytes: Buffer) => {
    connection.socket.write(bytes, () => {
      connection.written += bytes.length;
    });
  });
};

/** Sends `length` bytes of trial `seed` with backpressure, then ends, and drains any upload. */
export function push(seed: number, length: number, onWrite?: (written: number) => void): Handler {
  return (connection) => {
    const { socket } = connection;
    void (async () => {
      const chunk = new Uint8Array(65536);
      for (let offset = 0; offset < length && !socket.destroyed; offset += chunk.length) {
        const bytes = fillPayload(
          seed,
          offset,
          chunk.subarray(0, Math.min(chunk.length, length - offset)),
        ).slice();
        const flushed = socket.write(bytes);
        connection.written += bytes.length;
        onWrite?.(connection.written);
        if (!flushed) await drainOrClose(socket);
      }
      if (!socket.destroyed) socket.end();
    })().catch(() => {
      // A reset or teardown mid-send is recorded on the connection; the row asserts it.
    });
    return "half-open";
  };
}

/** Resolves on `drain` or `close`, removing both listeners whichever wins. */
export function drainOrClose(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      socket.off("drain", done);
      socket.off("close", done);
      resolve();
    };
    socket.on("drain", done);
    socket.on("close", done);
  });
}

/** Resets the connection after the first received byte. */
export const resetAfterFirstByte: Handler = ({ socket }) => {
  socket.once("data", () => socket.resetAndDestroy());
};

/** Accepts and never writes; discards what it reads. */
export const silent: Handler = () => {};

/** Sends a greeting and FINs first, then keeps reading (Linux half-close semantics). */
export function finFirst(greeting: string): Handler {
  return ({ socket }) => {
    socket.end(greeting);
    return "half-open";
  };
}

/** Reads until the relay's FIN, then replies `<bytes> <sha256>\n` and FINs. */
export const digestAfterFin: Handler = (connection) => {
  connection.socket.on("end", () =>
    connection.socket.end(`${connection.bytes} ${connection.digest}\n`),
  );
  return "half-open";
};

/** Stops reading until `resume()` is called, then reads to EOF and ends. */
export function paused(): Handler & { resume(): void } {
  const held = new Set<Socket>();
  let resumed = false;
  const handler = ((connection: Accepted) => {
    const { socket } = connection;
    if (resumed) return;
    socket.pause();
    held.add(socket);
  }) as Handler & { resume(): void };
  handler.resume = () => {
    resumed = true;
    for (const socket of held) socket.resume();
    held.clear();
  };
  return handler;
}

/**
 * The two slow half-close orders, chosen by the request's first six bytes. `SLOWDO(WN)`: wait
 * `delayMs` (the client has already sent FIN), then send `length` bytes of trial `seed` and end.
 * `SLOWUP`: end at once with `target-fin` and keep reading; the upload arrives after the delay.
 */
export function slowHalfClose(delayMs: number, seed: number, length: number): Handler {
  return ({ socket }) => {
    let request = "";
    const onData = (bytes: Buffer) => {
      request += bytes.toString("latin1");
      if (request.length < 6) return;
      socket.off("data", onData);
      if (request.startsWith("SLOWUP")) {
        socket.end("target-fin");
        return;
      }
      const timer = setTimeout(() => {
        if (!socket.destroyed) socket.end(payloadBytes(seed, length));
      }, delayMs);
      socket.once("close", () => clearTimeout(timer));
    };
    socket.on("data", onData);
    return "half-open";
  };
}

const payloadBytes = (seed: number, length: number) => fillPayload(seed, 0, new Uint8Array(length));

// The metered target's process. Node's pause() stops reading the socket, so the kernel buffers
// fill behind a paused target; each read is at most one 64 KiB libuv chunk.
const METERED = `
const net = require("node:net"), crypto = require("node:crypto"), fs = require("node:fs");
const say = (line) => fs.writeSync(1, line + "\\n");
const hash = crypto.createHash("sha256");
let socket, bytes = 0, goal = Infinity, free = false;
const server = net.createServer({ allowHalfOpen: true, noDelay: true }, (accepted) => {
  socket = accepted;
  socket.pause();
  socket.on("data", (chunk) => {
    bytes += chunk.length;
    hash.update(chunk);
    if (free || bytes < goal) return;
    socket.pause();
    goal = Infinity;
    say("released " + bytes);
  });
  socket.on("end", () => {
    say("eof " + bytes + " " + hash.digest("hex"));
    socket.end();
  });
  socket.on("error", () => say("reset"));
});
server.listen(0, "127.0.0.1", () => say("port " + server.address().port));
let input = "";
process.stdin.on("data", (text) => {
  input += text;
  for (let end = input.indexOf("\\n"); end >= 0; end = input.indexOf("\\n")) {
    const command = input.slice(0, end);
    input = input.slice(end + 1);
    if (command === "resume") free = true;
    else goal = bytes + Number(command.slice("release ".length));
    socket.resume();
  }
});
`;

export interface MeteredTarget {
  readonly destination: (
    host: string,
    port?: number,
  ) => {
    host: string;
    port: number;
    connect: { host: string; port: number };
  };
  /** Reads at least `bytes` more (at most one 64 KiB read past it), then pauses again. */
  release(bytes: number, ms?: number): Promise<void>;
  /** Reads freely from now on. */
  resume(): void;
  /** What arrived by the relay's FIN. */
  received(ms?: number): Promise<{ bytes: number; digest: string }>;
  close(): Promise<void>;
}

/** A target in its own process that reads only what the row releases. It accepts one connection. */
export async function meteredTarget(): Promise<MeteredTarget> {
  refuseLate("child process");
  const child = spawn("node", ["-e", METERED], { stdio: ["pipe", "pipe", "inherit"] });
  children.add(child);
  const lines: string[] = [];
  let partial = "";
  let read = 0;
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (text: string) => {
    partial += text;
    const parts = partial.split("\n");
    partial = parts.pop()!;
    lines.push(...parts);
  });
  /** The next line (after those already consumed) that starts with `prefix`. */
  const next = async (prefix: string, ms: number) => {
    const end = performance.now() + ms;
    for (;;) {
      const index = lines.findIndex((line, at) => at >= read && line.startsWith(prefix));
      if (index >= 0) {
        read = index + 1;
        return lines[index]!.slice(prefix.length);
      }
      if (performance.now() > end) throw new Error(`metered target: no "${prefix}" in ${ms} ms`);
      await Bun.sleep(2);
    }
  };
  const port = Number(await next("port ", 10_000));
  return {
    destination: (host, destinationPort = 9000) => ({
      host,
      port: destinationPort,
      connect: { host: "127.0.0.1", port },
    }),
    async release(bytes, ms = 10_000) {
      child.stdin!.write(`release ${bytes}\n`);
      await next("released ", ms);
    },
    resume() {
      child.stdin!.write("resume\n");
    },
    async received(ms = 10_000) {
      const [bytes, digest] = (await next("eof ", ms)).split(" ");
      return { bytes: Number(bytes), digest: digest! };
    },
    async close() {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      children.delete(child);
    },
  };
}

/**
 * A loopback port that refuses connections: port 1, which nothing listens on and no unprivileged
 * process can bind (ip_unprivileged_port_start is 1024 by default). A released ephemeral port would
 * race: the next port-0 bind, even the relay's own listener, can be handed the same port. Checked
 * before use, so a host that does listen there fails loudly instead of passing a dial.
 */
export async function refusedPort(): Promise<number> {
  const socket = connect({ host: "127.0.0.1", port: 1 });
  const outcome = await new Promise<string>((resolve) => {
    socket.once("connect", () => resolve("connected"));
    socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
  });
  socket.destroy();
  if (outcome !== "ECONNREFUSED")
    throw new Error(`127.0.0.1:1 must refuse connections for refused-dial rows; got ${outcome}`);
  return 1;
}

/**
 * A listener whose accept queue is full, so a new connect stays pending until the dialer's own
 * deadline: a child process listens with backlog 1 and never accepts, and this process fills the
 * queue. Deterministic on Linux, which drops SYNs once the accept queue is full.
 */
export async function stalledAccept(): Promise<{ port: number; close(): Promise<void> }> {
  refuseLate("child process");
  const child = spawn(
    "node",
    [
      "-e",
      `const s=require("node:net").createServer();s.listen({port:0,host:"127.0.0.1",backlog:1},()=>{require("node:fs").writeSync(1,s.address().port+"\\n");Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0)})`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  children.add(child);
  const [line] = (await once(child.stdout!, "data")) as [Buffer];
  const port = Number(line.toString().trim());
  const fillers: Socket[] = [];
  // Fill the accept queue until a connect stays pending.
  for (let i = 0; i < 16; i++) {
    const socket = connect({ host: "127.0.0.1", port });
    socket.on("error", () => {});
    fillers.push(socket);
    const connected = await Promise.race([
      once(socket, "connect").then(() => true),
      Bun.sleep(300).then(() => false),
    ]);
    if (!connected) break;
  }
  return {
    port,
    async close() {
      for (const socket of fillers) socket.destroy();
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      children.delete(child);
    },
  };
}

/** Closes the targets and children `owner` created (all without an owner). Returns how many. */
export async function closeTargets(owner?: Owner): Promise<number> {
  const open = targets.take(owner);
  const spawned = children.take(owner);
  await Promise.all(open.map((entry) => entry.close()));
  for (const child of spawned) child.kill("SIGKILL");
  return open.length + spawned.length;
}

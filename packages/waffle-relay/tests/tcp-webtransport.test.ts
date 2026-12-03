import { expect, test } from "bun:test";
import { createRelayConnect, type RelayConnectOptions } from "../src/tcp-client.js";
import { encodeOpenHeader, parseOpen, OpenHeaderDecoder } from "../src/tcp-protocol.js";
import { nativeResetCode, nativeResetReason } from "../src/webtransport-native.js";
import type { WebTransportFactory, WebTransportLike } from "../src/tcp-webtransport.js";
import type { ClientWebSocket } from "../src/tcp-websocket.js";

const target = { host: "echo.example", port: 80 };
const remote = { address: "8.8.8.8", port: 80, family: "IPv4" } as const;
const okReply = () => encodeOpenHeader({ v: 1, ok: true, remote, window: 262144 });
function mockStream(reply = okReply(), replyDelayMs = 0) {
  let output: ReadableByteStreamController;
  const headers: unknown[] = [];
  const submitted = Promise.withResolvers<void>();
  const decoder = new OpenHeaderDecoder();
  const sendReply = () => {
    try {
      for (const byte of reply) output.enqueue(Uint8Array.of(byte));
    } catch {
      // The client already reset this stream; a late reply has nowhere to go.
    }
  };
  const readable = new ReadableStream<Uint8Array>({
    type: "bytes",
    start(controller) {
      if (!("byobRequest" in controller)) throw new Error("Expected byte stream");
      output = controller;
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write(bytes) {
      const header = decoder.push(bytes);
      if (!header) return;
      headers.push(parseOpen(header.header));
      submitted.resolve();
      if (replyDelayMs) setTimeout(sendReply, replyDelayMs);
      else sendReply();
    },
  });
  return { readable, writable, headers, submitted: submitted.promise, output: () => output! };
}
function fixture(
  factory: WebTransportFactory,
  config: unknown = { v: 1, webtransport: { url: "https://127.0.0.1:4433/v1/tcp/wt" } },
  limits: Pick<RelayConnectOptions, "carriers" | "connectTimeoutMs"> = {},
) {
  let sockets = 0;
  let discoveries = 0;
  const websocket: (url: string) => ClientWebSocket = () => {
    sockets++;
    let events: Parameters<ClientWebSocket["listen"]>[0];
    return {
      bufferedAmount: 0,
      listen(value) {
        events = value;
        queueMicrotask(value.open);
        return () => {};
      },
      send(value) {
        if (typeof value === "string")
          queueMicrotask(() =>
            events.message(JSON.stringify({ v: 1, ok: true, remote, window: 262144 })),
          );
      },
      close(code) {
        queueMicrotask(() => events.close(code));
      },
    };
  };
  const relay = createRelayConnect({
    ...limits,
    endpoint: "https://relay.example/",
    getToken: () => "page-only-token",
    webTransport: factory,
    webSocket: websocket,
    fetch: Object.assign(
      async () => {
        discoveries++;
        return Response.json(config);
      },
      { preconnect: () => {} },
    ),
  });
  return { relay, sockets: () => sockets, discoveries: () => discoveries };
}
function session(stream: ReturnType<typeof mockStream>): WebTransportLike {
  const closed = Promise.withResolvers<void>();
  return {
    ready: Promise.resolve(),
    closed: closed.promise,
    createBidirectionalStream: async () => stream,
    close() {
      closed.resolve();
    },
  };
}
test("shared parser consumes bytewise reply and retains following target bytes", async () => {
  const stream = mockStream();
  const run = fixture(() => session(stream));
  try {
    const connection = await run.relay.connect(target, new AbortController().signal);
    stream.output().enqueue(Uint8Array.of(0, 0, 0, 0, 2, 11, 12));
    const reader = connection.readable.getReader();
    expect(Array.from((await reader.read()).value!)).toEqual([11, 12]);
    expect(run.relay.carrier).toBe("webtransport");
    expect(stream.headers).toEqual([{ v: 1, token: "page-only-token", ...target, window: 262144 }]);
    expect(run.sockets()).toBe(0);
  } finally {
    await run.relay.close();
  }
});
test("a final error reply never falls back", async () => {
  const stream = mockStream(encodeOpenHeader({ v: 1, ok: false, code: "destination-denied" }));
  const run = fixture(() => session(stream));
  await expect(run.relay.connect(target, new AbortController().signal)).rejects.toHaveProperty(
    "code",
    "EACCES",
  );
  expect(run.sockets()).toBe(0);
  await run.relay.close();
});
test("invalid discovery hashes cannot allocate a session and fallback sticks", async () => {
  let factories = 0;
  const run = fixture(
    () => {
      factories++;
      throw new Error("must not allocate");
    },
    {
      v: 1,
      webtransport: {
        url: "https://127.0.0.1:4433/v1/tcp/wt",
        certificateHashes: [{ algorithm: "sha-256", value: "invalid" }],
      },
    },
  );
  try {
    await run.relay.connect(target, new AbortController().signal);
    await run.relay.connect(target, new AbortController().signal);
    expect(factories).toBe(0);
    expect(run.discoveries()).toBe(1);
    expect(run.sockets()).toBe(2);
    expect(run.relay.carrier).toBe("websocket");
  } finally {
    await run.relay.close();
  }
});
test("session readiness and stream-creation hangs fall back within the complete probe bound", async () => {
  for (const phase of ["session", "stream"]) {
    const stream = mockStream();
    const pending = Promise.withResolvers<void>();
    const run = fixture(() => ({
      ready: phase === "session" ? pending.promise : Promise.resolve(),
      closed: Promise.resolve(),
      createBidirectionalStream: () => new Promise(() => {}),
      close() {},
    }));
    try {
      await run.relay.connect(target, new AbortController().signal);
      expect(run.sockets()).toBe(1);
      expect(stream.headers.length).toBe(0);
    } finally {
      await run.relay.close();
    }
  }
}, 9000);
test("all native reset codes are normalized privately and other messages are carrier loss", () => {
  for (const code of [1, 2, 3, 4] as const) {
    expect(nativeResetReason(code)).toEqual({ code });
    expect(nativeResetCode(new Error(`Resetstream with code:${code}`))).toBe(code);
    expect(nativeResetCode(new Error(`StopSending with code:${code}`))).toBe(code);
  }
  for (const value of [
    "Resetstream with code:0",
    "Resetstream with code:5",
    "prefix StopSending with code:2",
    "Resetstream with code:3 token",
  ])
    expect(nativeResetCode(new Error(value))).toBeUndefined();
});

test("a caller abort after submitting the open header never creates a WebSocket", async () => {
  const raw = mockStream(new Uint8Array());
  const run = fixture(() => session(raw));
  const abort = new AbortController();
  const opening = run.relay.connect(target, abort.signal);
  void opening.catch(() => {});
  await headerSubmitted(raw, opening);
  const reason = new Error("caller stopped a submitted open");
  abort.abort(reason);
  await expect(opening).rejects.toBe(reason);
  expect(run.sockets()).toBe(0);
  await run.relay.close();
});

test("oversized discovery and more than one hash fail before allocating a native session", async () => {
  for (const config of [
    {
      v: 1,
      webtransport: {
        url: "https://127.0.0.1:4433/v1/tcp/wt",
        certificateHashes: [
          { algorithm: "sha-256", value: "A".repeat(43) },
          { algorithm: "sha-256", value: "A".repeat(43) },
        ],
      },
    },
    { v: 1, webtransport: { url: "https://127.0.0.1:4433/v1/tcp/wt", padding: "x".repeat(8192) } },
  ]) {
    let allocations = 0;
    const run = fixture(() => {
      allocations++;
      throw new Error("must not allocate");
    }, config);
    try {
      await run.relay.connect(target, new AbortController().signal);
      expect(allocations).toBe(0);
      expect(run.sockets()).toBe(1);
    } finally {
      await run.relay.close();
    }
  }
});

test("a rejected native handshake closes cleanly after WebSocket fallback", async () => {
  const failure = new Error("certificate hash validation failed");
  let closed = 0;
  const run = fixture(() => ({
    ready: Promise.reject(failure),
    closed: Promise.reject(failure),
    createBidirectionalStream: () => Promise.reject(new Error("handshake never opened")),
    close() {
      closed++;
    },
  }));
  try {
    await run.relay.connect(target, new AbortController().signal);
    expect(run.relay.carrier).toBe("websocket");
    expect(closed).toBeGreaterThan(0);
    await expect(run.relay.close()).resolves.toBeUndefined();
  } finally {
    await run.relay.close().catch(() => {});
  }
});

function countedSession(stream: ReturnType<typeof mockStream>) {
  const counts = { sessions: 0, streams: 0 };
  const factory: WebTransportFactory = () => {
    counts.sessions++;
    const live = session(stream);
    return {
      ...live,
      createBidirectionalStream: () => {
        counts.streams++;
        return live.createBidirectionalStream();
      },
    };
  };
  return { factory, counts };
}
// Resolves when the mock receives the open header; a connect that settles first fails the race.
async function headerSubmitted(
  stream: ReturnType<typeof mockStream>,
  opening: Promise<unknown>,
): Promise<void> {
  await Promise.race([
    stream.submitted,
    opening.then(
      () => Promise.reject(new Error("connect settled before its open header")),
      (error: unknown) => Promise.reject(error),
    ),
  ]);
}

test("a forced WebTransport carrier setup that never becomes ready fails within the probe bound", async () => {
  for (const phase of ["session", "stream"]) {
    const run = fixture(
      () => ({
        ready: phase === "session" ? new Promise<void>(() => {}) : Promise.resolve(),
        closed: Promise.resolve(),
        createBidirectionalStream: () => new Promise(() => {}),
        close() {},
      }),
      undefined,
      { carriers: ["webtransport"] },
    );
    try {
      await expect(run.relay.connect(target, new AbortController().signal)).rejects.toHaveProperty(
        "code",
        "ENETUNREACH",
      );
      expect(run.sockets()).toBe(0);
    } finally {
      await run.relay.close();
    }
  }
}, 9000);

test("a target dial longer than three seconds still opens over WebTransport", async () => {
  const stream = mockStream(okReply(), 3500);
  const { factory, counts } = countedSession(stream);
  const run = fixture(factory);
  try {
    const connection = await run.relay.connect(target, new AbortController().signal);
    expect(connection.remote).toEqual(remote);
    expect(run.relay.carrier).toBe("webtransport");
    expect(stream.headers.length).toBe(1);
    expect(counts).toEqual({ sessions: 1, streams: 1 });
    expect(run.sockets()).toBe(0);
  } finally {
    await run.relay.close();
  }
}, 9000);

test("a target timeout after the probe bound maps to ETIMEDOUT without a WebSocket", async () => {
  const denied = mockStream(encodeOpenHeader({ v: 1, ok: false, code: "target-timeout" }), 3500);
  const replied = fixture(countedSession(denied).factory);
  try {
    await expect(
      replied.relay.connect(target, new AbortController().signal),
    ).rejects.toHaveProperty("code", "ETIMEDOUT");
    expect(denied.headers.length).toBe(1);
    expect(replied.sockets()).toBe(0);
  } finally {
    await replied.relay.close();
  }
  const silent = mockStream(new Uint8Array());
  const deadline = fixture(countedSession(silent).factory, undefined, { connectTimeoutMs: 4000 });
  try {
    await expect(
      deadline.relay.connect(target, new AbortController().signal),
    ).rejects.toHaveProperty("code", "ETIMEDOUT");
    expect(silent.headers.length).toBe(1);
    expect(deadline.sockets()).toBe(0);
  } finally {
    await deadline.relay.close();
  }
}, 15000);

test("a failure after the open header is handed off never dials again or falls back", async () => {
  for (const delay of [0, 3500]) {
    const stream = mockStream(new Uint8Array());
    const { factory, counts } = countedSession(stream);
    const run = fixture(factory);
    try {
      const opening = run.relay.connect(target, new AbortController().signal);
      void opening.catch(() => {});
      await headerSubmitted(stream, opening);
      await new Promise((resolve) => setTimeout(resolve, delay));
      stream.output().error(new Error("relay stream lost"));
      await expect(opening).rejects.toHaveProperty("code", "ECONNRESET");
      expect(stream.headers.length).toBe(1);
      expect(counts).toEqual({ sessions: 1, streams: 1 });
      expect(run.sockets()).toBe(0);
    } finally {
      await run.relay.close();
    }
  }
}, 15000);

test("a caller abort that lands after stream allocation never submits the open header", async () => {
  const stream = mockStream();
  const abort = new AbortController();
  const reason = new Error("caller stopped before handoff");
  const allocated = Promise.withResolvers<ReturnType<typeof mockStream>>();
  const run = fixture(() => ({
    ...session(stream),
    createBidirectionalStream: () => {
      setTimeout(() => {
        allocated.resolve(stream);
        queueMicrotask(() => abort.abort(reason));
      }, 10);
      return allocated.promise;
    },
  }));
  try {
    await expect(run.relay.connect(target, abort.signal)).rejects.toBe(reason);
    expect(stream.headers.length).toBe(0);
    expect(run.sockets()).toBe(0);
  } finally {
    await run.relay.close();
  }
});

test("cancelling one opening stream leaves another stream on the same session dialing", async () => {
  const cancelled = mockStream(new Uint8Array());
  const slow = mockStream(okReply(), 3500);
  const streams = [cancelled, slow];
  let sessions = 0;
  let closes = 0;
  const run = fixture(() => {
    sessions++;
    const live = session(cancelled);
    return {
      ...live,
      createBidirectionalStream: async () => streams.shift()!,
      close(info) {
        closes++;
        // A closed session ends every stream on it, like a real WebTransport session.
        for (const stream of [cancelled, slow]) stream.output().error(new Error("session closed"));
        live.close(info);
      },
    };
  });
  try {
    const abort = new AbortController();
    const first = run.relay.connect(target, abort.signal);
    void first.catch(() => {});
    await headerSubmitted(cancelled, first);
    const second = run.relay.connect(target, new AbortController().signal);
    void second.catch(() => {});
    await headerSubmitted(slow, second);
    const reason = new Error("first caller cancelled");
    abort.abort(reason);
    await expect(first).rejects.toBe(reason);
    const connection = await second;
    expect(connection.remote).toEqual(remote);
    expect(run.relay.carrier).toBe("webtransport");
    expect({ sessions, closes, sockets: run.sockets() }).toEqual({
      sessions: 1,
      closes: 0,
      sockets: 0,
    });
    expect([cancelled.headers.length, slow.headers.length]).toEqual([1, 1]);
  } finally {
    await run.relay.close();
  }
}, 15000);

test("cancelling a pending open while another connect acquires its session never strands that connect", async () => {
  // Sweep A's cancellation across every microtask step of B's connect, so it also lands between
  // B selecting the cached session and B allocating a stream on it. Before B selects, A may close
  // the idle session and B opens a fresh one; either way B must never allocate on a closed session.
  for (let steps = 0; steps < 80; steps++) {
    const first = mockStream(new Uint8Array());
    const second = mockStream();
    const streams = [first, second];
    let closedAllocations = 0;
    const run = fixture(
      () => {
        let closed = false;
        const handed: ReturnType<typeof mockStream>[] = [];
        const live = session(first);
        return {
          ...live,
          createBidirectionalStream: async () => {
            if (closed) {
              closedAllocations++;
              throw new Error("session closed");
            }
            const stream = streams.shift()!;
            handed.push(stream);
            return stream;
          },
          close(info) {
            closed = true;
            for (const stream of handed)
              try {
                stream.output().error(new Error("session closed"));
              } catch {
                // Already ended by the client.
              }
            live.close(info);
          },
        };
      },
      undefined,
      { carriers: ["webtransport"] },
    );
    try {
      const abort = new AbortController();
      const a = run.relay.connect(target, abort.signal);
      void a.catch(() => {});
      await headerSubmitted(first, a);
      const b = run.relay.connect(target, new AbortController().signal);
      void b.catch(() => {});
      for (let step = 0; step < steps; step++) await Promise.resolve();
      const reason = new Error("first caller cancelled");
      abort.abort(reason);
      await expect(a).rejects.toBe(reason);
      const opened = await b.then(
        (connection) => connection.remote,
        (error: unknown) => `step ${steps}: ${String(error)}`,
      );
      expect(opened).toEqual(remote);
      expect(run.relay.carrier).toBe("webtransport");
      expect({ steps, closedAllocations, sockets: run.sockets() }).toEqual({
        steps,
        closedAllocations: 0,
        sockets: 0,
      });
    } finally {
      await run.relay.close();
    }
  }
}, 30000);

test("every exit path releases its session reservation", async () => {
  // A leaked reservation would keep an idle session open: the final failed open must close it.
  const ready = Promise.withResolvers<void>();
  const denied = () =>
    mockStream(encodeOpenHeader({ v: 1, ok: false, code: "destination-denied" }));
  const opened = mockStream();
  const silent = mockStream(new Uint8Array());
  const streams = [denied(), opened, denied(), silent];
  let closes = 0;
  const run = fixture(
    () => {
      const live = session(opened);
      return {
        ...live,
        ready: ready.promise,
        createBidirectionalStream: async () => streams.shift()!,
        close(info) {
          closes++;
          live.close(info);
        },
      };
    },
    undefined,
    { carriers: ["webtransport"] },
  );
  try {
    // A failed reply while a second caller aborts before the shared session is ready.
    const replied = run.relay.connect(target, new AbortController().signal);
    const waiting = new AbortController();
    const abortedWaiter = run.relay.connect(target, waiting.signal);
    void abortedWaiter.catch(() => {});
    // Let both connects reach the shared session creation, which waits on `ready`.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const reason = new Error("aborted before the session was ready");
    waiting.abort(reason);
    await expect(abortedWaiter).rejects.toBe(reason);
    ready.resolve();
    await expect(replied).rejects.toHaveProperty("code", "EACCES");
    // A successful open whose stream later resets.
    const connection = await run.relay.connect(target, new AbortController().signal);
    opened.output().error(new Error("target reset"));
    await expect(connection.readable.getReader().read()).rejects.toBeDefined();
    // Another failed reply.
    await expect(run.relay.connect(target, new AbortController().signal)).rejects.toHaveProperty(
      "code",
      "EACCES",
    );
    expect(closes).toBe(0);
    // An abort after handoff is the last user, so it closes the idle session.
    const cancel = new AbortController();
    const last = run.relay.connect(target, cancel.signal);
    void last.catch(() => {});
    await headerSubmitted(silent, last);
    cancel.abort(new Error("last caller cancelled"));
    await expect(last).rejects.toThrow("last caller cancelled");
    expect(closes).toBe(1);
    expect(run.sockets()).toBe(0);
  } finally {
    await run.relay.close();
  }
});

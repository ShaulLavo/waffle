import { expect, spyOn, test } from "bun:test";
import { createRelayConnect, type RelayConnectOptions } from "../src/tcp-client.js";
import { encodeOpenHeader, parseOpen, OpenHeaderDecoder } from "../src/tcp-protocol.js";
import { nativeResetCode, nativeResetReason } from "../src/webtransport-native.js";
import {
  WebTransportCarrier,
  type WebTransportFactory,
  type WebTransportLike,
} from "../src/tcp-webtransport.js";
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
// A transport that hangs in `phase` and stays open until the client closes it, so only the probe
// deadline can end the setup. `entered` records how far setup got.
function hangingSession(phase: "session" | "stream") {
  const record = { entered: [] as string[], closes: 0 };
  const factory: WebTransportFactory = () => {
    record.entered.push("session");
    const closed = Promise.withResolvers<void>();
    return {
      ready: phase === "session" ? new Promise<void>(() => {}) : Promise.resolve(),
      closed: closed.promise,
      createBidirectionalStream: () => {
        record.entered.push("stream");
        return new Promise(() => {});
      },
      close() {
        record.closes++;
        closed.resolve();
      },
    };
  };
  return { factory, record };
}
test("session readiness and stream-creation hangs fall back within the complete probe bound", async () => {
  for (const phase of ["session", "stream"] as const) {
    const { factory, record } = hangingSession(phase);
    const run = fixture(factory);
    try {
      await run.relay.connect(target, new AbortController().signal);
      expect({ phase, ...record, sockets: run.sockets() }).toEqual({
        phase,
        entered: phase === "session" ? ["session"] : ["session", "stream"],
        closes: 1,
        sockets: 1,
      });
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
  for (const phase of ["session", "stream"] as const) {
    const { factory, record } = hangingSession(phase);
    const run = fixture(factory, undefined, { carriers: ["webtransport"] });
    try {
      await expect(run.relay.connect(target, new AbortController().signal)).rejects.toHaveProperty(
        "code",
        "ENETUNREACH",
      );
      expect({ phase, ...record, sockets: run.sockets() }).toEqual({
        phase,
        entered: phase === "session" ? ["session"] : ["session", "stream"],
        closes: 1,
        sockets: 0,
      });
    } finally {
      await run.relay.close();
    }
  }
}, 9000);

test("a session that closes before it is ready fails setup retryably", async () => {
  for (const carriers of [["webtransport"], ["webtransport", "websocket"]] as const) {
    let closes = 0;
    const run = fixture(
      () => ({
        ready: new Promise<void>(() => {}),
        closed: Promise.resolve(),
        createBidirectionalStream: () => Promise.reject(new Error("must not allocate")),
        close() {
          closes++;
        },
      }),
      undefined,
      { carriers },
    );
    try {
      const outcome = await run.relay.connect(target, new AbortController().signal).then(
        (connection) => connection.remote,
        (error: { code?: string }) => error.code,
      );
      expect({ carriers, outcome, closes, sockets: run.sockets() }).toEqual({
        carriers,
        outcome: carriers.length === 1 ? "ENETUNREACH" : remote,
        closes: 1,
        sockets: carriers.length === 1 ? 0 : 1,
      });
    } finally {
      await run.relay.close();
    }
  }
});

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

function endStreams(streams: readonly ReturnType<typeof mockStream>[]): void {
  for (const stream of streams)
    try {
      stream.output().error(new Error("session closed"));
    } catch {
      // Already ended by the client.
    }
}
// Hands out `streams` in order. Closing a session ends the streams it handed out, and a stream
// allocated on a closed session is counted and rejected, as on a real WebTransport session.
function sessionSweep(streams: ReturnType<typeof mockStream>[]) {
  const counts = { sessions: 0, closes: 0, doubleCloses: 0, closedAllocations: 0 };
  const factory: WebTransportFactory = () => {
    counts.sessions++;
    let closed = false;
    const handed: ReturnType<typeof mockStream>[] = [];
    const live = session(streams[0]!);
    return {
      ...live,
      createBidirectionalStream: async () => {
        if (closed) {
          counts.closedAllocations++;
          throw new Error("session closed");
        }
        const stream = streams.shift()!;
        handed.push(stream);
        return stream;
      },
      close(info) {
        if (closed) counts.doubleCloses++;
        counts.closes++;
        closed = true;
        endStreams(handed);
        live.close(info);
      },
    };
  };
  return { factory, counts };
}
// A sends its header and waits for a reply; B starts a connect; after `steps` microtasks of B's
// connect, `cancel` runs. The sweep covers B before, during and after taking A's session.
async function sweepSecondConnect(
  steps: number,
  cancel: (
    a: AbortController,
    b: AbortController,
    relay: ReturnType<typeof createRelayConnect>,
  ) => void,
) {
  const first = mockStream(new Uint8Array());
  const second = mockStream();
  const { factory, counts } = sessionSweep([first, second]);
  const run = fixture(factory, undefined, { carriers: ["webtransport"] });
  const aborts = { a: new AbortController(), b: new AbortController() };
  const a = run.relay.connect(target, aborts.a.signal);
  void a.catch(() => {});
  await headerSubmitted(first, a);
  const b = run.relay.connect(target, aborts.b.signal);
  void b.catch(() => {});
  for (let step = 0; step < steps; step++) await Promise.resolve();
  cancel(aborts.a, aborts.b, run.relay);
  return { run, counts, a, b };
}

test("cancelling a pending open while another connect acquires its session never strands that connect", async () => {
  // Before B selects a session, A may close the idle one and B opens a fresh session; either way
  // B must never allocate on a closed session.
  for (let steps = 0; steps < 80; steps++) {
    const reason = new Error("first caller cancelled");
    const { run, counts, a, b } = await sweepSecondConnect(steps, (first) => first.abort(reason));
    try {
      await expect(a).rejects.toBe(reason);
      const opened = await b.then(
        (connection) => connection.remote,
        (error: unknown) => `step ${steps}: ${String(error)}`,
      );
      expect(opened).toEqual(remote);
      expect(run.relay.carrier).toBe("webtransport");
      expect({
        steps,
        closedAllocations: counts.closedAllocations,
        sockets: run.sockets(),
      }).toEqual({ steps, closedAllocations: 0, sockets: 0 });
    } finally {
      await run.relay.close();
    }
  }
}, 30000);

test("cancelling both connects closes their idle session exactly once", async () => {
  for (let steps = 0; steps < 80; steps++) {
    const reasons = { a: new Error("first cancelled"), b: new Error("second cancelled") };
    const { run, counts, a, b } = await sweepSecondConnect(steps, (first, second) => {
      first.abort(reasons.a);
      second.abort(reasons.b);
    });
    try {
      await expect(a).rejects.toBe(reasons.a);
      await expect(b).rejects.toBe(reasons.b);
      // Let a reservation returned after B's rejection settle before counting.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect({ steps, ...counts, sockets: run.sockets() }).toEqual({
        steps,
        sessions: 1,
        closes: 1,
        doubleCloses: 0,
        closedAllocations: 0,
        sockets: 0,
      });
    } finally {
      await run.relay.close();
    }
  }
}, 30000);

test("every exit path returns its session reservation", async () => {
  // A leaked reservation would keep an idle session open: the final failed open must close it.
  // The carrier is driven directly: `open` reserves synchronously, so both waiters are queued on
  // the shared session creation before it becomes ready.
  const ready = Promise.withResolvers<void>();
  const denied = () =>
    mockStream(encodeOpenHeader({ v: 1, ok: false, code: "destination-denied" }));
  const opened = mockStream();
  const silent = mockStream(new Uint8Array());
  const streams = [denied(), opened, denied(), silent];
  let closes = 0;
  const carrier = new WebTransportCarrier({
    endpoint: "https://relay.example/",
    fetch: Object.assign(
      async () =>
        Response.json({ v: 1, webtransport: { url: "https://127.0.0.1:4433/v1/tcp/wt" } }),
      { preconnect: () => {} },
    ),
    factory: () => {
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
  });
  const open = (signal = new AbortController().signal) =>
    carrier.open({ token: "page-only-token", target, signal, windowBytes: 262144 }).opened;
  try {
    // A final error reply, and a second waiter that aborts before the session is ready, so its
    // reservation lands after its rejection.
    const replied = open();
    const waiting = new AbortController();
    const abortedWaiter = open(waiting.signal);
    const reason = new Error("aborted before the session was ready");
    waiting.abort(reason);
    await expect(abortedWaiter).rejects.toBe(reason);
    ready.resolve();
    await expect(replied).rejects.toHaveProperty("code", "EACCES");
    // A successful open whose stream later resets.
    const connection = await open();
    opened.output().error(new Error("target reset"));
    await expect(connection.readable.getReader().read()).rejects.toBeDefined();
    // Another final error reply.
    await expect(open()).rejects.toHaveProperty("code", "EACCES");
    expect(closes).toBe(0);
    // An abort after handoff is the last user, so it closes the idle session.
    const cancel = new AbortController();
    const last = open(cancel.signal);
    await headerSubmitted(silent, last);
    cancel.abort(new Error("last caller cancelled"));
    await expect(last).rejects.toThrow("last caller cancelled");
    expect(closes).toBe(1);
  } finally {
    await carrier.close();
  }
});

test("cancelling the connect that started session creation leaves other waiters on it", async () => {
  const ready = Promise.withResolvers<void>();
  const stream = mockStream();
  let sessions = 0;
  const carrier = new WebTransportCarrier({
    endpoint: "https://relay.example/",
    fetch: Object.assign(
      async () =>
        Response.json({ v: 1, webtransport: { url: "https://127.0.0.1:4433/v1/tcp/wt" } }),
      { preconnect: () => {} },
    ),
    factory: () => {
      sessions++;
      return { ...session(stream), ready: ready.promise };
    },
  });
  const open = (signal: AbortSignal) =>
    carrier.open({ token: "page-only-token", target, signal, windowBytes: 262144 }).opened;
  try {
    const starter = new AbortController();
    const first = open(starter.signal);
    const second = open(new AbortController().signal);
    const reason = new Error("starter cancelled");
    starter.abort(reason);
    await expect(first).rejects.toBe(reason);
    ready.resolve();
    expect((await second).remote).toEqual(remote);
    expect(sessions).toBe(1);
  } finally {
    await carrier.close();
  }
});

test("closing or revoking the connector at any step closes each session exactly once", async () => {
  for (const action of ["close", "revoke"] as const)
    for (let steps = 0; steps < 80; steps++) {
      const { run, counts, a, b } = await sweepSecondConnect(steps, (_a, _b, relay) => {
        if (action === "close") void relay.close();
        else relay.revoke();
      });
      await expect(a).rejects.toBeDefined();
      await b.then(ignoreOutcome, ignoreOutcome);
      await run.relay.close();
      expect({ action, steps, ...counts, sockets: run.sockets() }).toEqual({
        action,
        steps,
        sessions: 1,
        closes: 1,
        doubleCloses: 0,
        closedAllocations: 0,
        sockets: 0,
      });
    }
}, 60000);
function ignoreOutcome(): void {}

test("shutting the connector down during readiness closes the session once", async () => {
  // The sole connect either cancels first or is still waiting when the connector closes.
  for (const cancelFirst of [true, false]) {
    const ready = Promise.withResolvers<void>();
    const constructed = Promise.withResolvers<void>();
    let closes = 0;
    const run = fixture(
      () => {
        constructed.resolve();
        const live = session(mockStream());
        return {
          ...live,
          ready: ready.promise,
          close(info) {
            closes++;
            live.close(info);
          },
        };
      },
      undefined,
      { carriers: ["webtransport"] },
    );
    const abort = new AbortController();
    const opening = run.relay.connect(target, abort.signal);
    void opening.catch(() => {});
    const reason = new Error("sole caller cancelled");
    // Wait until the transport exists, so the close has something to close.
    await Promise.race([
      constructed.promise,
      opening.then(
        () => Promise.reject(new Error("connect settled before its transport existed")),
        (error: unknown) => Promise.reject(error),
      ),
    ]);
    if (cancelFirst) {
      abort.abort(reason);
      await expect(opening).rejects.toBe(reason);
    }
    await run.relay.close();
    await expect(opening).rejects.toBeDefined();
    expect({ cancelFirst, closes, sockets: run.sockets() }).toEqual({
      cancelFirst,
      closes: 1,
      sockets: 0,
    });
  }
});

// Resolves on the next event-loop turn, after the runtime has reported unhandled rejections.
function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
test("shutting the connector down inside the session factory closes that transport once", async () => {
  // Closing a connecting transport rejects its readiness. That rejection must be observed, and
  // shutdown must wait for the transport to finish closing.
  const unhandled: unknown[] = [];
  const track = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", track);
  try {
    for (const action of ["close", "revoke"] as const) {
      let closes = 0;
      const ready = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      let shutdown: Promise<void> | undefined;
      const run = fixture(
        () => {
          if (action === "close") shutdown = run.relay.close();
          else run.relay.revoke();
          return {
            ready: ready.promise,
            closed: closed.promise,
            createBidirectionalStream: () => Promise.reject(new Error("must not allocate")),
            close() {
              closes++;
              ready.reject(new Error("closed while connecting"));
            },
          };
        },
        undefined,
        { carriers: ["webtransport"] },
      );
      await expect(run.relay.connect(target, new AbortController().signal)).rejects.toBeDefined();
      shutdown ??= run.relay.close();
      let settled = false;
      void shutdown.then(() => {
        settled = true;
      });
      await nextTurn();
      expect({ action, closes, settled }).toEqual({ action, closes: 1, settled: false });
      closed.reject(new Error("session closed"));
      await shutdown;
      await nextTurn();
      expect({ action, closes, sockets: run.sockets(), unhandled }).toEqual({
        action,
        closes: 1,
        sockets: 0,
        unhandled: [],
      });
    }
  } finally {
    process.off("unhandledRejection", track);
  }
});

// One session whose relay side the test controls through `end()`. Each allocation gets a fresh
// stream that replies to its open header with `reply`. A local close errors every stream, as on a
// real WebTransport session. `published` turns true when the client starts reading frames after
// a reply, which it does just before handing the connection to its caller.
function controlledSession(reply = okReply()) {
  const state = { headers: 0, closes: 0, published: false, publishedAtClose: false };
  const submitted = Promise.withResolvers<void>();
  const allocated = Promise.withResolvers<void>();
  const errors: (() => void)[] = [];
  const errorStreams = () => {
    for (const error of errors) error();
  };
  const stream = () => {
    let output!: ReadableByteStreamController;
    let input!: WritableStreamDefaultController;
    const decoder = new OpenHeaderDecoder();
    let replied = false;
    errors.push(() => {
      const error = new Error("session closed");
      input.error(error);
      output.error(error);
    });
    return {
      readable: new ReadableStream<Uint8Array>({
        type: "bytes",
        start(controller) {
          if (!("byobRequest" in controller)) throw new Error("Expected byte stream");
          output = controller;
        },
        pull() {
          if (replied) state.published = true;
        },
      }),
      writable: new WritableStream<Uint8Array>({
        start(controller) {
          input = controller;
        },
        write(bytes) {
          if (!decoder.push(bytes)) return;
          state.headers++;
          replied = true;
          output.enqueue(reply.slice());
          submitted.resolve();
        },
      }),
    };
  };
  const closed = Promise.withResolvers<{ closeCode: number; reason: string } | undefined>();
  const closeCalled = Promise.withResolvers<void>();
  const factory: WebTransportFactory = () => ({
    ready: Promise.resolve(),
    closed: closed.promise,
    createBidirectionalStream: () => {
      allocated.resolve();
      return Promise.resolve(stream());
    },
    close() {
      state.closes++;
      state.publishedAtClose = state.published;
      errorStreams();
      closed.resolve();
      closeCalled.resolve();
    },
  });
  return {
    factory,
    state,
    submitted: submitted.promise,
    allocated: allocated.promise,
    closeCalled: closeCalled.promise,
    /** The relay side ends every stream, the transport, or both at once. */
    end(scope: "stream" | "transport" | "both", info?: { closeCode: number; reason: string }) {
      if (scope !== "transport") errorStreams();
      if (scope !== "stream") closed.resolve(info);
    },
  };
}
async function microtasks(count: number): Promise<void> {
  for (let step = 0; step < count; step++) await Promise.resolve();
}

test("a session or stream that ends before the open header is handed off is retryable", async () => {
  // The end lands at every step after the stream is allocated. An end before the header write
  // means the header never left: no header, and the connect is retryable. An end after it is
  // final. A header written to an already-ended stream would turn a retryable failure final.
  for (const scope of ["both", "stream"] as const)
    for (const carriers of [["webtransport"], ["webtransport", "websocket"]] as const)
      for (let steps = 0; steps < 40; steps++) {
        const relay = controlledSession(new Uint8Array());
        const run = fixture(relay.factory, undefined, { carriers });
        try {
          const opening = run.relay.connect(target, new AbortController().signal);
          void opening.catch(() => {});
          await Promise.race([relay.allocated, opening.then(ignoreOutcome, ignoreOutcome)]);
          await microtasks(steps);
          relay.end(scope);
          const outcome = await opening.then(
            (connection) => connection.remote,
            (error: { code?: string }) => error.code,
          );
          const handedOff = relay.state.headers === 1;
          const retried = carriers.length === 1 ? "ENETUNREACH" : remote;
          expect({ scope, carriers, steps, outcome, sockets: run.sockets() }).toEqual({
            scope,
            carriers,
            steps,
            outcome: handedOff ? "ECONNRESET" : retried,
            sockets: handedOff || carriers.length === 1 ? 0 : 1,
          });
        } finally {
          await run.relay.close();
        }
      }
}, 30000);

test("an abort or session end before an accepted reply is published rejects the connect", async () => {
  // The event lands at every step after the header is submitted. A connect never fulfils if the
  // event landed before the client published the connection.
  const outcomes = new Set<string | undefined>();
  for (const event of ["abort", "end", "idle"] as const)
    for (let steps = 0; steps < 40; steps++) {
      const relay = controlledSession();
      const run = fixture(relay.factory, undefined, { carriers: ["webtransport"] });
      const abort = new AbortController();
      const reason = new Error("caller stopped after the reply");
      try {
        const opening = run.relay.connect(target, abort.signal);
        void opening.catch(() => {});
        await Promise.race([relay.submitted, opening.then(ignoreOutcome, ignoreOutcome)]);
        await microtasks(steps);
        let publishedAtEvent = relay.state.published;
        if (event === "abort") abort.abort(reason);
        else
          relay.end(
            "transport",
            event === "idle" ? { closeCode: 2, reason: "session-idle" } : undefined,
          );
        const outcome = await opening.then(
          () => "opened",
          (error: unknown) => (error === reason ? "aborted" : (error as { code?: string }).code),
        );
        // The client closes the transport once the stream resets the session end started settle.
        if (event !== "abort") {
          await relay.closeCalled;
          publishedAtEvent = relay.state.publishedAtClose;
        }
        outcomes.add(outcome);
        expect({ event, steps, outcome, headers: relay.state.headers }).toEqual({
          event,
          steps,
          outcome: publishedAtEvent ? "opened" : event === "abort" ? "aborted" : "ECONNRESET",
          headers: 1,
        });
        expect(run.sockets()).toBe(0);
      } finally {
        await run.relay.close();
      }
    }
  // The sweep spans the publication: both sides of it occur.
  expect(outcomes.has("opened")).toBe(true);
}, 30000);

test("an open connection resets on abort, session end or revoke, and only a session end needs a new session", async () => {
  for (const event of ["abort", "end", "revoke"] as const) {
    const sessions: ReturnType<typeof controlledSession>[] = [];
    const run = fixture((url, options) => {
      const relay = controlledSession();
      sessions.push(relay);
      return relay.factory(url, options);
    });
    const abort = new AbortController();
    try {
      const connection = await run.relay.connect(target, abort.signal);
      if (event === "abort") abort.abort(new Error("caller closed an open connection"));
      if (event === "end") sessions[0]!.end("both");
      if (event === "revoke") run.relay.revoke();
      await expect(connection.readable.getReader().read()).rejects.toBeDefined();
      const next = await run.relay.connect(target, new AbortController().signal).then(
        (opened) => opened.remote,
        (error: { code?: string }) => error.code,
      );
      expect({
        event,
        next,
        sessions: sessions.length,
        closes: sessions[0]!.state.closes,
        sockets: run.sockets(),
      }).toEqual({
        event,
        next: event === "revoke" ? "EACCES" : remote,
        sessions: event === "end" ? 2 : 1,
        closes: event === "abort" ? 0 : 1,
        sockets: 0,
      });
    } finally {
      await run.relay.close();
    }
  }
});

test("a session that ends while a stream is allocated fails that setup at once", async () => {
  const closed = Promise.withResolvers<void>();
  const allocating = Promise.withResolvers<void>();
  const run = fixture(
    () => ({
      ready: Promise.resolve(),
      closed: closed.promise,
      createBidirectionalStream: () => {
        allocating.resolve();
        return new Promise(() => {});
      },
      close() {
        closed.resolve();
      },
    }),
    undefined,
    { carriers: ["webtransport"] },
  );
  try {
    const opening = run.relay.connect(target, new AbortController().signal).then(
      () => "opened",
      (error: { code?: string }) => error.code,
    );
    await Promise.race([allocating.promise, opening]);
    closed.resolve();
    // The session end settles the connect within this turn; the probe deadline is 3 s away.
    expect(await Promise.race([opening, nextTurn().then(() => "next turn")])).toBe("ENETUNREACH");
    expect(run.sockets()).toBe(0);
  } finally {
    await run.relay.close();
  }
});

test("a discovery request that never answers fails setup retryably at the probe deadline", async () => {
  let requests = 0;
  let factories = 0;
  const carrier = new WebTransportCarrier({
    endpoint: "https://relay.example/",
    fetch: Object.assign(
      () => {
        requests++;
        return new Promise<Response>(() => {});
      },
      { preconnect: () => {} },
    ),
    factory: () => {
      factories++;
      throw new Error("must not construct");
    },
  });
  try {
    const opened = carrier.open({
      token: "page-only-token",
      target,
      signal: new AbortController().signal,
      windowBytes: 262144,
    }).opened;
    await expect(opened).rejects.toHaveProperty("retryable", true);
    expect({ requests, factories }).toEqual({ requests: 1, factories: 0 });
  } finally {
    await carrier.close();
  }
}, 9000);

// A transport whose stream writes stay in flight until the test releases them, as a browser write
// is in flight until its promise reaction runs. Sink aborts and transport closes are recorded.
function handoffTransport(options: {
  reply: boolean;
  stallAbort?: boolean;
  close?: "settles" | "hangs" | "throws";
}) {
  const order: string[] = [];
  const writing = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const decoder = new OpenHeaderDecoder();
  let output!: ReadableByteStreamController;
  let opened = false;
  let release = () => {};
  const factory: WebTransportFactory = () => ({
    ready: Promise.resolve(),
    closed: closed.promise,
    createBidirectionalStream: () =>
      Promise.resolve({
        readable: new ReadableStream<Uint8Array>({
          type: "bytes",
          start(controller) {
            if (!("byobRequest" in controller)) throw new Error("Expected byte stream");
            output = controller;
          },
        }),
        writable: new WritableStream<Uint8Array>({
          write(bytes) {
            if (!opened && decoder.push(bytes) && options.reply) {
              opened = true;
              output.enqueue(Uint8Array.from(okReply()));
              return;
            }
            const written = Promise.withResolvers<void>();
            release = written.resolve;
            writing.resolve();
            return written.promise;
          },
          abort() {
            order.push("stream abort");
            if (options.stallAbort) return new Promise<void>(() => {});
          },
        }),
      }),
    close() {
      order.push("transport close");
      if (options.close === "throws") throw new Error("close failed");
      if ((options.close ?? "settles") === "settles") closed.resolve();
    },
  });
  return { factory, order, writing: writing.promise, release: () => release() };
}

test("a session closes its transport only after the stream aborts it started reach the sink", async () => {
  // Chromium needs a send stream's abort to reach the stream before its WebTransport closes.
  // A write in flight defers that abort, so the session must not close the transport before it.
  const cases = ["caller abort", "revoke", "close"].map((event) => ({ event, inFlight: "header" }));
  const orders: Record<string, string[]> = {};
  for (const { event, inFlight } of cases.concat([{ event: "close", inFlight: "data" }])) {
    const relay = handoffTransport({ reply: inFlight === "data" });
    const run = fixture(relay.factory, undefined, { carriers: ["webtransport"] });
    const abort = new AbortController();
    const opening = run.relay.connect(target, abort.signal);
    void opening.catch(() => {});
    if (inFlight === "data")
      void (await opening).writable
        .getWriter()
        .write(new Uint8Array(16))
        .catch(() => {});
    await relay.writing;
    let closing: Promise<void> | undefined;
    if (event === "caller abort") abort.abort(new Error("caller stopped"));
    if (event === "revoke") run.relay.revoke();
    if (event === "close") closing = run.relay.close();
    // A browser write in flight settles within the microtasks of the current task.
    await microtasks(20);
    relay.release();
    await opening.catch(() => {});
    await (closing ?? run.relay.close());
    orders[`${event} during ${inFlight}`] = relay.order;
  }
  const expected = ["stream abort", "transport close"];
  expect(orders).toEqual({
    "caller abort during header": expected,
    "revoke during header": expected,
    "close during header": expected,
    "close during data": expected,
  });
});

test("a write held past the cleanup deadline keeps the transport open until the abort reaches the sink", async () => {
  // The public close settles on its own deadline. The physical close still waits for the abort:
  // closing the transport first is the order Chromium does not handle.
  const relay = handoffTransport({ reply: false });
  const run = fixture(relay.factory, undefined, { carriers: ["webtransport"] });
  const opening = run.relay.connect(target, new AbortController().signal);
  void opening.catch(() => {});
  await relay.writing;
  const closing = run.relay.close();
  await expect(closing).rejects.toThrow();
  expect(relay.order).toEqual([]);
  relay.release();
  await opening.catch(() => {});
  await microtasks(20);
  expect(relay.order).toEqual(["stream abort", "transport close"]);
}, 15000);

/** Transports whose stream writes stay in flight until `release()`; `later` builds any after `first`. */
function stuckTransports(options: { first?: number; later?: () => WebTransportLike } = {}) {
  const order: string[] = [];
  let constructed = 0;
  const releases: (() => void)[] = [];
  let held = Promise.withResolvers<void>();
  let open = 0;
  let peak = 0;
  const factory: WebTransportFactory = () => {
    constructed++;
    if (options.later && constructed > (options.first ?? 1)) return options.later();
    open++;
    peak = Math.max(peak, open);
    const closed = Promise.withResolvers<void>();
    let closing = false;
    return {
      ready: Promise.resolve(),
      closed: closed.promise,
      createBidirectionalStream: async () => ({
        readable: new ReadableStream<Uint8Array>(),
        writable: new WritableStream<Uint8Array>({
          write() {
            const written = Promise.withResolvers<void>();
            releases.push(written.resolve);
            held.resolve();
            return written.promise;
          },
          abort() {
            order.push("stream abort");
          },
        }),
      }),
      close() {
        if (!closing) open--;
        closing = true;
        order.push("transport close");
        closed.resolve();
      },
    };
  };
  return {
    factory,
    order,
    open: () => open,
    peak: () => peak,
    constructed: () => constructed,
    nextWrite() {
      held = Promise.withResolvers<void>();
      return held.promise;
    },
    release: () => releases.splice(0).forEach((resolve) => resolve()),
  };
}

test("closing a transport with a held write falls back before discovery", async () => {
  // Aborting a connect leaves its transport closing until the stream abort reaches its sink.
  // Subsequent callers fall back without starting discovery or waiting for the close.
  const relay = stuckTransports();
  const run = fixture(relay.factory);
  for (let cycle = 0; cycle < 3; cycle++) {
    const writing = relay.nextWrite();
    const abort = new AbortController();
    const opening = run.relay.connect(target, abort.signal);
    const held = await Promise.race([
      writing.then(() => true),
      opening.then(
        () => false,
        () => false,
      ),
    ]);
    if (held) abort.abort(new Error("caller stopped"));
    await opening.catch(() => {});
  }
  expect({ peak: relay.peak(), discoveries: run.discoveries(), websockets: run.sockets() }).toEqual(
    {
      peak: 1,
      discoveries: 1,
      websockets: 2,
    },
  );
  relay.release();
  await microtasks(20);
  expect(relay.open()).toBe(0);
  expect(relay.order).toEqual(["stream abort", "transport close"]);
  await run.relay.close();
}, 20000);

function allocationLimitedSession() {
  const warm = mockStream();
  const allocating = Promise.withResolvers<void>();
  const allocation = Promise.withResolvers<ReturnType<typeof mockStream>>();
  const closed = Promise.withResolvers<{ closeCode: number; reason: string }>();
  let allocations = 0;
  let closes = 0;
  const transport: WebTransportLike = {
    ready: Promise.resolve(),
    closed: closed.promise,
    createBidirectionalStream() {
      allocations++;
      if (allocations === 1) return Promise.resolve(warm);
      if (allocations !== 2) return Promise.resolve(mockStream());
      allocating.resolve();
      return allocation.promise;
    },
    close() {
      closes++;
    },
  };
  return {
    warm,
    allocating: allocating.promise,
    allocation,
    closed,
    closes: () => closes,
    transport,
  };
}

function cachedAllocation(replacement: WebTransportFactory) {
  const cached = allocationLimitedSession();
  let transports = 0;
  const run = fixture((url, options) =>
    ++transports === 1 ? cached.transport : replacement(url, options),
  );
  const connect = () => run.relay.connect(target, new AbortController().signal);
  return { ...run, ...cached, connect, transports: () => transports };
}

const idleClose = { closeCode: 2, reason: "session-idle" };
const cleanupClose = { closeCode: 0, reason: "cleanup" };

test("a cached allocation failure falls back once in either close notification order", async () => {
  for (const closeFirst of [true, false]) {
    const replacement = controlledSession();
    const run = cachedAllocation(replacement.factory);
    const reject = () =>
      run.allocation.reject(new Error("cached session stopped allocating streams"));
    const close = () => run.closed.resolve(idleClose);
    try {
      await (await run.connect()).writable.abort();
      const raced = run.connect();
      await run.allocating;
      if (closeFirst) close();
      else reject();
      await nextTurn();
      if (closeFirst) reject();
      else close();
      await raced;
      const afterRace = run.relay.carrier;
      await run.connect();
      expect({
        closeFirst,
        afterRace,
        next: run.relay.carrier,
        transports: run.transports(),
        sockets: run.sockets(),
        headers: replacement.state.headers,
      }).toEqual({
        closeFirst,
        afterRace: "websocket",
        next: "webtransport",
        transports: 2,
        sockets: 1,
        headers: 1,
      });
    } finally {
      run.closed.resolve(cleanupClose);
      await run.relay.close();
    }
  }
});

test("a cached session close after header submission fails without replay", async () => {
  const warm = mockStream();
  const silent = mockStream(new Uint8Array());
  const ended = Promise.withResolvers<void>();
  let allocations = 0;
  const run = fixture(() => ({
    ready: Promise.resolve(),
    closed: ended.promise,
    createBidirectionalStream: async () => (++allocations === 1 ? warm : silent),
    close: () => ended.resolve(),
  }));
  const connect = () => run.relay.connect(target, new AbortController().signal);
  try {
    await (await connect()).writable.abort();
    const opening = connect();
    void opening.catch(ignoreOutcome);
    await headerSubmitted(silent, opening);
    ended.resolve();
    await expect(opening).rejects.toHaveProperty("code", "ECONNRESET");
    expect(silent.headers).toHaveLength(1);
    expect(run.discoveries()).toBe(1);
    expect(run.sockets()).toBe(0);
  } finally {
    await run.relay.close();
  }
});

test("a full draining slot keeps the next session selectable and preserves both streams", async () => {
  const second = allocationLimitedSession();
  const run = cachedAllocation(() => second.transport);
  try {
    const first = (await run.connect()).readable.getReader();
    const retireFirst = run.connect();
    await run.allocating;
    run.allocation.reject(new Error("first session ran out of stream credit"));
    await retireFirst;
    expect(run.relay.carrier).toBe("websocket");

    const next = (await run.connect()).readable.getReader();
    const retireSecond = run.connect();
    await second.allocating;
    second.allocation.reject(new Error("second session ran out of stream credit"));
    await retireSecond;
    expect(run.relay.carrier).toBe("websocket");
    await run.connect();
    expect(run.relay.carrier).toBe("webtransport");
    expect(run.transports()).toBe(2);

    run.warm.output().enqueue(Uint8Array.of(0, 0, 0, 0, 1, 42));
    second.warm.output().enqueue(Uint8Array.of(0, 0, 0, 0, 1, 43));
    expect((await first.read()).value).toEqual(Uint8Array.of(42));
    expect((await next.read()).value).toEqual(Uint8Array.of(43));
    expect([run.closes(), second.closes()]).toEqual([0, 0]);
    await first.cancel();
    await nextTurn();
    expect([run.closes(), second.closes()]).toEqual([1, 0]);
  } finally {
    run.closed.resolve(cleanupClose);
    second.closed.resolve(cleanupClose);
    await run.relay.close();
  }
});

test("a fresh session allocation failure starts the WebTransport cooldown", async () => {
  const run = fixture(() => ({
    ...session(mockStream()),
    createBidirectionalStream: async () => {
      throw new Error("fresh session cannot allocate");
    },
  }));
  try {
    await run.relay.connect(target, new AbortController().signal);
    await run.relay.connect(target, new AbortController().signal);
    expect({
      carrier: run.relay.carrier,
      discoveries: run.discoveries(),
      sockets: run.sockets(),
    }).toEqual({
      carrier: "websocket",
      discoveries: 1,
      sockets: 2,
    });
  } finally {
    await run.relay.close();
  }
});

test("a connect during close dispatch leaves WebTransport on for the next connect", async () => {
  // Closing the selectable transport is local congestion. Only this attempt falls back or fails,
  // and later connects still try WebTransport.
  const outcomes: Record<string, unknown> = {};
  for (const carriers of [undefined, ["webtransport"] as const]) {
    const relay = stuckTransports({ later: () => session(mockStream()) });
    const run = fixture(relay.factory, undefined, carriers ? { carriers: carriers.slice() } : {});
    const writing = relay.nextWrite();
    const abort = new AbortController();
    const first = run.relay.connect(target, abort.signal);
    void first.catch(() => {});
    await writing;
    abort.abort(new Error("caller stopped"));
    await first.catch(() => {});
    const blocked = await run.relay.connect(target, new AbortController().signal).then(
      () => run.relay.carrier,
      (error: Error) => error.message,
    );
    relay.release();
    await microtasks(20);
    const next = await run.relay.connect(target, new AbortController().signal).then(
      () => run.relay.carrier,
      (error: Error) => error.message,
    );
    outcomes[carriers ? "webtransport only" : "both carriers"] = {
      blocked,
      next,
      transports: relay.constructed(),
    };
    await run.relay.close();
  }
  expect(outcomes).toEqual({
    "both carriers": { blocked: "websocket", next: "webtransport", transports: 2 },
    "webtransport only": { blocked: "ENETUNREACH", next: "webtransport", transports: 2 },
  });
}, 20000);

test("a stream abort that never settles still lets the session close its transport", async () => {
  // The session waits for the abort to reach the sink, never for the sink's abort to settle.
  const settles = handoffTransport({ reply: true, stallAbort: true });
  const run = fixture(settles.factory, undefined, { carriers: ["webtransport"] });
  void (await run.relay.connect(target, new AbortController().signal)).writable
    .getWriter()
    .write(new Uint8Array(16))
    .catch(() => {});
  await settles.writing;
  const closing = run.relay.close();
  settles.release();
  await expect(closing).resolves.toBeUndefined();
  expect(settles.order).toEqual(["stream abort", "transport close"]);

  const hangs = handoffTransport({ reply: true, stallAbort: true, close: "hangs" });
  const stuck = fixture(hangs.factory, undefined, { carriers: ["webtransport"] });
  void (await stuck.relay.connect(target, new AbortController().signal)).writable
    .getWriter()
    .write(new Uint8Array(16))
    .catch(() => {});
  await hangs.writing;
  const unsettled = stuck.relay.close();
  hangs.release();
  await expect(unsettled).rejects.toThrow();
  expect(hangs.order).toEqual(["stream abort", "transport close"]);
}, 15000);

test("a transport close that throws leaves the relay close rejected", async () => {
  const relay = handoffTransport({ reply: true, close: "throws" });
  const run = fixture(relay.factory, undefined, { carriers: ["webtransport"] });
  await run.relay.connect(target, new AbortController().signal);
  await expect(run.relay.close()).rejects.toThrow();
  expect(relay.order).toEqual(["stream abort", "transport close"]);
});

test("a draining connection does not make new connects fall back", async () => {
  const replacement = controlledSession();
  const run = cachedAllocation(replacement.factory);
  const clock = spyOn(globalThis, "setTimeout");
  const cleared = spyOn(globalThis, "clearTimeout");
  const oldClose = spyOn(run.closed.promise, "then");
  let expiredProbes = 0;
  const probe = async (rejectAllocation = false) => {
    const start = clock.mock.calls.length;
    const opening = run.connect();
    void opening.catch(ignoreOutcome);
    if (rejectAllocation) {
      await run.allocating;
      run.allocation.reject(new Error("stream credit exhausted"));
    }
    await nextTurn();

    const index = clock.mock.calls.findIndex(([, ms], i) => i >= start && ms === 3000);
    const fire = clock.mock.calls[index]?.[0];
    if (typeof fire !== "function") throw new Error("missing probe timer");
    const handle = clock.mock.results[index]?.value;
    if (!cleared.mock.calls.some(([timer]) => timer === handle)) {
      expiredProbes++;
      fire();
    }
    const stream = await opening;
    const carrier = run.relay.carrier;
    await stream.writable.abort();
    return carrier;
  };
  try {
    const first = await run.connect();
    const reader = first.readable.getReader();
    void reader.closed.catch(ignoreOutcome);
    const oldCloseCallbacks = oldClose.mock.calls.length;
    const outcomes = [];
    for (const rejectAllocation of [true, false, false, false]) {
      outcomes.push(await probe(rejectAllocation));
      run.warm.output().enqueue(Uint8Array.of(0, 0, 0, 0, 1, 42));
      expect((await reader.read()).value).toEqual(Uint8Array.of(42));
      expect(run.closes()).toBe(0);
      expect(oldClose.mock.calls).toHaveLength(oldCloseCallbacks);
    }
    await reader.cancel();
    const recovered = await run.connect();
    const afterDrain = run.relay.carrier;
    await recovered.writable.abort();
    expect({
      outcomes,
      afterDrain,
      discoveryCalls: run.discoveries(),
      transports: run.transports(),
      replacementHeaders: replacement.state.headers,
      sockets: run.sockets(),
      retiredCloses: run.closes(),
      expiredProbes,
    }).toEqual({
      outcomes: ["websocket", "webtransport", "webtransport", "webtransport"],
      afterDrain: "webtransport",
      discoveryCalls: 2,
      transports: 2,
      replacementHeaders: 4,
      sockets: 1,
      retiredCloses: 1,
      expiredProbes: 0,
    });
  } finally {
    clock.mockRestore();
    cleared.mockRestore();
    oldClose.mockRestore();
    run.closed.resolve(cleanupClose);
    await run.relay.close();
  }
});

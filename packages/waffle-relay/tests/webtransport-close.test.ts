// `close()` must be correct at any point of the rotation lifecycle, and a close that failed must not
// stop a later one from finishing the job.
import { expect, test } from "bun:test";
import { once } from "node:events";
import type { Server } from "node:http";
import { connect } from "node:net";
import { createNodeServer } from "../src/node-server.js";
import { createNativeRelay } from "../src/node-webtransport-internal.js";
import { WebTransportLifecycle, type EndpointState } from "../src/webtransport-lifecycle.js";
import { trackUdpSockets } from "./fixtures/udp-sockets.js";

type When = "inside" | "microtask" | "task";
const defer: Record<When, (run: () => void) => void> = {
  inside: (run) => run(),
  microtask: queueMicrotask,
  task: (run) => setImmediate(run),
};

function fixture(
  options: {
    report?: (state: string, generation: number) => void;
    /** Sees each certificate generation start, and can hold it. */
    generating?: (signal: AbortSignal) => void | Promise<void>;
    /** How many times each endpoint's stop rejects before it succeeds. */
    stopFailures?: number;
  } = {},
) {
  let wall = 100000;
  let elapsed = 0;
  let spendAfterRead = 0;
  let check = () => {};
  let generations = 0;
  const running = new Set<number>();
  const owner = new WebTransportLifecycle(
    {
      rotationMs: 1000,
      hashMode: true,
      certificate: async (signal) => {
        await options.generating?.(signal);
        return {
          cert: "fixture",
          key: "fixture",
          starts: wall,
          expires: wall + 13 * 86400000,
          hash: { algorithm: "sha-256", value: "fixture" },
        };
      },
      construct() {
        const id = ++generations;
        const closed = Promise.withResolvers<void>();
        let failures = options.stopFailures ?? 0;
        return {
          ready: Promise.resolve(),
          closed: closed.promise,
          port: () => 4433,
          start() {
            running.add(id);
          },
          fence() {},
          async stop() {
            if (failures-- > 0) throw new Error("endpoint did not stop");
            running.delete(id);
            closed.resolve();
          },
        };
      },
      discovery: () => ({ url: "https://127.0.0.1:4433/v1/tcp/wt" }),
      log() {},
    },
    {
      wallNow: () => wall,
      monotonicNow() {
        const now = performance.now() + elapsed;
        elapsed += spendAfterRead;
        spendAfterRead = 0;
        return now;
      },
      scheduleCheck(callback) {
        check = callback;
        return () => {};
      },
      endpointStateChanged: (state, generation) => options.report?.(state, generation),
    },
  );
  return {
    owner,
    running,
    /** Moves the deadline clock forward. */
    spend(ms: number) {
      elapsed += ms;
    },
    /** Leaves the next deadline to be created 50 ms of its time. */
    expireNextDeadline() {
      spendAfterRead = 11_950;
    },
    rotate() {
      wall += 1001;
      check();
    },
  };
}

const points: [EndpointState, number, When][] = [
  ["recycling", 1, "inside"],
  ["recycling", 1, "microtask"],
  ["recycling", 1, "task"],
  ["serving", 2, "inside"],
  ["serving", 2, "microtask"],
  ["serving", 2, "task"],
];
test.each(points)("close at %s of generation %i, %s, releases every endpoint", async (...point) => {
  const [state, generation, when] = point;
  const sockets = trackUdpSockets();
  const closing = Promise.withResolvers<Promise<void>>();
  let ahead = 0;
  let check = () => {};
  const native = createNativeRelay(
    {
      credential: "http-credential-123",
      allowedOrigins: ["https://relay.example"],
      tcp: {
        tokenSecret: crypto.getRandomValues(new Uint8Array(32)),
        destinations: [],
        webtransport: { bind: { host: "127.0.0.1", port: 0 }, rotationMs: 60_000 },
      },
    },
    {
      wallNow: () => Date.now() + ahead,
      monotonicNow: () => performance.now(),
      scheduleCheck(callback) {
        check = callback;
        return () => {};
      },
      endpointStateChanged(reported, at) {
        if (reported !== state || at !== generation) return;
        defer[when](() => closing.resolve(native.relay.close()));
      },
    },
  );
  try {
    await native.relay.tcp!.ready;
    ahead = 61_000;
    check();
    await closing.promise.then((closed) => closed);
    expect(native.lifecycle().status()).toMatchObject({ state: "closed", ownedEndpoints: 0 });
    expect(sockets.open.size).toBe(0);
  } finally {
    sockets.restore();
    await native.relay.close();
  }
});

test("a close that failed is tried again by the next one", async () => {
  const run = fixture({ stopFailures: 1 });
  await run.owner.ready;
  await expect(run.owner.close()).rejects.toThrow("unsettled");
  expect(run.owner.status()).toMatchObject({ state: "failed", ownedEndpoints: 1 });
  await run.owner.close();
  expect(run.owner.status()).toMatchObject({
    state: "closed",
    ownedEndpoints: 0,
    cleanupFailed: false,
  });
  expect(run.running.size).toBe(0);
});

function relayServer(run: ReturnType<typeof fixture>, close: () => Promise<void>) {
  return createNodeServer(
    {
      credential: "separate-http-fixture",
      allowedOrigins: ["http://localhost:3000"],
      tcp: { tokenSecret: new Uint8Array(32), log() {} },
    },
    () => ({
      ready: run.owner.ready,
      failure: run.owner.failure,
      counters: [],
      discovery: () => run.owner.discovery(),
      status: () => run.owner.status(),
      closeBudget: () => run.owner.closeBudget(),
      revoke: () => run.owner.revoke(),
      close,
    }),
  );
}

test("a relay server whose endpoint failed to stop can still be closed", async () => {
  const run = fixture({ stopFailures: 1 });
  const relay = relayServer(run, () => run.owner.close());
  await run.owner.ready;
  await expect(relay.close()).rejects.toThrow("unsettled");
  await relay.close();
  expect(run.running.size).toBe(0);
});

test("a relay server that ran out of time closing gets a new deadline", async () => {
  const run = fixture();
  const carrier = Promise.withResolvers<void>();
  const relay = relayServer(run, () => run.owner.close().then(() => carrier.promise));
  await run.owner.ready;
  run.expireNextDeadline();
  await expect(relay.close()).rejects.toThrow("deadline");
  carrier.resolve();
  await relay.close();
});

/**
 * Leaves the listening server owning one real connection, from a refused upgrade, that it cannot
 * destroy until the returned release is called.
 */
async function holdConnection(server: Server): Promise<() => void> {
  let destroy = () => {};
  server.prependListener("upgrade", (_request, socket) => {
    const original = socket.destroy;
    socket.destroy = () => socket;
    destroy = () => original.call(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing fixture listener");
  const client = connect({ host: "127.0.0.1", port: address.port, allowHalfOpen: true });
  client.on("error", () => {});
  client.write(
    "GET /refused HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
  );
  await once(client, "data");
  return () => {
    destroy();
    client.destroy();
  };
}

test("an HTTP shutdown that outlasts TCP can time out repeatedly and still finish", async () => {
  const run = fixture();
  const relay = relayServer(run, () => run.owner.close());
  await run.owner.ready;
  const release = await holdConnection(relay.server);
  try {
    for (const _attempt of [1, 2]) {
      run.expireNextDeadline();
      await expect(relay.close()).rejects.toThrow("deadline");
      expect(run.running.size).toBe(0);
    }
  } finally {
    release();
  }
  await relay.close();
});

test("a retry does not report success before the listener has closed", async () => {
  const run = fixture({ stopFailures: 1 });
  const relay = relayServer(run, () => run.owner.close());
  await run.owner.ready;
  const release = await holdConnection(relay.server);
  try {
    await expect(relay.close()).rejects.toThrow("unsettled");
    expect(relay.server.listening).toBe(false);
    run.expireNextDeadline();
    await expect(relay.close()).rejects.toThrow("deadline");
  } finally {
    release();
  }
  await relay.close();
});

test("close() reentered from the rotation's abort signal joins the same attempt", async () => {
  const states: string[] = [];
  let reentered: Promise<void> | undefined;
  const run = fixture({
    report: (state) => states.push(state),
    generating: (signal) =>
      signal.addEventListener("abort", () => {
        reentered = run.owner.close();
      }),
  });
  await run.owner.ready;
  run.rotate();
  const closing = run.owner.close();
  expect(reentered).toBe(closing);
  await closing;
  expect(states.filter((state) => state === "closed")).toHaveLength(1);
});

test("an immediate retry after a timeout during a rotation gets a new deadline", async () => {
  const held = Promise.withResolvers<void>();
  let generations = 0;
  const run = fixture({ generating: () => (++generations === 2 ? held.promise : undefined) });
  const relay = relayServer(run, () => run.owner.close());
  await run.owner.ready;
  run.expireNextDeadline();
  run.rotate();
  // Retry from the rejection itself, with the first deadline spent however its timer rounded.
  await relay.close().then(
    () => expect.unreachable("the held rotation should outlast the first deadline"),
    async (error: Error) => {
      expect(error.message).toContain("deadline");
      run.spend(1000);
      held.resolve();
      await relay.close();
    },
  );
  expect(run.owner.status()).toMatchObject({ state: "closed", ownedEndpoints: 0 });
});

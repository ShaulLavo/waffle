// `close()` must be correct at any point of the rotation lifecycle, and a close that failed must not
// stop a later one from finishing the job.
import { expect, test } from "bun:test";
import { createNodeServer } from "../src/node-server.js";
import { WebTransportLifecycle, type EndpointState } from "../src/webtransport-lifecycle.js";

type When = "inside" | "microtask" | "task";
const defer: Record<When, (run: () => void) => void> = {
  inside: (run) => run(),
  microtask: queueMicrotask,
  task: (run) => setImmediate(run),
};

function fixture(
  options: {
    report?: (state: string, generation: number) => void;
    /** How many times each endpoint's stop rejects before it succeeds. */
    stopFailures?: number;
  } = {},
) {
  let wall = 100000;
  let elapsed = 0;
  let check = () => {};
  let generations = 0;
  const running = new Set<number>();
  const owner = new WebTransportLifecycle(
    {
      rotationMs: 1000,
      hashMode: true,
      certificate: async () => ({
        cert: "fixture",
        key: "fixture",
        starts: wall,
        expires: wall + 13 * 86400000,
        hash: { algorithm: "sha-256", value: "fixture" },
      }),
      construct() {
        const id = ++generations;
        const closed = Promise.withResolvers<void>();
        let failures = options.stopFailures ?? 0;
        return {
          ready: Promise.resolve(),
          closed: closed.promise,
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
      monotonicNow: () => performance.now() + elapsed,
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
    /** Spends `ms` of whatever deadline is running. */
    spend(ms: number) {
      elapsed += ms;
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
  const closing = Promise.withResolvers<Promise<void>>();
  const run = fixture({
    report(reported, at) {
      if (reported !== state || at !== generation) return;
      defer[when](() => closing.resolve(run.owner.close()));
    },
  });
  await run.owner.ready;
  run.rotate();
  await closing.promise.then((closed) => closed);
  expect(run.owner.status()).toMatchObject({ state: "closed", ownedEndpoints: 0 });
  expect(run.running.size).toBe(0);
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
  run.owner.closeBudget();
  run.spend(11_950);
  await expect(relay.close()).rejects.toThrow("deadline");
  carrier.resolve();
  await relay.close();
});

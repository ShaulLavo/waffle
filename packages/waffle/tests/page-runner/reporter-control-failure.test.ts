import { expect, test } from "bun:test";
import { Collector } from "../../testing/page-runner/collector.js";
import { dispatchReports } from "../../testing/page-runner/collector-fetch.js";
import { OrderedReporter } from "../../testing/page-runner/ordered-reporter.js";
import type { Body } from "../../testing/page-runner/protocol.js";

type Mode = "live" | "slow" | "unbound" | "timeout" | "stalled-body" | "malformed" | "gone";
type Fixture = {
  reporter: OrderedReporter<Body>;
  collector: Collector;
  requests: string[];
  stopServer(): Promise<void>;
};

// Longer than the reporter's old fixed 1.5 s control deadline, well inside the host budget.
const slowReplyMs = 2000;

function stalledBody(): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"kind":'));
    },
  });
  return new Response(stream, { headers: { "Content-Type": "application/json" } });
}

async function control(
  mode: Mode,
  heartbeatMs: number,
  use: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const collector = new Collector("control-run", [], [], { listIds: () => [], check() {} });
  collector.expect({ id: "list", role: "list", caseIds: [] }, "token", "http://fixture/", "root");
  const held = Promise.withResolvers<Response>();
  const requests: string[] = [];
  const dispatch = async (request: Request) =>
    (await dispatchReports(request, {
      receive: (body) => collector.receive(body),
      heartbeat: (body) => collector.heartbeat(body),
      retirement: () => collector.reply(),
      fail: (category, detail) => collector.fail(category, detail),
    })) ?? new Response(null, { status: 404 });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (path !== "/heartbeat") return dispatch(request);
      if (mode === "timeout") return held.promise;
      if (mode === "stalled-body") return stalledBody();
      if (mode === "malformed") return new Response("PRIVATE_RESPONSE_CANARY");
      if (mode === "slow") await Bun.sleep(slowReplyMs);
      return dispatch(request);
    },
  });
  const origin = server.url;
  let stopped: Promise<void> | undefined;
  const stopServer = () => (stopped ??= server.stop(true));
  const reporter = new OrderedReporter<Body>(
    "control-run",
    (url, init) => fetch(new URL(url, origin), init),
    undefined,
    undefined,
    heartbeatMs,
  );
  try {
    if (mode !== "unbound") await reporter.send({ kind: "hello", token: "token", group: "list" });
    if (mode === "gone") await stopServer();
    await use({ reporter, collector, requests, stopServer });
  } finally {
    held.resolve(Response.json({ kind: "live", retire: false }));
    await reporter.stop();
    await stopServer();
  }
}

function aborted(reporter: OrderedReporter<Body>): Promise<void> {
  const signal = Promise.withResolvers<void>();
  reporter.signal.addEventListener("abort", () => signal.resolve(), { once: true });
  return signal.promise;
}

const invalidReply = "Invalid collector control reply";
const heartbeatFailed = "Collector heartbeat failed";
const failures = {
  unbound: { failure: invalidReply, error: invalidReply, phase: "reply", status: 409 },
  malformed: { failure: invalidReply, error: invalidReply, phase: "reply", status: 200 },
  timeout: { failure: heartbeatFailed, error: "TimeoutError", phase: "transport", status: null },
  "stalled-body": { failure: heartbeatFailed, error: "TimeoutError", phase: "reply", status: 200 },
  gone: { failure: heartbeatFailed, error: "", phase: "transport", status: null },
} as const;

for (const [mode, expected] of Object.entries(failures) as [
  keyof typeof failures,
  (typeof failures)[keyof typeof failures],
][]) {
  // Lost hosts wait for the whole budget; a gone host or a bad reply must not wait at all,
  // so those modes use a budget far beyond the test timeout.
  const deadline = mode === "timeout" || mode === "stalled-body";
  const heartbeatMs = deadline ? 300 : 60_000;
  test(`heartbeat control failure retains request evidence for ${mode}`, () =>
    control(mode, heartbeatMs, async ({ reporter, collector, requests }) => {
      const failed = aborted(reporter);
      reporter.startHeartbeat(10);
      await failed;
      await reporter.stop();
      expect(reporter.observation.failure).toBe(expected.failure);
      expect(reporter.observation.controlFailure).toMatchObject({
        run: "control-run",
        doc: reporter.observation.doc,
        method: "POST",
        path: "/heartbeat",
        phase: expected.phase,
        status: expected.status,
        abort: deadline ? expect.stringContaining("TimeoutError") : null,
        error: expect.stringContaining(expected.error),
      });
      // One heartbeat is in flight at a time: a slow host is never sent a second one.
      expect(requests.filter((path) => path === "/heartbeat")).toHaveLength(
        mode === "gone" ? 0 : 1,
      );
      expect(reporter.controlsPending).toBe(0);
      expect(JSON.stringify(reporter.observation.controlFailure)).not.toContain(
        "PRIVATE_RESPONSE_CANARY",
      );
      expect(collector.failures.map((failure) => failure.category)).toEqual(
        mode === "unbound" ? ["protocol"] : [],
      );
      const first = reporter.observation.controlFailure;
      await expect(
        reporter.control("/retire?doc=private-query", { method: "POST" }),
      ).rejects.toThrow();
      expect(reporter.observation.controlFailure).toBe(first);
    }));
}

test(
  "a heartbeat reply slower than the old fixed deadline keeps the run within the host budget",
  () =>
    control("slow", 10_000, async ({ reporter, collector, requests }) => {
      reporter.startHeartbeat(10);
      while (requests.filter((path) => path === "/heartbeat").length < 2) await Bun.sleep(50);
      await reporter.stop();
      expect(reporter.signal.aborted).toBe(false);
      expect(reporter.observation.failure).toBeNull();
      expect(reporter.observation.controlFailure).toBeNull();
      expect(collector.failures).toEqual([]);
    }),
  15_000,
);

test("a healthy heartbeat and collector cancellation do not fabricate a request failure", () =>
  control("live", 60_000, async ({ reporter, collector }) => {
    const init = {
      method: "POST",
      body: JSON.stringify({
        kind: "heartbeat",
        run: reporter.run,
        doc: reporter.observation.doc,
        failure: null,
      }),
    };
    expect(await reporter.control("/heartbeat", init)).toEqual({ kind: "live", retire: false });
    collector.abandon("control cancellation");
    expect(await reporter.control("/heartbeat", init)).toEqual({ kind: "cancelled" });
    expect(reporter.observation.failure).toBe("Collector cancelled reporting");
    expect(reporter.observation.controlFailure).toBeNull();
  }));

test("diagnostic formatting cannot replace the original control rejection", async () => {
  const rejected = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error("diagnostic inspection refused");
      },
    },
  );
  const reporter = new OrderedReporter("control-run", async () => {
    throw rejected;
  });
  await expect(reporter.control("/heartbeat", { method: "POST" })).rejects.toBe(rejected);
  expect(reporter.controlsPending).toBe(0);
});

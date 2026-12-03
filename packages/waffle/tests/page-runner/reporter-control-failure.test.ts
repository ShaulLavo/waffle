import { expect, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import { Collector } from "../../testing/page-runner/collector.js";
import { dispatchReports } from "../../testing/page-runner/collector-fetch.js";
import { OrderedReporter } from "../../testing/page-runner/ordered-reporter.js";
import type { Body } from "../../testing/page-runner/protocol.js";

type Mode =
  | "live"
  | "slow"
  | "unbound"
  | "timeout"
  | "stalled-body"
  | "error-held"
  | "malformed"
  | "gone"
  | "error-once"
  | "malformed-once"
  | "reset-once";
type Fixture = {
  reporter: OrderedReporter<Body>;
  collector: Collector;
  requests: string[];
  /** Resolves when the server receives the given (1-based) heartbeat. */
  heartbeat(count: number): Promise<void>;
  /** Resolves when the reporter starts reading a heartbeat reply body. */
  parsing: Promise<void>;
  /** Fires the control deadline in place of the reporter's timer (stalled-body only). */
  expire(): void;
};

// Longer than the reporter's old fixed 1.5 s control deadline, well inside the host budget.
const slowReplyMs = 2000;
// Generous caps for events that must happen promptly; outcomes, not durations, are asserted.
const hangCapMs = 4000;

async function within<T>(promise: Promise<T>, label: string, ms = hangCapMs): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not happen within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, cap]);
  } finally {
    clearTimeout(timer);
  }
}

function openBody(
  streams: ReadableStreamDefaultController<Uint8Array>[],
  status: number,
  prefix: string,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streams.push(controller);
      controller.enqueue(new TextEncoder().encode(prefix));
    },
  });
  return new Response(stream, { status, headers: { "Content-Type": "application/json" } });
}

function closeBodies(streams: ReadableStreamDefaultController<Uint8Array>[]): void {
  for (const stream of streams.splice(0)) {
    try {
      stream.close();
    } catch {
      // The reporter already cancelled this body.
    }
  }
}

/**
 * Answers the first heartbeat with 200 headers and part of a body, then resets the connection once
 * the client holds the response, so the headers are known to have arrived first.
 */
async function resettingServer(): Promise<{
  origin: string;
  take(): boolean;
  /** The client received the response headers. */
  received(): void;
  close(): void;
}> {
  const headers = Promise.withResolvers<void>();
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("data", () => {
      socket.write(
        'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n{"kind":',
      );
      void headers.promise.then(() => socket.resetAndDestroy());
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No TCP address");
  let taken = false;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    take: () => !taken && (taken = true),
    received: () => headers.resolve(),
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

async function control(
  mode: Mode,
  heartbeatMs: number,
  use: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const collector = new Collector("control-run", [], [], { listIds: () => [], check() {} });
  collector.expect({ id: "list", role: "list", caseIds: [] }, "token", "http://fixture/", "root");
  const held = Promise.withResolvers<Response>();
  const parsing = Promise.withResolvers<void>();
  const requests: string[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const arrivals: PromiseWithResolvers<void>[] = [];
  const arrival = (count: number) => (arrivals[count] ??= Promise.withResolvers<void>());
  let beats = 0;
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
      arrival(++beats).resolve();
      if (mode === "error-once" && beats === 1) return new Response(null, { status: 503 });
      if (mode === "malformed-once" && beats === 1) return new Response("PRIVATE_RESPONSE_CANARY");
      if (mode === "timeout") return held.promise;
      if (mode === "stalled-body") return openBody(streams, 200, '{"kind":');
      if (mode === "error-held") return openBody(streams, 503, '{"kind":"live"');
      if (mode === "malformed") return new Response("PRIVATE_RESPONSE_CANARY");
      if (mode === "slow") await Bun.sleep(slowReplyMs);
      return dispatch(request);
    },
  });
  const origin = server.url;
  const reset = mode === "reset-once" ? await resettingServer() : undefined;
  const reporter = new OrderedReporter<Body>(
    "control-run",
    async (url, init) => {
      const resetting = url === "/heartbeat" && reset?.take() === true;
      const response = await fetch(new URL(url, resetting ? reset?.origin : origin), init);
      if (resetting) reset?.received();
      if (url !== "/heartbeat") return response;
      const read = response.text.bind(response);
      response.text = () => {
        parsing.resolve();
        return read();
      };
      return response;
    },
    undefined,
    undefined,
    heartbeatMs,
  );
  const deadline = new AbortController();
  if (mode === "stalled-body") reporter.clock.abortTimeout = () => deadline.signal;
  const expire = () => deadline.abort(new DOMException("signal timed out", "TimeoutError"));
  let stopped: Promise<void> | undefined;
  const stopServer = () => (stopped ??= server.stop(true));
  try {
    if (mode !== "unbound") await reporter.send({ kind: "hello", token: "token", group: "list" });
    if (mode === "gone") await stopServer();
    await use({
      reporter,
      collector,
      requests,
      heartbeat: (count) => arrival(count).promise,
      parsing: parsing.promise,
      expire,
    });
  } finally {
    held.resolve(Response.json({ kind: "live", retire: false }));
    closeBodies(streams);
    reset?.close();
    await stopServer();
    await within(reporter.stop(), "reporter teardown");
  }
}

function aborted(reporter: OrderedReporter<Body>): Promise<void> {
  const signal = Promise.withResolvers<void>();
  reporter.signal.addEventListener("abort", () => signal.resolve(), { once: true });
  return signal.promise;
}

const heartbeatFailed = "Collector heartbeat failed";
const failures = {
  unbound: { kind: "HTTP 409", error: "HTTP status 409", phase: "reply", status: 409 },
  malformed: {
    kind: "malformed HTTP 200 reply",
    error: "is not JSON",
    phase: "reply",
    status: 200,
  },
  timeout: {
    kind: "no complete reply within 300 ms",
    error: "TimeoutError",
    phase: "transport",
    status: null,
  },
  "stalled-body": {
    kind: "no complete reply within 60000 ms",
    error: "TimeoutError",
    phase: "reply",
    status: 200,
  },
  "error-held": { kind: "HTTP 503", error: "HTTP status 503", phase: "reply", status: 503 },
  gone: { kind: "transport failure", error: "", phase: "transport", status: null },
} as const;

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Every heartbeat failure names its kind, how long the request ran and the rejection, and the abort
// reason keeps the original rejection as its cause.
function expectFailure(
  reporter: OrderedReporter<Body>,
  expected: (typeof failures)[keyof typeof failures],
): void {
  const reason: unknown = reporter.signal.reason;
  // A missing failure becomes "" and fails the pattern below.
  const failure = reporter.observation.failure ?? "";
  expect(failure).toMatch(
    new RegExp(
      `^${heartbeatFailed} after \\d+ ms \\(${escaped(expected.kind)}\\): .*${expected.error}`,
    ),
  );
  expect(failure).not.toContain("PRIVATE_RESPONSE_CANARY");
  expect(reason).toBeInstanceOf(Error);
  expect((reason as Error).message).toBe(failure);
  expect((reason as Error).cause).toBeDefined();
  expect(String((reason as Error).cause)).toContain(expected.error);
}

for (const [mode, expected] of Object.entries(failures) as [
  keyof typeof failures,
  (typeof failures)[keyof typeof failures],
][]) {
  // Only a reply held before its headers waits for the real budget. A gone host and an error or
  // malformed reply fail without waiting, so they use a budget far beyond the hang cap. The
  // stalled body fails when the test fires its deadline after the reporter starts parsing.
  const deadline = mode === "timeout" || mode === "stalled-body";
  const heartbeatMs = mode === "timeout" ? 300 : 60_000;
  test(`heartbeat control failure retains request evidence for ${mode}`, () =>
    control(mode, heartbeatMs, async ({ reporter, collector, requests, parsing, expire }) => {
      const failed = aborted(reporter);
      reporter.startHeartbeat(10);
      if (mode === "stalled-body") {
        await within(parsing, "stalled heartbeat body parse");
        expire();
      }
      await within(failed, `${mode} heartbeat failure`);
      await within(reporter.stop(), `${mode} reporter stop`);
      expectFailure(reporter, expected);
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
    control("slow", 10_000, async ({ reporter, collector, heartbeat }) => {
      reporter.startHeartbeat(10);
      await within(heartbeat(2), "second heartbeat after a slow reply", slowReplyMs + hangCapMs);
      await within(reporter.stop(), "slow-reply reporter stop");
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
        detail: null,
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

test("the heartbeat after a failed one tells the host why the page stopped reporting", async () => {
  const bodies: unknown[] = [];
  const second = Promise.withResolvers<void>();
  const post = async (_url: string, init: RequestInit): Promise<Response> => {
    bodies.push(JSON.parse(String(init.body)));
    if (bodies.length === 1) throw new DOMException("signal timed out", "TimeoutError");
    second.resolve();
    return Response.json({ kind: "cancelled" });
  };
  const reporter = new OrderedReporter<Body>("control-run", post, 10_000, {}, 60_000);
  try {
    reporter.startHeartbeat(5);
    await within(second.promise, "heartbeat after the failed one");
  } finally {
    await within(reporter.stop(), "detail reporter stop");
  }
  expect(reporter.observation.failure).toMatch(
    /^Collector heartbeat failed after \d+ ms \(transport failure\): TimeoutError: signal timed out$/,
  );
  expect(bodies[0]).toMatchObject({ failure: null, detail: null });
  expect(bodies[1]).toMatchObject({ failure: "cancelled", detail: reporter.observation.failure });
});

async function hostReason(
  mode: "error-once" | "malformed-once" | "reset-once",
): Promise<string | undefined> {
  let reason: string | undefined;
  // The reset heartbeat goes to its own server, so the collector sees the next one first.
  const next = mode === "reset-once" ? 1 : 2;
  await control(mode, 60_000, async ({ reporter, collector, heartbeat }) => {
    reporter.startHeartbeat(10);
    await within(heartbeat(next), `${mode} heartbeat after the rejected one`);
    await within(reporter.stop(), `${mode} reporter stop`);
    reason = collector.failures.find((failure) => failure.category === "page-reporting")?.detail;
  });
  return reason;
}

test("the host records distinct reasons for an error status and a malformed reply", async () => {
  const status = await hostReason("error-once");
  const malformed = await hostReason("malformed-once");
  expect(status).toMatch(/^cancelled: Collector heartbeat failed after \d+ ms \(HTTP 503\): /);
  expect(malformed).toMatch(
    /^cancelled: Collector heartbeat failed after \d+ ms \(malformed HTTP 200 reply\): /,
  );
  expect(malformed).not.toContain("PRIVATE_RESPONSE_CANARY");
});

test("a connection reset after 200 headers reaches the host as a transport failure with its cause", async () => {
  const reason = await hostReason("reset-once");
  expect(reason).toMatch(
    /^cancelled: Collector heartbeat failed after \d+ ms \(transport failure\): \S/,
  );
  // The read rejection itself, not a parse message, follows the kind.
  expect(reason).toContain("ECONNRESET");
  expect(reason).not.toContain("is not JSON");
  expect(reason).not.toContain("malformed");
});

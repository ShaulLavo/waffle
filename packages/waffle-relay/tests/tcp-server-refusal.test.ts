import { afterEach, expect, test } from "bun:test";
import { createServer } from "node:net";
import { ServerWebTransportStream } from "../src/tcp-webtransport-server-stream.js";
import { TcpAdmissions, tcpPolicy } from "../src/tcp-policy.js";
import { encodeOpenHeader, type OpenRequest } from "../src/tcp-protocol.js";
import { mintRelayToken } from "../src/token.js";
import { LifecycleBudget } from "../src/webtransport-lifecycle.js";

// Distinct delays let the test own exactly the server's header and connect deadlines.
const HEADER_MS = 111_111;
const CONNECT_MS = 222_222;
const secret = crypto.getRandomValues(new Uint8Array(32));
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
interface Deadline {
  readonly callback: () => void;
  cleared: boolean;
}
const deadlines = new Map<number, Deadline[]>();

function controlDeadlines(): void {
  const owned = new Set<Deadline>();
  globalThis.setTimeout = ((callback: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== HEADER_MS && ms !== CONNECT_MS) return realSetTimeout(callback, ms, ...rest);
    const entry: Deadline = { callback, cleared: false };
    owned.add(entry);
    deadlines.set(ms, (deadlines.get(ms) ?? []).concat(entry));
    return entry;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: unknown) => {
    if (owned.has(handle as Deadline)) (handle as Deadline).cleared = true;
    else realClearTimeout(handle as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout;
}
/** Fires every still-armed server deadline with this delay. */
function expire(ms: number): void {
  for (const entry of deadlines.get(ms) ?? []) if (!entry.cleared) entry.callback();
}
afterEach(() => {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  deadlines.clear();
});

async function until(ready: () => boolean): Promise<void> {
  const end = performance.now() + 10_000;
  while (!ready()) {
    if (performance.now() > end) throw new Error("condition never became true");
    await new Promise((resolve) => realSetTimeout(resolve, 1));
  }
}

/**
 * A stream whose STOP_SENDING, reply write, transport FIN and writable reset are recorded in
 * order. `hold` keeps the named sink operation pending until `proceed` is called.
 */
function refusalStream(header: Uint8Array, hold: "write" | "close") {
  const events: string[] = [];
  const gate = Promise.withResolvers<void>();
  const code = (reason: unknown) => (reason as { code?: number } | undefined)?.code ?? "none";
  const stream = {
    readable: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(header);
      },
      cancel(reason) {
        events.push(`stop ${code(reason)}`);
      },
    }),
    writable: new WritableStream<Uint8Array>({
      async write() {
        events.push("reply");
        if (hold === "write") await gate.promise;
      },
      async close() {
        events.push("fin");
        if (hold === "close") await gate.promise;
      },
      abort(reason) {
        events.push(`reset ${code(reason)}`);
      },
    }),
  };
  return { stream, events, proceed: () => gate.resolve() };
}

type Destinations = Parameters<typeof tcpPolicy>[0]["destinations"];
function connection(
  stream: ReturnType<typeof refusalStream>["stream"],
  destinations: Destinations = [],
) {
  const policy = tcpPolicy(
    {
      tokenSecret: secret,
      destinations,
      limits: {
        headerTimeoutMs: HEADER_MS,
        connectTimeoutMs: CONNECT_MS,
        maxConnectionsPerSubject: 1,
      },
      log: () => {},
    },
    [],
  );
  const admissions = new TcpAdmissions(policy.limits);
  const release = admissions.reserve();
  const session = Promise.withResolvers<void>();
  let closeRequests = 0;
  const server = new ServerWebTransportStream(
    stream,
    policy,
    admissions,
    release,
    () => {},
    () => closeRequests++,
    session.promise,
  );
  return {
    server,
    admissions,
    closeRequests: () => closeRequests,
    closeSession: () => session.resolve(),
  };
}
async function deniedHeader(): Promise<Uint8Array> {
  const token = await mintRelayToken(secret, {
    exp: Math.floor(Date.now() / 1000) + 600,
    sub: "s",
  });
  const request: OpenRequest = { v: 1, token, host: "db.example", port: 5432, window: 65536 };
  return encodeOpenHeader(request);
}
/** A loopback port with no listener, so a dial to it is refused. */
async function refusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
/**
 * Revokes the refusal whose FIN is held with a real shutdown budget that has expired, either
 * before the revoke or just after it. Cleanup must still stop the client's direction, and the
 * stream locks must come back once the session and FIN settle. Returns the recorded events and
 * how many session closes cleanup requested.
 */
async function revokeWithExpiredBudget(
  timing: "before" | "after",
  destinations: Destinations,
): Promise<{ events: string[]; closeRequests: number }> {
  const { stream, events, proceed } = refusalStream(await deniedHeader(), "close");
  const { server, closeRequests, closeSession } = connection(stream, destinations);
  await until(() => events.includes("fin"));
  let now = 0;
  const budget = new LifecycleBudget(() => now, 1000);
  if (timing === "before") now = 2000;
  server.revoke("shutdown", budget);
  now = 2000;
  await expect(server.done).rejects.toThrow("WebTransport lifecycle deadline");
  expect(events).toContain("stop 4");
  const requested = closeRequests();
  closeSession();
  proceed();
  await until(() => !stream.readable.locked && !stream.writable.locked);
  return { events, closeRequests: requested };
}

test("a header deadline cannot interrupt a refusal whose reply write is in progress", async () => {
  controlDeadlines();
  // No window: the header is refused with "protocol" while the header deadline is armed.
  const header = encodeOpenHeader({ v: 1, token: "t", host: "db.example", port: 5432 } as never);
  const { stream, events, proceed } = refusalStream(header, "write");
  const { server, admissions } = connection(stream);
  await until(() => events.includes("reply"));
  expire(HEADER_MS);
  proceed();
  await server.done;
  expect(events).toEqual(["reply", "fin", "stop 1"]);
  expect(admissions.active).toBe(0);
});

test("a connect deadline cannot restart a refusal whose FIN is in progress", async () => {
  controlDeadlines();
  const { stream, events, proceed } = refusalStream(await deniedHeader(), "close");
  const { server, admissions } = connection(stream);
  await until(() => events.includes("fin"));
  expire(CONNECT_MS);
  proceed();
  await server.done;
  expect(events).toEqual(["reply", "fin", "stop 1"]);
  expect(admissions.active).toBe(0);
  // maxConnectionsPerSubject is 1, so this throws "limit" if the refused open kept its slot.
  admissions.subject("s")();
});

test.each(["before", "after"] as const)(
  "a destination refusal revoked with its budget expired %s the revoke still stops and closes",
  async (timing) => {
    // As on main: the stop goes out and the missed reset deadline requests the session close.
    expect(await revokeWithExpiredBudget(timing, [])).toEqual({
      events: ["reply", "fin", "stop 4"],
      closeRequests: 1,
    });
  },
);

test.each(["before", "after"] as const)(
  "a refused dial revoked with its budget expired %s the revoke still stops",
  async (timing) => {
    // The refused target leaves a socket for cleanup to close first. As on main, that close's
    // expired budget ends cleanup, so the stop goes out without a session close request.
    const connect = { host: "127.0.0.1", port: await refusedPort() };
    const destinations = [{ host: "db.example", port: 5432, connect }];
    expect(await revokeWithExpiredBudget(timing, destinations)).toEqual({
      events: ["reply", "fin", "stop 4"],
      closeRequests: 0,
    });
  },
);

import { afterEach, expect, test } from "bun:test";
import { ServerWebTransportStream } from "../src/tcp-webtransport-server-stream.js";
import { TcpAdmissions, tcpPolicy } from "../src/tcp-policy.js";
import { encodeOpenHeader, type OpenRequest } from "../src/tcp-protocol.js";
import { mintRelayToken } from "../src/token.js";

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

function connection(stream: ReturnType<typeof refusalStream>["stream"]) {
  const policy = tcpPolicy(
    {
      tokenSecret: secret,
      destinations: [],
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
  const server = new ServerWebTransportStream(
    stream,
    policy,
    admissions,
    release,
    () => {},
    () => {},
    new Promise(() => {}),
  );
  return { server, admissions };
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
  const token = await mintRelayToken(secret, {
    exp: Math.floor(Date.now() / 1000) + 600,
    sub: "s",
  });
  const request: OpenRequest = { v: 1, token, host: "db.example", port: 5432, window: 65536 };
  const { stream, events, proceed } = refusalStream(encodeOpenHeader(request), "close");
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

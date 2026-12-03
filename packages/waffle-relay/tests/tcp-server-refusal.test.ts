import { afterEach, expect, test } from "bun:test";
import { ServerWebTransportStream } from "../src/tcp-webtransport-server-stream.js";
import { TcpAdmissions, tcpPolicy } from "../src/tcp-policy.js";
import { DRAIN_MS, encodeOpenHeader, type OpenRequest } from "../src/tcp-protocol.js";
import { mintRelayToken } from "../src/token.js";

// Distinct delays let the test own exactly the server's header, connect and cleanup deadlines.
// An ordinary refusal's cleanup uses DRAIN_MS; a revocation uses the caller's budget.
const HEADER_MS = 111_111;
const CONNECT_MS = 222_222;
const REVOKE_MS = 333_333;
const OWNED = new Set([HEADER_MS, CONNECT_MS, REVOKE_MS, DRAIN_MS]);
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
    if (ms === undefined || !OWNED.has(ms)) return realSetTimeout(callback, ms, ...rest);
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

type Held = "write" | "close" | "stop";
/**
 * A stream whose STOP_SENDING, reply write, transport FIN and writable reset are recorded in
 * order. Each held operation stays pending until `proceed` is called with its name; a held stop
 * is a STOP_SENDING whose receipt has not settled.
 */
function refusalStream(header: Uint8Array, held: readonly Held[]) {
  const events: string[] = [];
  const gates = new Map(held.map((name) => [name, Promise.withResolvers<void>()]));
  const pass = (name: Held) => gates.get(name)?.promise;
  const code = (reason: unknown) => (reason as { code?: number } | undefined)?.code ?? "none";
  const stream = {
    readable: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(header);
      },
      async cancel(reason) {
        events.push(`stop ${code(reason)}`);
        await pass("stop");
      },
    }),
    writable: new WritableStream<Uint8Array>({
      async write() {
        events.push("reply");
        await pass("write");
      },
      async close() {
        events.push("fin");
        await pass("close");
      },
      abort(reason) {
        events.push(`reset ${code(reason)}`);
      },
    }),
  };
  return { stream, events, proceed: (name: Held) => gates.get(name)!.resolve() };
}
async function deniedHeader(): Promise<Uint8Array> {
  const token = await mintRelayToken(secret, {
    exp: Math.floor(Date.now() / 1000) + 600,
    sub: "s",
  });
  const request: OpenRequest = { v: 1, token, host: "db.example", port: 5432, window: 65536 };
  return encodeOpenHeader(request);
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
/** True while the refused open still holds its global slot and its subject's only slot. */
function slotsHeld(admissions: TcpAdmissions): boolean {
  if (admissions.active !== 1) return false;
  try {
    admissions.subject("s")();
    return false;
  } catch {
    return true;
  }
}

test("a header deadline cannot interrupt a refusal whose reply write is in progress", async () => {
  controlDeadlines();
  // No window: the header is refused with "protocol" while the header deadline is armed.
  const header = encodeOpenHeader({ v: 1, token: "t", host: "db.example", port: 5432 } as never);
  const { stream, events, proceed } = refusalStream(header, ["write"]);
  const { server, admissions } = connection(stream);
  await until(() => events.includes("reply"));
  expire(HEADER_MS);
  proceed("write");
  await server.done;
  expect(events).toEqual(["reply", "fin", "stop 1"]);
  expect(admissions.active).toBe(0);
});

test("a connect deadline cannot restart a refusal whose FIN is in progress", async () => {
  controlDeadlines();
  const { stream, events, proceed } = refusalStream(await deniedHeader(), ["close"]);
  const { server, admissions } = connection(stream);
  await until(() => events.includes("fin"));
  expire(CONNECT_MS);
  proceed("close");
  await server.done;
  expect(events).toEqual(["reply", "fin", "stop 1"]);
  expect(admissions.active).toBe(0);
  // maxConnectionsPerSubject is 1, so this throws "limit" if the refused open kept its slot.
  admissions.subject("s")();
});

test("a refusal whose stop settles after the cleanup deadline then releases both slots", async () => {
  controlDeadlines();
  const { stream, events, proceed } = refusalStream(await deniedHeader(), ["stop"]);
  const { server, admissions, closeRequests } = connection(stream);
  await until(() => events.includes("stop 1"));
  expire(DRAIN_MS);
  await expect(server.done).rejects.toThrow("TCP cleanup deadline");
  // The deadline escalates to a session close but claims no release while the stop is pending.
  expect(closeRequests()).toBe(1);
  expect(slotsHeld(admissions)).toBe(true);
  proceed("stop");
  await server.settled;
  expect(events).toEqual(["reply", "fin", "stop 1"]);
  expect(admissions.active).toBe(0);
  admissions.subject("s")();
});

test("a revoked refusal whose reset settles after the cleanup deadline then releases both slots", async () => {
  controlDeadlines();
  const { stream, events, proceed } = refusalStream(await deniedHeader(), ["close", "stop"]);
  const { server, admissions, closeRequests, closeSession } = connection(stream);
  await until(() => events.includes("fin"));
  server.revoke("shutdown", { remaining: () => REVOKE_MS });
  proceed("close");
  await until(() => events.includes("stop 4"));
  expire(REVOKE_MS);
  await expect(server.done).rejects.toThrow("TCP cleanup deadline");
  expect(closeRequests()).toBe(1);
  expect(slotsHeld(admissions)).toBe(true);
  // Closing the session settles the reset even though the STOP_SENDING receipt never does.
  closeSession();
  await server.settled;
  expect(events).toEqual(["reply", "fin", "stop 4"]);
  expect(admissions.active).toBe(0);
  admissions.subject("s")();
});

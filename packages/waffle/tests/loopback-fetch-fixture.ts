import { expect, type afterEach, type beforeEach } from "bun:test";
import { NetHelper, NetNamespace, type NetFetch } from "../browser/net/helper.js";
import { AGAIN } from "../browser/net/protocol.js";
import { createRing } from "../browser/net/ring.js";
import type { FetchCommand, FetchMessage } from "./loopback-fetch-worker.js";

export const encode = (text: string) => new TextEncoder().encode(text);
export const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
/**
 * Loopback fetch pairs for one test file. Call once at the top of the file, then call the returned
 * scope binder inside each test so every pair's Workers, helpers and namespace belong to that
 * test's scope and close after it. Bun loads this module once per process, so hooks registered as
 * it loads would run only in the first test file that imports it.
 */
export function loopbackFetchPairs(before: typeof beforeEach, after: typeof afterEach) {
  let active: TestScope | undefined;
  before(() => {
    const previous = active;
    active = new TestScope();
    previous?.close();
  });
  after(() => {
    const scope = active;
    active = undefined;
    scope?.close();
  });
  return () => {
    const scope = active;
    return (fetchRequest?: NetFetch, host?: string) => {
      if (!scope || scope.ended) return Promise.reject(Error(ENDED_BEFORE_START));
      return pair(scope, fetchRequest, host);
    };
  };
}
function runAll(steps: readonly (() => void)[]): void {
  let firstError: unknown;
  let failed = false;
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      if (!failed) {
        firstError = error;
        failed = true;
      }
    }
  }
  if (failed) throw firstError;
}
/** What one test's pairs hold open. Setup still pending when its test ends opens nothing more. */
class TestScope {
  readonly teardown = new Set<() => void>();
  ended = false;

  close(): void {
    this.ended = true;
    const steps = Array.from(this.teardown).reverse();
    this.teardown.clear();
    runAll(steps);
  }
}
const ENDED_BEFORE_START = "The test ended before its loopback pair started";
function peer(
  { teardown }: TestScope,
  namespace: NetNamespace,
  fetchRequest: NetFetch = async () => {
    throw Error("Outbound denied");
  },
) {
  const ring = createRing();
  const helper = new NetHelper(ring, fetchRequest, {}, namespace);
  let worker: Worker;
  try {
    worker = new Worker(new URL("./loopback-fetch-worker.ts", import.meta.url), {
      type: "module",
    });
  } catch (error) {
    helper.dispose();
    throw error;
  }
  const ready = Promise.withResolvers<void>();
  // Observe rejections up front so teardown of a partially built pair cannot emit an unhandled rejection.
  ready.promise.catch(() => {});
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>();
  let next = 0;
  worker.onmessage = ({ data }: MessageEvent<FetchMessage>) => {
    if (data.kind === "ready") return ready.resolve();
    if (data.kind === "net") return helper.handle(data.request);
    const call = pending.get(data.id);
    pending.delete(data.id);
    if (data.kind === "error") call?.reject(Error(data.message));
    else call?.resolve(data.value);
  };
  worker.onerror = (event) => {
    const failure = Error(event.message);
    ready.reject(failure);
    for (const call of pending.values()) call.reject(failure);
    pending.clear();
  };
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    teardown.delete(close);
    const error = Error(ENDED_BEFORE_START);
    ready.reject(error);
    for (const call of pending.values()) call.reject(error);
    pending.clear();
    runAll([() => worker.terminate(), () => helper.dispose()]);
  };
  teardown.add(close);
  worker.postMessage({ ring });
  return {
    ready: ready.promise,
    close,
    counts() {
      const jobs: unknown = Reflect.get(helper, "fetches");
      const sockets: unknown = Reflect.get(helper, "sockets");
      const connections: unknown = Reflect.get(helper, "connections");
      if (!(jobs instanceof Map) || !(sockets instanceof Map) || !(connections instanceof Map))
        throw Error("Invalid helper counters");
      const inFlight = Array.from(jobs.values(), (job: unknown) => {
        if (
          typeof job !== "object" ||
          job === null ||
          !("inFlight" in job) ||
          typeof job.inFlight !== "number"
        )
          throw Error("Invalid fetch credit");
        return job.inFlight;
      });
      return { jobs: jobs.size, sockets: sockets.size, connections: connections.size, inFlight };
    },
    call(command: FetchCommand) {
      const call = Promise.withResolvers<unknown>();
      const id = ++next;
      pending.set(id, call);
      worker.postMessage({ id, command });
      return call.promise;
    },
  };
}
export type Peer = ReturnType<typeof peer>;
export async function handle(peer: Peer, command: FetchCommand): Promise<number> {
  const value = await peer.call(command);
  if (typeof value !== "number") throw Error("Expected handle");
  return value;
}
export async function settled(peer: Peer, command: FetchCommand): Promise<unknown> {
  for (let i = 0; i < 1000; i++) {
    const value = await peer.call(command);
    if (value !== AGAIN) return value;
    await Bun.sleep(1);
  }
  throw Error("Timed out awaiting network result");
}
export async function head(peer: Peer, handle: number) {
  const value = await settled(peer, { op: "head", handle });
  if (typeof value === "number") return value;
  if (!(value instanceof Uint8Array)) throw Error("Expected head bytes");
  const parsed: unknown = JSON.parse(decode(value));
  return parsed;
}
export async function body(peer: Peer, handle: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for (;;) {
    const chunk = await settled(peer, { op: "read", handle, cap: 65536 });
    if (chunk === 0) break;
    if (!(chunk instanceof Uint8Array))
      throw Error(`Body failed: ${await peer.call({ op: "error", handle })}`);
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}
export function response(status: number, headers: string, text = "") {
  return encode(
    `HTTP/1.1 ${status} Test\r\n${headers}Content-Length: ${encode(text).length}\r\n\r\n${text}`,
  );
}
async function pair(scope: TestScope, fetchRequest?: NetFetch, host?: string) {
  if (scope.ended) throw Error(ENDED_BEFORE_START);
  const namespace = await NetNamespace.create();
  if (scope.ended) {
    namespace.dispose();
    throw Error(ENDED_BEFORE_START);
  }
  const { teardown } = scope;
  let disposed = false;
  const closeNamespace = () => {
    if (disposed) return;
    disposed = true;
    teardown.delete(closeNamespace);
    namespace.dispose();
  };
  teardown.add(closeNamespace);
  const server = peer(scope, namespace);
  const client = peer(scope, namespace, fetchRequest);
  await Promise.all([server.ready, client.ready]);
  if (scope.ended) throw Error(ENDED_BEFORE_START);
  const listener = await handle(server, { op: "listen", port: 32216, host });
  if (scope.ended) throw Error(ENDED_BEFORE_START);
  expect(listener).toBeGreaterThan(0);
  return { server, client, listener, url: "http://localhost:32216" };
}

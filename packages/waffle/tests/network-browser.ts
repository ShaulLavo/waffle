import type { OwnedServiceWorker } from "@waffle-os/runtime/testing/page-runner/page";
import { finishNetworkCase } from "./network-finalizer.js";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import {
  createRuntime,
  type Runtime,
  type RuntimeNetwork,
  type RuntimeNetworkPathScope,
} from "../index.js";
import { VfsRuntimeClient as FilesystemClient } from "../vfs/runtime-bridge.js";
import { NetHelper, NetNamespace } from "../browser/net/helper.js";
import { preview1ListenerBrowserCases } from "./preview1-listener-browser.js";
import { networkFlowCases } from "./network-flow-cases.js";
import { createRing } from "../browser/net/ring.js";
import { PreviewRouter } from "../browser/preview.js";
import { activated } from "../browser/service-worker.js";
import type { NetworkCommand, NetworkWorkerMessage } from "./network-browser-worker.js";
import type { PreviewMessage } from "../browser/preview-protocol.js";

const bytes = (value: string) => new TextEncoder().encode(value);
function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}
function number(value: unknown): number {
  check(typeof value === "number", "Expected numeric handle");
  return value;
}
function text(value: unknown): string {
  check(value instanceof Uint8Array, "Expected byte payload");
  return new TextDecoder().decode(value);
}
async function until(
  read: () => Promise<unknown>,
  ready: (value: unknown) => boolean,
): Promise<unknown> {
  for (let n = 0; n < 300; n++) {
    const value = await read();
    if (ready(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw Error("Browser network progress timed out");
}

type Guest = ReturnType<typeof guest>;
function guest(
  network: RuntimeNetwork,
  router: PreviewRouter,
  startupFailurePort = 0,
  failPublication = false,
  pathScope?: RuntimeNetworkPathScope,
) {
  const ring = createRing();
  const worker = new Worker("/network-worker.js", {
    type: "module",
  });
  const hooks = {
    listening: (port: number) => {
      router.register(port, helper);
      if (failPublication) throw Error("Observer failed");
    },
    stopped: (port: number) => router.unregister(port, helper),
  };
  const helper = network.createHelper({
    ring,
    fetch: async () => {
      throw Error("External fetch forbidden");
    },
    hooks,
    pathScope,
  });
  const pending = new Map<
    number,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let next = 0;
  let readyResolve: () => void = () => {};
  let readyReject: (error: Error) => void = () => {};
  let retired = false;
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const startupTimer = setTimeout(() => retire(Error("Worker startup timed out")), 15000);
  const retire = (reason = Error("Worker terminated")) => {
    if (retired) return;
    retired = true;
    clearTimeout(startupTimer);
    readyReject(reason);
    helper.dispose();
    worker.terminate();
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.reject(Error("Worker terminated"));
    }
    pending.clear();
  };
  worker.onerror = (event) => {
    event.preventDefault();
    retire(Error(event.message));
  };
  worker.onmessageerror = () => retire(Error("Worker message could not be read"));
  const deliver = (request: import("../browser/net/protocol.js").NetRequest) => {
    try {
      helper.handle(request);
    } catch (error) {
      if (!failPublication || !(error instanceof Error) || error.message !== "Observer failed")
        retire(Error(String(error)));
    }
  };
  worker.onmessage = (event: MessageEvent<NetworkWorkerMessage>) => {
    if (retired) return;
    const msg = event.data;
    if (msg.kind === "net") {
      deliver(msg.request);
      return;
    }
    if (msg.kind === "ready") {
      clearTimeout(startupTimer);
      readyResolve();
      return;
    }
    const call = pending.get(msg.id);
    if (!call) return;
    pending.delete(msg.id);
    clearTimeout(call.timer);
    if (msg.kind === "error") call.reject(Error(msg.message));
    else call.resolve(msg.value);
  };
  worker.postMessage({ kind: "init", ring, failPort: startupFailurePort });
  const expire = (id: number, op: string, reject: (error: Error) => void) => {
    pending.delete(id);
    reject(Error(`Worker command ${op} timed out`));
  };
  return {
    ready,
    retire,
    call(command: NetworkCommand): Promise<unknown> {
      if (retired) return Promise.reject(Error("Worker terminated"));
      const id = ++next;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => expire(id, command.op, reject), 15000);
        pending.set(id, { resolve, reject, timer });
        worker.postMessage({ kind: "command", id, command });
      });
    },
  };
}
async function pair(server: Guest, client: Guest, port: number) {
  const listener = number(await server.call({ op: "listen", port }));
  check(listener > 0, "Listener failed");
  const conn = number(await client.call({ op: "connect", port }));
  check(conn > 0, "Cross-worker connect failed");
  const accepted = number(
    await until(
      () => server.call({ op: "accept", handle: listener }),
      (v) => typeof v === "number" && v > 0,
    ),
  );
  return { listener, conn, accepted };
}
async function read(guest: Guest, handle: number): Promise<unknown> {
  return until(
    () => guest.call({ op: "read", handle, cap: 65536 }),
    (v) => v !== -2,
  );
}

async function disposeScopedClient(entry: {
  readonly client: FilesystemClient;
  readonly fd?: number;
}): Promise<void> {
  if (entry.fd !== undefined) {
    try {
      await entry.client.client.closeFd(entry.fd);
    } catch {
      // Teardown still disposes the connected client after a failed close.
    }
  }
  entry.client.dispose();
}

/** Real FS socket nodes between two scoped workers; unscoped and external connects are denied. */
async function unixCases(runtime: Runtime, make: (scope?: RuntimeNetworkPathScope) => Guest) {
  await runtime.filesystem.mkdirp("/tmp");
  const root = await runtime.filesystem.directoryHandle("/");
  const clients: { readonly client: FilesystemClient; fd?: number }[] = [];
  const scope = async () => {
    const filesystem = runtime.filesystem.createIdentity();
    const client = new FilesystemClient(runtime.filesystem.connect(filesystem));
    const entry: { readonly client: FilesystemClient; fd?: number } = { client };
    clients.push(entry);
    // Open `/` asynchronously: the page main thread cannot block on a sync preopen, and
    // attachSocketScope requires the guest identity to hold the scoped directory FD.
    entry.fd = await client.client.open("/", { access: "read", directory: true });
    return { filesystem, directory: root.handle };
  };
  try {
    const server = make(await scope()),
      client = make(await scope()),
      unscoped = make();
    await Promise.all([server.ready, client.ready, unscoped.ready]);
    const listener = number(await server.call({ op: "listenPath", path: "/tmp/w.sock" }));
    check(listener > 0, "Path listener failed");
    check((await runtime.filesystem.lookup("/tmp/w.sock"))?.kind === "socket", "No socket node");
    const conn = number(await client.call({ op: "connectPath", path: "/tmp/w.sock" }));
    check(conn > 0, "Path connect failed");
    const accepted = number(
      await until(
        () => server.call({ op: "accept", handle: listener }),
        (v) => typeof v === "number" && v > 0,
      ),
    );
    check(
      (await client.call({ op: "peer", handle: conn })) ===
        JSON.stringify({ family: "Unix", path: "/tmp/w.sock" }),
      "Path peer address differs",
    );
    await client.call({ op: "write", handle: conn, bytes: bytes("over a path") });
    await client.call({ op: "shutdown", handle: conn });
    check(text(await read(server, accepted)) === "over a path", "Path stream lost bytes");
    check((await read(server, accepted)) === 0, "Path half-close EOF missing");
    await server.call({ op: "write", handle: accepted, bytes: bytes("back") });
    check(text(await read(client, conn)) === "back", "Path reverse direction lost bytes");
    check((await server.call({ op: "close", handle: listener })) === 0, "Path close failed");
    check((await runtime.filesystem.lookup("/tmp/w.sock")) === undefined, "Close did not unlink");
    check((await unscoped.call({ op: "connectPath", path: "/tmp/w.sock" })) === -1, "No scope");
    check(
      String(await unscoped.call({ op: "error", handle: 0 })).includes("ENOTCAPABLE"),
      "Unscoped path call was not ENOTCAPABLE",
    );
    check(
      (await client.call({ op: "connect", host: "192.0.2.1", port: 80 })) === -4,
      "External TCP connect was not denied",
    );
    await abstractCase(runtime, unscoped, client);
  } finally {
    for (const entry of clients) await disposeScopedClient(entry);
    root.release();
  }
}

/** An unscoped worker serves an abstract name to a scoped one; no filesystem node appears. */
async function abstractCase(runtime: Runtime, server: Guest, client: Guest): Promise<void> {
  const path = "\0w-abstract";
  const listener = number(await server.call({ op: "listenPath", path }));
  check(listener > 0, "Abstract listener failed without a path scope");
  const conn = number(await client.call({ op: "connectPath", path }));
  check(conn > 0, "Abstract connect failed");
  const accepted = number(
    await until(
      () => server.call({ op: "accept", handle: listener }),
      (v) => typeof v === "number" && v > 0,
    ),
  );
  check(
    (await client.call({ op: "peer", handle: conn })) === JSON.stringify({ family: "Unix", path }),
    "Abstract peer address differs",
  );
  await client.call({ op: "write", handle: conn, bytes: bytes("abstract") });
  await client.call({ op: "shutdown", handle: conn });
  check(text(await read(server, accepted)) === "abstract", "Abstract stream lost bytes");
  check((await read(server, accepted)) === 0, "Abstract half-close EOF missing");
  await server.call({ op: "write", handle: accepted, bytes: bytes("echo") });
  check(text(await read(client, conn)) === "echo", "Abstract reverse direction lost bytes");
  check((await runtime.filesystem.lookup("/w-abstract")) === undefined, "Abstract name hit the FS");
  check((await server.call({ op: "close", handle: listener })) === 0, "Abstract close failed");
  check(number(await client.call({ op: "listenPath", path })) > 0, "Abstract rebind failed");
}

async function addressCases(server: Guest, client: Guest): Promise<void> {
  const listener = number(await server.call({ op: "listen", host: "::", port: 32157 }));
  check(listener > 0, "IPv6 listener failed");
  const address = { address: "::", family: "IPv6", port: 32157 };
  check(
    (await server.call({ op: "addr", handle: listener })) === JSON.stringify(address),
    "IPv6 wildcard bind metadata lost",
  );
  for (const host of ["::1", "127.0.0.1"]) {
    const conn = number(await client.call({ op: "connect", host, port: 32157 }));
    check(conn > 0, "Dual-stack virtual connect failed");
    const accepted = number(
      await until(
        () => server.call({ op: "accept", handle: listener }),
        (value) => typeof value === "number" && value > 0,
      ),
    );
    const local = {
      address: host === "::1" ? "::1" : "::ffff:127.0.0.1",
      family: "IPv6",
      port: 32157,
    };
    check(
      (await server.call({ op: "addr", handle: accepted })) === JSON.stringify(local),
      "Accepted local address differs",
    );
    const clientLocal = JSON.parse(String(await client.call({ op: "addr", handle: conn })));
    const peer = { ...local, port: clientLocal.port };
    check(
      (await server.call({ op: "peer", handle: accepted })) === JSON.stringify(peer),
      "Accepted peer family or address differs",
    );
    await client.call({ op: "write", handle: conn, bytes: bytes("ipv6") });
    check(text(await read(server, accepted)) === "ipv6", "IPv6 metadata path lost data");
    await client.call({ op: "close", handle: conn });
    await server.call({ op: "close", handle: accepted });
  }
  await server.call({ op: "close", handle: listener });
  const loopback = number(await server.call({ op: "listen", host: "::1", port: 32157 }));
  check(loopback > 0, "IPv6 loopback listener failed");
  check(
    (await client.call({ op: "connect", host: "127.0.0.1", port: 32157 })) === -1,
    "IPv4 reached IPv6 loopback-only bind",
  );
  await server.call({ op: "close", handle: loopback });
  check(
    (await server.call({ op: "listen", host: "192.0.2.1", port: 32157 })) === -4,
    "Browser claimed an external bind",
  );
  for (const host of ["192.0.2.1", "2001:db8::1", "example.invalid"]) {
    check(
      (await client.call({ op: "connect", host, port: 32157 })) === -4,
      "Browser claimed external TCP",
    );
    check(
      String(await client.call({ op: "error", handle: 0 })).includes("ENOTSUP"),
      "External connect lost ENOTSUP",
    );
  }
  const healthy = await pair(server, client, 32157);
  check(
    (await client.call({ op: "write", handle: healthy.conn, bytes: bytes("after denial") })) === 12,
    "Loopback stopped after external rejection",
  );
  check(
    text(await read(server, healthy.accepted)) === "after denial",
    "Loopback lost bytes after external rejection",
  );
  await client.call({ op: "close", handle: healthy.conn });
  await server.call({ op: "close", handle: healthy.accepted });
  await server.call({ op: "close", handle: healthy.listener });
}

async function fetchAddressCases(server: Guest, client: Guest): Promise<void> {
  for (const [bind, target] of [
    ["::1", "127.0.0.1"],
    ["127.0.0.1", "[::1]"],
  ]) {
    const listener = number(await server.call({ op: "listen", host: bind, port: 32158 }));
    check(listener > 0, "HTTP family-refusal listener failed");
    const fetched = number(await client.call({ op: "fetch", url: `http://${target}:32158/` }));
    const head = await until(
      () => client.call({ op: "head", handle: fetched }),
      (value) => value !== -2,
    );
    check(head === -1, "Incompatible virtual HTTP did not fail");
    check(
      String(await client.call({ op: "error", handle: fetched })).includes("ECONNREFUSED"),
      "Virtual HTTP refused without its terminal connection error",
    );
    check(
      (await server.call({ op: "accept", handle: listener })) === -2,
      "Incompatible virtual HTTP allocated an accepted socket",
    );
    await client.call({ op: "close", handle: fetched });
    await server.call({ op: "close", handle: listener });
  }
  const listener = number(await server.call({ op: "listen", host: "::", port: 32158 }));
  check(listener > 0, "HTTP dual-stack listener failed");
  for (const target of ["127.0.0.1", "[::1]"]) {
    const fetched = number(
      await client.call({ op: "fetch", url: `http://${target}:32158/family` }),
    );
    const accepted = number(
      await until(
        () => server.call({ op: "accept", handle: listener }),
        (value) => typeof value === "number" && value > 0,
      ),
    );
    const local = {
      address: target === "127.0.0.1" ? "::ffff:127.0.0.1" : "::1",
      family: "IPv6",
      port: 32158,
    };
    check(
      (await server.call({ op: "addr", handle: accepted })) === JSON.stringify(local),
      "Virtual HTTP lost its accepted local destination family",
    );
    const peer = JSON.parse(String(await server.call({ op: "peer", handle: accepted })));
    check(
      peer.address === local.address && peer.family === local.family && peer.port > 0,
      "Virtual HTTP lost its accepted peer destination family",
    );
    check(
      text(await read(server, accepted)).startsWith("GET /family HTTP/1.1\r\n"),
      "Virtual HTTP request did not reach the accepted endpoint",
    );
    const response = bytes("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    check(
      (await server.call({ op: "write", handle: accepted, bytes: response })) === response.length,
      "Virtual HTTP response write failed",
    );
    await server.call({ op: "shutdown", handle: accepted });
    const head = await until(
      () => client.call({ op: "head", handle: fetched }),
      (value) => value !== -2,
    );
    check(JSON.parse(text(head)).status === 200, "Virtual HTTP response head failed");
    check(text(await read(client, fetched)) === "ok", "Virtual HTTP response body failed");
    check((await read(client, fetched)) === 0, "Virtual HTTP response did not terminate");
    await client.call({ op: "close", handle: fetched });
    await server.call({ op: "close", handle: accepted });
  }
  await server.call({ op: "close", handle: listener });
}

/** One virtual HTTP exchange whose response is `head`; resolves with the guest's error record. */
async function redirectFailure(
  server: Guest,
  client: Guest,
  head: string,
  redirect: RequestRedirect,
): Promise<{ name?: string; code?: string; message?: string }> {
  const listener = number(await server.call({ op: "listen", port: 32159 }));
  check(listener > 0, "Redirect listener failed");
  const url = "http://127.0.0.1:32159/start";
  const fetched = number(await client.call({ op: "fetch", url, redirect }));
  const accepted = number(
    await until(
      () => server.call({ op: "accept", handle: listener }),
      (value) => typeof value === "number" && value > 0,
    ),
  );
  check(text(await read(server, accepted)).startsWith("GET /start "), "Redirect request lost");
  const response = bytes(`HTTP/1.1 ${head}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  await server.call({ op: "write", handle: accepted, bytes: response });
  await server.call({ op: "shutdown", handle: accepted });
  const status = await until(
    () => client.call({ op: "head", handle: fetched }),
    (value) => value !== -2,
  );
  check(status === -1, `Redirect ${head} did not fail`);
  const error = JSON.parse(String(await client.call({ op: "error", handle: fetched })));
  await client.call({ op: "close", handle: fetched });
  await server.call({ op: "close", handle: accepted });
  await server.call({ op: "close", handle: listener });
  return error;
}

/** Bun's redirect error codes reach the guest through the real browser helper. */
async function fetchRedirectCases(server: Guest, client: Guest): Promise<void> {
  const bun = (code: string) =>
    `${code} fetching "http://127.0.0.1:32159/start". For more information, pass \`verbose: true\` in the second argument to fetch()`;
  const cases = [
    ["302 Found\r\nLocation: /elsewhere", "error", "UnexpectedRedirect", bun("UnexpectedRedirect")],
    ["302 Found", "error", "UnexpectedRedirect", bun("UnexpectedRedirect")],
    [
      "302 Found\r\nLocation: data:text/plain,hi",
      "follow",
      "UnsupportedRedirectProtocol",
      bun("UnsupportedRedirectProtocol"),
    ],
    [
      "302 Found\r\nLocation: http://[",
      "follow",
      "RedirectURLInvalid",
      "RedirectURLInvalid: Redirect URL in Location header is invalid.",
    ],
  ] satisfies [string, RequestRedirect, string, string][];
  for (const [head, redirect, code, message] of cases) {
    const error = await redirectFailure(server, client, head, redirect);
    check(
      error.name === "TypeError" && error.code === code && error.message === message,
      `Redirect ${JSON.stringify(head)} reached the guest as ${JSON.stringify(error)}`,
    );
  }
}

export interface NetworkBrowserEnvironment {
  readonly serviceWorker: OwnedServiceWorker;
}
const directServiceWorker: OwnedServiceWorker = {
  register: () =>
    navigator.serviceWorker.register("/network-sw.js", { scope: "/", type: "module" }),
  controls: (_registration, controller) => controller !== null,
  unregister: (registration) => registration.unregister(),
};
/** Executed in a real browser by network-browser-runner.ts. */
export async function networkBrowserCases(
  { serviceWorker }: NetworkBrowserEnvironment = { serviceWorker: directServiceWorker },
): Promise<string[]> {
  let phase: "network-only" | "preview1" = "network-only";
  let processActivations = 0;
  const activationCount = () => processActivations;
  const runtime = createRuntime({
    workers: { fs: "/network-fs.js" },
    filesystem: { storage: "memory" },
    processHost(options) {
      processActivations++;
      if (phase !== "preview1") throw Error("Networking activated processes");
      return new BrowserProcessBroker(options);
    },
  });
  const network = await runtime.network();
  const localhost = await network.lookup("localhost", { family: 0, hints: 0 });
  check(
    JSON.stringify(localhost) ===
      JSON.stringify([
        { address: "::1", family: 6 },
        { address: "127.0.0.1", family: 4 },
      ]),
    "Runtime lookup must read localhost from the synthetic /etc/hosts before any helper exists",
  );
  const isolatedNamespace = await NetNamespace.create();
  const isolatedNetwork: RuntimeNetwork = {
    ...network,
    lookup: network.lookup,
    createHelper: ({ ring, fetch, hooks }) => new NetHelper(ring, fetch, hooks, isolatedNamespace),
  };
  const router = new PreviewRouter({ baseURL: location.origin, prefix: "/_net" });
  const guests: Guest[] = [];
  let registration: ServiceWorkerRegistration | undefined;
  const route = (event: MessageEvent<PreviewMessage>) => router.onMessage(event);
  navigator.serviceWorker.addEventListener("message", route);
  const make = (
    space = network,
    startupFailurePort = 0,
    failPublication = false,
    pathScope?: RuntimeNetworkPathScope,
  ) => {
    const item = guest(space, router, startupFailurePort, failPublication, pathScope);
    guests.push(item);
    return item;
  };
  const server = make(),
    client = make(),
    survivor = make(),
    isolated = make(isolatedNetwork);
  let primary: { error: unknown } | undefined;
  try {
    await Promise.all(guests.map((item) => item.ready));
    await unixCases(runtime, (scope) => make(network, 0, false, scope));
    await addressCases(server, client);
    await fetchAddressCases(server, client);
    await fetchRedirectCases(server, client);
    const p = await pair(server, client, 32130);
    check(
      (await client.call({ op: "addr", handle: p.conn })) ===
        (await server.call({ op: "peer", handle: p.accepted })),
      "Accept peer identity differs",
    );
    check((await client.call({ op: "listen", port: 32130 })) === -1, "Duplicate bind succeeded");
    check((await isolated.call({ op: "connect", port: 32130 })) === -1, "Runtime namespace leaked");
    check(
      (await client.call({ op: "write", handle: p.conn, bytes: bytes("worker request") })) === 14,
      "Client write failed",
    );
    await client.call({ op: "shutdown", handle: p.conn });
    check(
      text(await read(server, p.accepted)) === "worker request",
      "Cross-worker request corrupted",
    );
    check((await read(server, p.accepted)) === 0, "Half-close EOF missing");
    await server.call({ op: "write", handle: p.accepted, bytes: bytes("worker reply") });
    check(text(await read(client, p.conn)) === "worker reply", "Cross-worker response corrupted");
    await server.call({ op: "close", handle: p.listener });
    check((await client.call({ op: "connect", port: 32130 })) === -1, "Closed listener survived");
    const independent = await pair(survivor, client, 32131);
    const dyingListener = number(await server.call({ op: "listen", port: 32133 }));
    check(dyingListener > 0, "Abrupt-exit listener failed");
    server.retire();
    check(
      (await client.call({ op: "connect", port: 32133 })) === -1,
      "Owner-exit listener survived",
    );
    check((await read(client, p.conn)) === 0, "Abrupt owner exit did not signal EOF");
    check(
      (await client.call({ op: "write", handle: independent.conn, bytes: bytes("unrelated") })) ===
        9,
      "Unrelated owner socket died",
    );
    check(
      text(await read(survivor, independent.accepted)) === "unrelated",
      "Unrelated owner lost bytes",
    );
    const http = make();
    await http.ready;
    const listener = number(await http.call({ op: "listen", port: 32132 }));
    registration = await serviceWorker.register();
    await activated(registration);
    await until(
      () =>
        Promise.resolve(serviceWorker.controls(registration!, navigator.serviceWorker.controller)),
      (value) => value === true,
    );
    const serving = http.call({ op: "serve", listener });
    void serving.catch(() => {});
    const payload = `request-${crypto.randomUUID()}`;
    check(
      serviceWorker.controls(registration, navigator.serviceWorker.controller),
      "Preview controller identity changed",
    );
    const response = await fetch("/_net/32132/render?version=1", { method: "POST", body: payload });
    check(response.status === 200, `Preview returned ${response.status}`);
    const result = await response.json();
    check(
      result.first === "POST /render?version=1 HTTP/1.1" && result.body === payload,
      "Service-worker HTTP did not reach the guest",
    );
    const received = await serving;
    check(
      typeof received === "string" && received.endsWith(payload),
      "Worker did not receive HTTP payload",
    );
    const httpClient = make();
    await httpClient.ready;
    const servingTcp = http.call({ op: "serve", listener });
    void servingTcp.catch(() => {});
    const conn = number(await httpClient.call({ op: "connect", port: 32132 }));
    await httpClient.call({
      op: "write",
      handle: conn,
      bytes: bytes("GET /worker-http HTTP/1.1\r\nHost: localhost\r\n\r\n"),
    });
    const raw = text(await read(httpClient, conn));
    check(
      raw.includes('"first":"GET /worker-http HTTP/1.1"'),
      "TCP HTTP response did not cross rings",
    );
    await servingTcp;
    const failed = make(network, 32134);
    let startupFailed = false;
    try {
      await failed.ready;
    } catch {
      startupFailed = true;
    }
    check(startupFailed, "Injected worker startup unexpectedly succeeded");
    check(
      (await client.call({ op: "connect", port: 32134 })) === -1,
      "Failed startup left a listener",
    );
    check(
      number(await client.call({ op: "listen", port: 32134 })) > 0,
      "Failed startup leaked its port",
    );
    const flowServer = make(),
      flowClient = make(),
      badPublisher = make(network, 0, true);
    await Promise.all([flowServer.ready, flowClient.ready, badPublisher.ready]);
    check(
      (await badPublisher.call({ op: "listen", port: 32136 })) === -1,
      "Throwing hook reported successful bind",
    );
    check(
      number(await flowClient.call({ op: "listen", port: 32136 })) > 0,
      "Throwing hook leaked its reservation",
    );
    await networkFlowCases(flowServer, flowClient, 32137);
    await networkFlowCases(flowServer, flowServer, 32138);
    check(activationCount() === 0, "Network-only cases activated process services");
    phase = "preview1";
    await preview1ListenerBrowserCases(runtime, client);
    check(
      activationCount() === 1,
      "Intentional Preview 1 phase did not use the one real process owner",
    );
    return [
      "network-only phase completes with zero process activation; final Preview 1 phase uses one real broker and the same ledger",
      "Preview 1 loopback listener accepts a same-runtime Bun-shaped peer, pending poll, NONBLOCK, duplex and half-close through the normal worker",
      "Unix path socket node, duplex, half-close and unlink across scoped workers; unscoped and external connects denied; abstract name served by an unscoped worker without a node",
      "runtime-owned IPv4 localhost lookup before any helper or worker exists",
      "IPv6 wildcard, loopback, mapped addresses and HTTP destination families across real workers",
      "paused HTTP bounded credit, read wakeups, streaming EOF and cancellation across workers and within one worker",
      "throwing listening hook rolls back publication before a healthy worker retry",
      "real worker duplex, peer identity and half-close",
      "bind conflict and namespace isolation",
      "failed startup, abrupt owner exit and unrelated socket survival",
      "HTTP over service-worker preview and cross-worker TCP",
    ];
  } catch (error) {
    primary = { error };
    throw error;
  } finally {
    await finishNetworkCase(
      primary,
      guests
        .map((item) => () => item.retire())
        .concat([
          async () => {
            if (registration) await serviceWorker.unregister(registration);
          },
          () => navigator.serviceWorker.removeEventListener("message", route),
          () => isolatedNamespace.dispose(),
          () => runtime.dispose(),
        ]),
    );
  }
}

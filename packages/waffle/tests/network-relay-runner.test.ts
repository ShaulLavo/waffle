import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { createSocket, Socket as DatagramSocket } from "node:dgram";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, Server, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relayAdapter } from "./network-page-suite.js";
import { networkInputs } from "./network-page-inputs.js";
import { runPageSuite } from "@waffle-os/runtime/testing/page-runner";
import { FakeDriver } from "./page-runner/fake-driver.js";
import { relayId } from "./network-page-contract.js";
import { createRelayBrowserFixture } from "./network-relay-fixture.js";
import { requireCertificateRejection, type RelayProbe } from "./network-relay-contract.js";
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

function probe(failures: string[]): RelayProbe {
  return { constructed: 1, ready: 0, streams: 0, fragments: 0, closed: 1, failures };
}

test("a pending certificate probe cannot masquerade as native rejection", () => {
  expect(() => requireCertificateRejection(probe([]))).toThrow();
});

test("an unrelated stream failure cannot masquerade as native certificate rejection", () => {
  const wrongPhase = probe([]);
  wrongPhase.ready = 1;
  wrongPhase.streams = 1;
  expect(() => requireCertificateRejection(wrongPhase)).toThrow();
});

test("one failed readiness observation proves the bad-certificate case", () => {
  expect(() => requireCertificateRejection(probe(["native readiness rejected"]))).not.toThrow();
});

for (const resource of ["browser", "fixture"])
  test(`SIGTERM reports rejected ${resource} cleanup before exiting`, async () => {
    const entry = new URL("./isolated-page-runner.ts", import.meta.url).href;
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `
        import { exitAfterBrowserCleanup } from ${JSON.stringify(entry)};
        process.once("SIGTERM", () => {
          void exitAfterBrowserCleanup(${JSON.stringify(resource)}, async () => {
            throw new AggregateError([new Error("owned ${resource} close failed")], "cleanup failed");
          });
        });
        setInterval(() => {}, 1000);
        console.log("ready");
      `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const timer = setTimeout(() => child.kill("SIGKILL"), CHILD_LIMIT_MS);
    try {
      const reader = child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n");
      reader.releaseLock();
      child.kill("SIGTERM");
      const [code, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(code).toBe(1);
      expect(JSON.parse(errors)).toEqual({
        cleanup: resource,
        failed: true,
        error: "AggregateError: cleanup failed",
        errors: [`Error: owned ${resource} close failed`],
      });
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    }
  });

test("relay page keeps a legitimate competing listener and binds its own address", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "relay-port-"));
  const previous = process.env.NETWORK_RELAY_TEST_PORT;
  let owner: ReturnType<typeof Bun.serve> | undefined;
  try {
    owner = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("suite control"),
    });
    process.env.NETWORK_RELAY_TEST_PORT = String(owner.port);
    const adapter = relayAdapter(networkInputs(), "webkit");
    await runPageSuite(
      adapter,
      () => new FakeDriver("pass", { list: { ids: [relayId] }, result: [] }),
      {
        scratchRoot: scratch,
        resultPath: join(scratch, "relay.json"),
        port: "ephemeral",
        assets: {},
      },
    );
    expect(await (await fetch(owner.url)).text()).toBe("suite control");
  } finally {
    if (previous === undefined) delete process.env.NETWORK_RELAY_TEST_PORT;
    else process.env.NETWORK_RELAY_TEST_PORT = previous;
    await owner?.stop(true);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("relay fixture admits only the bound page origin and still requires its token", async () => {
  const page = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("page") });
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("other") });
  const fixture = createRelayBrowserFixture();
  try {
    const config = await fixture.start(page.url.origin, false);
    const session = (origin: string, token?: string) =>
      fetch(new URL("v1/tcp/session", config.endpoint), {
        method: "POST",
        headers: { origin, ...(token ? { authorization: `Bearer ${token}` } : {}) },
      });
    const admitted = await session(page.url.origin, config.token);
    expect(admitted.status).toBe(200);
    expect(await admitted.json()).toEqual({ v: 1, webtransport: null });
    const denied = await session(other.url.origin, config.token);
    expect(denied.status).toBe(403);
    await denied.body?.cancel();
    const unbound = await session("http://127.0.0.1:0", config.token);
    expect(unbound.status).toBe(403);
    await unbound.body?.cancel();
    const unauthorized = await session(page.url.origin);
    expect(unauthorized.status).toBe(401);
    await unauthorized.body?.cancel();
    expect(await (await fetch(page.url)).text()).toBe("page");
    expect(await (await fetch(other.url)).text()).toBe("other");
  } finally {
    await fixture.close();
    await page.stop(true);
    await other.stop(true);
  }
});

type Release = () => Promise<void>;
const closeServer = Server.prototype.close;
const closeSocket = DatagramSocket.prototype.close;
const bindSocket = DatagramSocket.prototype.bind;

function claimTcp(port: number, claimed: () => void): Release {
  const claimant = createServer((peer) => peer.destroy());
  claimant.listen(port, "127.0.0.1", claimed);
  return () => new Promise((resolve) => closeServer.call(claimant, () => resolve()));
}

function claimUdp(port: number, claimed: () => void): Release {
  const claimant = createSocket("udp4");
  claimant.once("listening", claimed);
  Reflect.apply(bindSocket, claimant, [port, "127.0.0.1"]);
  return () => new Promise((resolve) => closeSocket.call(claimant, () => resolve()));
}

/**
 * Plays an unlucky concurrent process: a TCP or UDP port that is closed while `watching` is bound
 * again before the code that closed it continues.
 */
function claimReleasedPorts() {
  const releases: Release[] = [];
  const servers = spyOn(Server.prototype, "close").mockImplementation(function (
    this: Server,
    done,
  ) {
    const { port } = this.address() as AddressInfo;
    return closeServer.call(this, (error) => {
      releases.push(claimTcp(port, () => done?.(error)));
    });
  });
  const sockets = spyOn(DatagramSocket.prototype, "close").mockImplementation(function (
    this: DatagramSocket,
    done,
  ) {
    const { port } = this.address();
    return closeSocket.call(this, () => {
      releases.push(claimUdp(port, () => done?.()));
    });
  });
  const stopWatching = () => {
    servers.mockRestore();
    sockets.mockRestore();
  };
  return {
    stopWatching,
    async release() {
      stopWatching();
      await Promise.all(releases.splice(0).map((release) => release()));
    },
  };
}

/** Runs every cleanup step in order, also after one fails, then reports the failures. */
async function settleEach(...steps: (() => unknown)[]) {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, "Race test cleanup failed");
}

test("the refused target stays refused when every released TCP port is taken", async () => {
  const { createRelayConnect } = await import("../../waffle-relay/src/tcp-client.js");
  const { createNodeWebSocket } = await import("../../waffle-relay/src/node-websocket.js");
  const page = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("page") });
  const fixture = createRelayBrowserFixture();
  const claims = claimReleasedPorts();
  let relay: ReturnType<typeof createRelayConnect> | undefined;
  try {
    const config = await fixture.start(page.url.origin, false);
    claims.stopWatching();
    relay = createRelayConnect({
      endpoint: config.endpoint,
      getToken: () => config.token,
      carriers: ["websocket"],
      webSocket: createNodeWebSocket(page.url.origin),
    });
    const refused = relay.connect(config.targets.refused, new AbortController().signal);
    await expect(refused).rejects.toMatchObject({ code: "ECONNREFUSED" });
  } finally {
    await settleEach(
      claims.stopWatching,
      () => relay?.close(),
      fixture.close,
      claims.release,
      () => page.stop(true),
    );
  }
});

test("the native relay starts when every released UDP port is taken, and frees its socket", async () => {
  const page = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("page") });
  const fixture = createRelayBrowserFixture();
  const claims = claimReleasedPorts();
  const bind = DatagramSocket.prototype.bind;
  const open = new Set<DatagramSocket>();
  const binds = spyOn(DatagramSocket.prototype, "bind").mockImplementation(function (
    this: DatagramSocket,
    ...args: unknown[]
  ) {
    open.add(this);
    this.once("close", () => open.delete(this));
    return Reflect.apply(bind, this, args);
  });
  try {
    const config = await fixture.start(page.url.origin, true);
    claims.stopWatching();
    const session = await fetch(new URL("v1/tcp/session", config.endpoint), {
      method: "POST",
      headers: { origin: page.url.origin, authorization: `Bearer ${config.token}` },
    });
    const { webtransport } = (await session.json()) as { webtransport: { url: string } };
    expect(Number(new URL(webtransport.url).port)).toBeGreaterThan(0);
    expect(open.size).toBe(1);
    await fixture.close();
    expect(open.size).toBe(0);
  } finally {
    await settleEach(
      claims.stopWatching,
      () => binds.mockRestore(),
      fixture.close,
      claims.release,
      () => page.stop(true),
    );
  }
});

test("original idle observer remains pending on real sockets, then joins cancellation and release", async () => {
  const { createRelayConnect } = await import("../../waffle-relay/src/tcp-client.js");
  const fixture = createRelayBrowserFixture();
  const page = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("page") });
  let relay: ReturnType<typeof createRelayConnect> | undefined;
  try {
    const config = await fixture.start(page.url.origin, false);
    const { createNodeWebSocket } = await import("../../waffle-relay/src/node-websocket.js");
    relay = createRelayConnect({
      endpoint: config.endpoint,
      getToken: () => config.token,
      carriers: ["websocket"],
      webSocket: createNodeWebSocket(page.url.origin),
    });
    const stream = await relay.connect(config.targets.echo, new AbortController().signal);
    const controller = new AbortController();
    let completed = false;
    const pending = fixture.idle(controller.signal).finally(() => {
      completed = true;
    });
    void pending.catch(() => {});
    await Bun.sleep(25);
    expect(completed).toBe(false);
    controller.abort(new Error("idle cancelled"));
    await expect(pending).rejects.toThrow("idle cancelled");
    expect(completed).toBe(true);
    await stream.writable.close();
    await stream.readable.cancel();
    await relay.close();
    expect(await (await fixture.idle()).json()).toEqual({ sockets: 0, active: 0 });
  } finally {
    await relay?.close();
    await fixture.close();
    await page.stop(true);
  }
});

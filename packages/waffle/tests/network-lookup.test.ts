import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  createRuntime,
  RuntimeNetworkLookupError,
  type RuntimeNetwork,
  type RuntimeNetworkLookupResult,
} from "../index.js";
import { NetHelper, NetNamespace } from "../browser/net/helper.js";
import { NetHost } from "../browser/net/host.js";
import { AGAIN, ERROR } from "../browser/net/protocol.js";
import { createRing } from "../browser/net/ring.js";
import { LookupHint } from "../browser/net/name-lookup.js";
import { RrType } from "./dns-lab.js";
import { DnsWorld, pageDnsTransport } from "./dns-world.js";

// RuntimeNetwork.lookup and NetHost.lookupStart resolve as a guest's getaddrinfo does: an IP
// literal, the runtime root's /etc/hosts, then A/AAAA through the kernel forwarder under the
// caller's egress. Each egress here answers from the in-page DNS lab.

const LOCALHOST_V4: RuntimeNetworkLookupResult = { address: "127.0.0.1", family: 4 };
const LOCALHOST_V6: RuntimeNetworkLookupResult = { address: "::1", family: 6 };
const WAIT_MS = 10_000;

let world: DnsWorld;

beforeEach(() => {
  world = new DnsWorld(pageDnsTransport());
});

afterEach(() => world.dispose());

function create() {
  return createRuntime({
    workers: { fs: new URL("../browser/fs-worker.ts", import.meta.url) },
    filesystem: { storage: "memory" },
    processHost() {
      throw Error("Process activation is not part of lookup");
    },
  });
}

/** An egress whose `resolve` answers from the lab zone, where who.test is `who`. */
function labEgress(tag: string, who = "192.0.2.99") {
  return world.egress(tag, who);
}

async function failure(pending: Promise<unknown>): Promise<RuntimeNetworkLookupError> {
  try {
    await pending;
  } catch (error) {
    expect(error).toBeInstanceOf(RuntimeNetworkLookupError);
    return error as RuntimeNetworkLookupError;
  }
  throw Error("lookup unexpectedly resolved");
}

async function withNetwork(
  run: (network: RuntimeNetwork, runtime: ReturnType<typeof create>) => Promise<void>,
) {
  const runtime = create();
  try {
    await run(await runtime.network(), runtime);
  } finally {
    await runtime.dispose();
  }
}

/** Whether every exchange the record tagged `tag` made has been aborted. */
function allAborted(tag: string): boolean {
  return world.calls.filter((call) => call.tag === tag).every((call) => call.aborted);
}

async function head(host: NetHost, handle: number): Promise<Uint8Array | number> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const value = host.lookupHead(handle);
    if (value !== AGAIN || Date.now() > deadline) return value;
    await Bun.sleep(1);
  }
}

test("the synthetic /etc/hosts answers localhost without DNS, I/O or processes", async () => {
  const runtime = create();
  const network = await runtime.network();
  const noIO = (): never => {
    throw Error("Lookup must not perform I/O");
  };
  const controls = [
    spyOn(NetNamespace.prototype, "listen").mockImplementation(noIO),
    spyOn(NetNamespace.prototype, "connect").mockImplementation(noIO),
    spyOn(NetHelper.prototype, "handle").mockImplementation(noIO),
    spyOn(globalThis, "fetch").mockImplementation(Object.assign(noIO, { preconnect: noIO })),
    spyOn(Bun, "spawn").mockImplementation(noIO),
  ];
  const lab = labEgress("hosts");
  try {
    expect(network.getListenerSnapshot()).toEqual([]);
    expect(await network.lookup("localhost", { egress: lab })).toEqual([
      LOCALHOST_V4,
      LOCALHOST_V6,
    ]);
    expect(await network.lookup("localhost", { family: 4 })).toEqual([LOCALHOST_V4]);
    expect(await network.lookup("localhost", { family: 6 })).toEqual([LOCALHOST_V6]);
    expect(await network.lookup("ip6-loopback")).toEqual([LOCALHOST_V6]);
    expect((await failure(network.lookup("ip6-loopback", { family: 4 }))).code).toBe("EAI_NODATA");
    expect(world.calls).toEqual([]);
    for (const control of controls) expect(control).not.toHaveBeenCalled();
  } finally {
    for (const control of controls) control.mockRestore();
    await runtime.dispose();
  }
});

test("a physical /etc/hosts replaces the synthetic one as a whole", async () => {
  await withNetwork(async (network, runtime) => {
    await runtime.filesystem.mkdirp("/etc");
    const hosts = [
      "# lab hosts",
      "10.0.0.5\tbox box.lan # comment box-not",
      " 10.0.0.6 box",
      "2001:db8::5 box",
      "not-an-address box",
      "",
    ].join("\n");
    await runtime.filesystem.writeFile("/etc/hosts", hosts);
    const lab = labEgress("override");
    expect(await network.lookup("box", { egress: lab })).toEqual([
      { address: "10.0.0.5", family: 4 },
      { address: "2001:db8::5", family: 6 },
    ]);
    expect(await network.lookup("box.lan", { family: 4 })).toEqual([
      { address: "10.0.0.5", family: 4 },
    ]);
    expect(world.calls).toEqual([]);
    // localhost is no longer in the hosts file, so it goes to DNS: the lab has no such name.
    expect((await failure(network.lookup("localhost", { egress: lab }))).code).toBe("EAI_NONAME");
    expect(world.calls.map(({ name, type }) => [name, type])).toEqual([
      ["localhost", RrType.A],
      ["localhost", RrType.AAAA],
    ]);
    expect((await failure(network.lookup("localhost"))).code).toBe("EAI_AGAIN");
    // A directory there hides the synthetic file too: musl reads no lines from it.
    await runtime.filesystem.remove("/etc/hosts");
    expect(await network.lookup("localhost")).toEqual([LOCALHOST_V4, LOCALHOST_V6]);
    await runtime.filesystem.mkdirp("/etc/hosts");
    expect((await failure(network.lookup("localhost"))).code).toBe("EAI_AGAIN");
  });
});

test("DNS answers come through the egress for each family", async () => {
  await withNetwork(async (network) => {
    const lab = labEgress("dns");
    expect(await network.lookup("a.test", { egress: lab })).toEqual([
      { address: "192.0.2.10", family: 4 },
      { address: "2001:db8::10", family: 6 },
    ]);
    expect(await network.lookup("A.TEST.", { family: 4, egress: lab })).toEqual([
      { address: "192.0.2.10", family: 4 },
    ]);
    expect(await network.lookup("a.test", { family: 6, egress: lab })).toEqual([
      { address: "2001:db8::10", family: 6 },
    ]);
    expect(world.calls.map(({ name, type }) => [name, type])).toEqual([
      ["a.test", RrType.A],
      ["a.test", RrType.AAAA],
      ["a.test", RrType.A],
      ["a.test", RrType.AAAA],
    ]);
    expect(await network.lookup("v4.test", { egress: lab })).toEqual([
      { address: "192.0.2.11", family: 4 },
    ]);
    expect((await failure(network.lookup("v4.test", { family: 6, egress: lab }))).code).toBe(
      "EAI_NODATA",
    );
  });
});

test("hints map IPv4 answers into IPv6 as musl does, and unknown hints are refused", async () => {
  await withNetwork(async (network) => {
    const lab = labEgress("hints");
    const v4mapped = LookupHint.V4Mapped | LookupHint.AddrConfig;
    expect(await network.lookup("v4.test", { family: 6, hints: v4mapped, egress: lab })).toEqual([
      { address: "::ffff:192.0.2.11", family: 6 },
    ]);
    expect(await network.lookup("a.test", { family: 6, hints: v4mapped, egress: lab })).toEqual([
      { address: "2001:db8::10", family: 6 },
    ]);
    const all = v4mapped | LookupHint.All;
    expect(await network.lookup("a.test", { family: 6, hints: all, egress: lab })).toEqual([
      { address: "::ffff:192.0.2.10", family: 6 },
      { address: "2001:db8::10", family: 6 },
    ]);
    // Without family 6 the mapping flag does nothing.
    expect(await network.lookup("v4.test", { hints: v4mapped, egress: lab })).toEqual([
      { address: "192.0.2.11", family: 4 },
    ]);
    const calls = world.calls.length;
    const numeric = await failure(
      network.lookup("a.test", { hints: LookupHint.NumericHost, egress: lab }),
    );
    expect(numeric.code).toBe("EAI_NONAME");
    expect(world.calls.length).toBe(calls);
    const passive = 0x01;
    expect((await failure(network.lookup("a.test", { hints: passive }))).code).toBe("EAI_BADFLAGS");
  });
});

test("IP literals resolve without hosts or DNS, as inet_aton and inet_pton read them", async () => {
  await withNetwork(async (network) => {
    const lab = labEgress("literal");
    expect(await network.lookup("127.1", { egress: lab })).toEqual([LOCALHOST_V4]);
    expect(await network.lookup("0x7f.0.0.1", { egress: lab })).toEqual([LOCALHOST_V4]);
    expect((await failure(network.lookup("192.0.2.300", { egress: lab }))).code).toBe("EAI_NONAME");
    expect(await network.lookup("::FFFF:1.2.3.4", { egress: lab })).toEqual([
      { address: "::ffff:1.2.3.4", family: 6 },
    ]);
    expect(await network.lookup("2001:DB8:0:0:0:0:0:1")).toEqual([
      { address: "2001:db8::1", family: 6 },
    ]);
    expect((await failure(network.lookup("10.0.0.1", { family: 6 }))).code).toBe("EAI_NODATA");
    expect((await failure(network.lookup("::1", { family: 4 }))).code).toBe("EAI_NODATA");
    // 192.0.2.300 is not a literal, so it was asked as a name.
    expect(world.calls.map(({ name }) => name)).toEqual(["192.0.2.300", "192.0.2.300"]);
  });
});

test("failures carry getaddrinfo codes: NXDOMAIN, no egress and a failing resolve", async () => {
  await withNetwork(async (network) => {
    const lab = labEgress("errors");
    const missing = await failure(network.lookup("missing.test", { egress: lab }));
    expect(missing).toMatchObject({
      name: "RuntimeNetworkLookupError",
      code: "EAI_NONAME",
      syscall: "getaddrinfo",
      hostname: "missing.test",
    });
    expect((await failure(network.lookup("a.test"))).code).toBe("EAI_AGAIN");
    expect((await failure(network.lookup("a.test", { egress: {} }))).code).toBe("EAI_AGAIN");
    const broken = {
      resolve: () => Promise.reject(new Error("upstream unreachable")),
    };
    expect((await failure(network.lookup("a.test", { egress: broken }))).code).toBe("EAI_AGAIN");
    expect((await failure(network.lookup("a".repeat(255)))).code).toBe("EAI_NONAME");
    expect((await failure(network.lookup("a..test", { egress: lab }))).code).toBe("EAI_NONAME");
    await expect(network.lookup("")).rejects.toThrow(TypeError);
    await expect(
      Reflect.apply(network.lookup, undefined, ["localhost", { family: 5 }]),
    ).rejects.toThrow(TypeError);
    await expect(
      Reflect.apply(network.lookup, undefined, ["localhost", { egress: 1 }]),
    ).rejects.toThrow(TypeError);
  });
});

test("aborting a lookup rejects it with the reason and aborts its pending exchanges", async () => {
  await withNetwork(async (network) => {
    const lab = labEgress("abort");
    const controller = new AbortController();
    const pending = network.lookup("slow.test", { egress: lab, signal: controller.signal });
    expect(await world.until(() => world.callsFor("slow.test").length === 2, WAIT_MS)).toBe(true);
    const reason = new Error("caller gave up");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(world.callsFor("slow.test").every((call) => call.aborted)).toBe(true);
    const aborted = new AbortController();
    aborted.abort(reason);
    await expect(network.lookup("a.test", { egress: lab, signal: aborted.signal })).rejects.toBe(
      reason,
    );
  });
});

test("runtime disposal rejects a pending lookup and aborts its exchanges", async () => {
  const runtime = create();
  const network = await runtime.network();
  const lab = labEgress("dispose");
  const pending = network.lookup("slow.test", { egress: lab });
  void pending.catch(() => {});
  expect(await world.until(() => world.callsFor("slow.test").length === 2, WAIT_MS)).toBe(true);
  await runtime.dispose();
  await expect(pending).rejects.toThrow("Runtime is disposed");
  expect(world.callsFor("slow.test").every((call) => call.aborted)).toBe(true);
  await expect(network.lookup("localhost")).rejects.toThrow("Runtime is disposed");
});

test("lookup observes disposal begun by an option getter", async () => {
  const runtime = create();
  const network = await runtime.network();
  const options = {
    get family(): 0 {
      void runtime.dispose();
      return 0;
    },
  };
  try {
    await expect(network.lookup("localhost", options)).rejects.toThrow("Runtime is disposed");
  } finally {
    await runtime.dispose();
  }
});

test("lookup gives adapters fresh mutable arrays and records", async () => {
  await withNetwork(async (network) => {
    const first = await network.lookup("localhost");
    const second = await network.lookup("localhost");
    expect(first).not.toBe(second);
    expect(first[0]).not.toBe(second[0]);
    expect(Object.isFrozen(first)).toBe(false);
    expect(Object.isFrozen(first[0])).toBe(false);
    first.splice(0, 1, { address: "changed", family: 6 });
    second[0]!.address = "changed too";
    expect(await network.lookup("localhost", { family: 4 })).toEqual([LOCALHOST_V4]);
  });
});

test("helpers resolve through the egress they were created with, and stay separate", async () => {
  await withNetwork(async (network) => {
    const hosts: NetHost[] = [];
    const helpers = [
      { tag: "one", who: "192.0.2.1" },
      { tag: "two", who: "192.0.2.2" },
    ].map(({ tag, who }) => {
      const ring = createRing();
      const helper = network.createHelper({
        ring,
        fetch: async () => new Response(null),
        egress: labEgress(tag, who),
      });
      const host = new NetHost(ring, helper.handle);
      hosts.push(host);
      return { helper, host };
    });
    const none = (() => {
      const ring = createRing();
      const helper = network.createHelper({ ring, fetch: async () => new Response(null) });
      return { helper, host: new NetHost(ring, helper.handle) };
    })();
    try {
      const answers = await Promise.all(
        helpers.map(async ({ host }) => {
          const handle = host.lookupStart("who.test", { family: 4 });
          const value = await head(host, handle);
          if (typeof value === "number") throw Error(`lookup failed: ${host.error(handle)}`);
          return JSON.parse(new TextDecoder().decode(value)) as RuntimeNetworkLookupResult[];
        }),
      );
      expect(answers).toEqual([
        [{ address: "192.0.2.1", family: 4 }],
        [{ address: "192.0.2.2", family: 4 }],
      ]);
      expect(world.callsFor("who.test").map(({ tag }) => tag)).toEqual(["one", "two"]);
      const handle = none.host.lookupStart("who.test");
      expect(await head(none.host, handle)).toBe(ERROR);
      expect(JSON.parse(String(none.host.error(handle)))).toMatchObject({
        name: "RuntimeNetworkLookupError",
        code: "EAI_AGAIN",
        syscall: "getaddrinfo",
        hostname: "who.test",
      });
      expect(world.callsFor("who.test").length).toBe(2);
    } finally {
      for (const host of hosts.concat(none.host)) host.dispose();
      for (const { helper } of helpers.concat(none)) helper.dispose();
    }
  });
});

test("closing a lookup handle or disposing its helper aborts the pending exchanges", async () => {
  await withNetwork(async (network) => {
    const make = (tag: string) => {
      const ring = createRing();
      const helper = network.createHelper({
        ring,
        fetch: async () => new Response(null),
        egress: labEgress(tag),
      });
      // The host's own close requests after the helper is gone go nowhere.
      let live = true;
      const host = new NetHost(ring, (request) => live && helper.handle(request));
      return {
        host,
        helper: {
          dispose() {
            live = false;
            helper.dispose();
          },
        },
      };
    };
    const closed = make("closed");
    const disposed = make("disposed");
    try {
      const handle = closed.host.lookupStart("slow.test");
      disposed.host.lookupStart("slow.test", { family: 6 });
      expect(await world.until(() => world.callsFor("slow.test").length === 3, WAIT_MS)).toBe(true);
      closed.host.close(handle);
      expect(await world.until(() => allAborted("closed"), WAIT_MS)).toBe(true);
      expect(allAborted("disposed")).toBe(false);
      disposed.helper.dispose();
      expect(allAborted("disposed")).toBe(true);
    } finally {
      closed.host.dispose();
      closed.helper.dispose();
      disposed.host.dispose();
    }
  });
});

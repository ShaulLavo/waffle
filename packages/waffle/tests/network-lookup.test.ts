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
import { answer, CAP, labAddresses, libcZone, RrType } from "./dns-lab.js";
import { DnsWorld, pageDnsTransport } from "./dns-world.js";

// RuntimeNetwork.lookup and NetHost.lookupStart resolve as a guest's getaddrinfo does: an IP
// literal, the runtime root's /etc/hosts, then A/AAAA through the kernel forwarder under the
// caller's egress. Each egress here answers from the in-page DNS lab.

const LOCALHOST_V4: RuntimeNetworkLookupResult = { address: "127.0.0.1", family: 4 };
const LOCALHOST_V6: RuntimeNetworkLookupResult = { address: "::1", family: 6 };
const WAIT_MS = 10_000;
/** musl's resolv.conf timeout, which a lookup with no accepted reply waits out, and a margin. */
const DNS_TIMEOUT_MS = 5_000;
const TIMED_OUT_TEST_MS = DNS_TIMEOUT_MS * 4;
/** When a query unanswered since the start is sent again: half the timeout, `attempts:2`. */
const RETRY_ROUND_MS = DNS_TIMEOUT_MS / 2;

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
    // musl's destination order puts ::1 (precedence 50) before 127.0.0.1 (35).
    expect(await network.lookup("localhost", { egress: lab })).toEqual([
      LOCALHOST_V6,
      LOCALHOST_V4,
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

test(
  "a physical /etc/hosts replaces the synthetic one as a whole",
  async () => {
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
        { address: "2001:db8::5", family: 6 },
        { address: "10.0.0.5", family: 4 },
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
      expect(await network.lookup("localhost")).toEqual([LOCALHOST_V6, LOCALHOST_V4]);
      await runtime.filesystem.mkdirp("/etc/hosts");
      expect((await failure(network.lookup("localhost"))).code).toBe("EAI_AGAIN");
    });
  },
  TIMED_OUT_TEST_MS,
);

test("DNS answers come through the egress for each family", async () => {
  await withNetwork(async (network) => {
    const lab = labEgress("dns");
    expect(await network.lookup("a.test", { egress: lab })).toEqual([
      { address: "2001:db8::10", family: 6 },
      { address: "192.0.2.10", family: 4 },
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
      { address: "2001:db8::10", family: 6 },
      { address: "::ffff:192.0.2.10", family: 6 },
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
    // getaddrinfo accepts its other flags; they change nothing a lookup by name returns.
    // AI_PASSIVE, AI_CANONNAME and AI_NUMERICSERV in musl's netdb.h.
    const inert = 0x01 | 0x02 | 0x400;
    expect(await network.lookup("127.1", { hints: inert })).toEqual([LOCALHOST_V4]);
    // Every other bit fails, including bits a 32-bit mask would drop.
    for (const hints of [0x40, 2 ** 31, 2 ** 32, 2 ** 32 + LookupHint.V4Mapped, 2 ** 52]) {
      expect((await failure(network.lookup("127.1", { hints }))).code).toBe("EAI_BADFLAGS");
    }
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

test("DNS answers stop at musl's 48, AAAA read first, so the only IPv6 answer survives", async () => {
  await withNetwork(async (network) => {
    const lab = labEgress("cap");
    const v4 = (address: string): RuntimeNetworkLookupResult => ({ address, family: 4 });
    const mapped = (address: string): RuntimeNetworkLookupResult => ({
      address: `::ffff:${address}`,
      family: 6,
    });
    const native: RuntimeNetworkLookupResult[] = [{ address: "2001:db8::30", family: 6 }];
    // 48 A records and one AAAA: the AAAA and the first 47 A records.
    const kept = labAddresses(CAP - 1);
    expect(await network.lookup("many.test", { egress: lab })).toEqual(native.concat(kept.map(v4)));
    expect(await network.lookup("many.test", { family: 4, egress: lab })).toEqual(
      labAddresses(CAP).map(v4),
    );
    const hints = LookupHint.V4Mapped;
    expect(await network.lookup("many.test", { family: 6, hints, egress: lab })).toEqual(native);
    const all = LookupHint.V4Mapped | LookupHint.All;
    expect(await network.lookup("many.test", { family: 6, hints: all, egress: lab })).toEqual(
      native.concat(kept.map(mapped)),
    );
    // 49 A records: the first 48.
    expect(await network.lookup("wide.test", { egress: lab })).toEqual(labAddresses(CAP).map(v4));
  });
});

test("/etc/hosts is read as musl's fgets and strstr read it, up to 48 lines and 1 MiB", async () => {
  await withNetwork(async (network, runtime) => {
    await runtime.filesystem.mkdirp("/etc");
    const lines = [
      "192.0.2.71 hash.test#comment",
      `x${" ".repeat(510)}192.0.2.73 split.test`,
      `192.0.2.74 ${"x".repeat(600)} long.test`,
      "192.0.2.75 nul.test\0 after.test",
      "fe80::7%3 scoped.test",
      "fe80::8%lan scoped.test",
      "fe80::8%lan badscope.test",
    ].concat(labAddresses(CAP + 1).map((address) => `${address} cap.host`));
    // The last name has no newline after it, so musl never matches it.
    await runtime.filesystem.writeFile(
      "/etc/hosts",
      lines.concat("192.0.2.77 eof.test").join("\n"),
    );
    const lab = labEgress("hosts-lines");
    const v4 = (address: string): RuntimeNetworkLookupResult => ({ address, family: 4 });
    expect(await network.lookup("hash.test")).toEqual([v4("192.0.2.71")]);
    expect(await network.lookup("split.test")).toEqual([v4("192.0.2.73")]);
    expect(await network.lookup("scoped.test")).toEqual([
      { address: "fe80::7", family: 6, scopeId: 3 },
    ]);
    expect((await failure(network.lookup("badscope.test"))).code).toBe("EAI_NODATA");
    expect(await network.lookup("cap.host")).toEqual(labAddresses(CAP).map(v4));
    for (const name of ["long.test", "nul.test", "after.test", "eof.test"]) {
      expect((await failure(network.lookup(name, { egress: lab }))).code).toBe("EAI_NONAME");
    }
    expect(world.calls.map(({ name }) => name)).toEqual(
      ["long.test", "nul.test", "after.test", "eof.test"].flatMap((name) => [name, name]),
    );
    // A file of 1 MiB is read whole; one byte more fails the lookup.
    const MIB = 1 << 20;
    const head = "192.0.2.90 big.host\n";
    await runtime.filesystem.writeFile("/etc/hosts", head.padEnd(MIB, "#"));
    expect(await network.lookup("big.host")).toEqual([v4("192.0.2.90")]);
    await runtime.filesystem.writeFile("/etc/hosts", head.padEnd(MIB + 1, "#"));
    expect((await failure(network.lookup("big.host"))).code).toBe("EAI_SYSTEM");
  });
});

test("scoped IPv6 literals keep a numeric scope and refuse any other, without DNS", async () => {
  await withNetwork(async (network) => {
    const lab = labEgress("scope");
    expect(await network.lookup("fe80::1%1", { egress: lab })).toEqual([
      { address: "fe80::1", family: 6, scopeId: 1 },
    ]);
    expect(await network.lookup("FE80::1%004294967295")).toEqual([
      { address: "fe80::1", family: 6, scopeId: 4294967295 },
    ]);
    expect(await network.lookup("2001:db8::1%7")).toEqual([
      { address: "2001:db8::1", family: 6, scopeId: 7 },
    ]);
    expect(await network.lookup("fe80::1%0")).toEqual([{ address: "fe80::1", family: 6 }]);
    for (const name of [
      "fe80::1%eth0",
      "fe80::1%",
      "fe80::1%1x",
      "fe80::1%+1",
      "fe80::1%4294967296",
    ])
      expect((await failure(network.lookup(name, { egress: lab }))).code).toBe("EAI_NONAME");
    expect((await failure(network.lookup("fe80::1%1", { family: 4 }))).code).toBe("EAI_NODATA");
    expect(world.calls).toEqual([]);
  });
});

test("answers follow musl's destination order, the kernel's routes deciding usability", async () => {
  await withNetwork(async (network, runtime) => {
    await runtime.filesystem.mkdirp("/etc");
    await runtime.filesystem.writeFile(
      "/etc/hosts",
      "192.0.2.5 mix.test\nfe80::5 mix.test\n::1 mix.test\n",
    );
    const loopback: RuntimeNetworkLookupResult = { address: "::1", family: 6 };
    const linkLocal: RuntimeNetworkLookupResult = { address: "fe80::5", family: 6 };
    const global: RuntimeNetworkLookupResult = { address: "192.0.2.5", family: 4 };
    // Without datagram egress only the loopback can be connected; the rest sort by policy.
    expect(await network.lookup("mix.test")).toEqual([loopback, linkLocal, global]);
    // With it, IPv4's wildcard source shares the destination's scope and label.
    const datagram = { open: () => Promise.reject(new Error("never opened")) };
    expect(await network.lookup("mix.test", { egress: { datagram } })).toEqual([
      loopback,
      global,
      linkLocal,
    ]);
    // An IPv4 request keeps file order.
    expect(await network.lookup("mix.test", { family: 4 })).toEqual([global]);
  });
});

test("IP text is read and printed as musl's inet_aton, inet_pton and inet_ntop do", async () => {
  await withNetwork(async (network) => {
    const one = async (name: string) => (await network.lookup(name))[0]!.address;
    // wasm32's strtoul saturates at 2^32 - 1, and a lone part fills all four bytes.
    expect(await one("4294967296")).toBe("255.255.255.255");
    expect(await one("0x7f.1")).toBe("127.0.0.1");
    expect(await one("017.0.0.1")).toBe("15.0.0.1");
    // The first longest zero run becomes "::"; a later run must be longer to win.
    expect(await one("0:0:1:0:0:1:1:1")).toBe("::1:0:0:1:1:1");
    expect(await one("1:0:0:1:0:0:1:1")).toBe("1::1:0:0:1:1");
    expect(await one("1:2:3:4:5:6:1.2.3.4")).toBe("1:2:3:4:5:6:102:304");
    expect(await one("::ffff:0:1")).toBe("::ffff:0.0.0.1");
    for (const name of ["1.2.3.4.5", "08.1", "0x", "1::2::3", "::1.2.3.04"]) {
      expect((await failure(network.lookup(name, { hints: LookupHint.NumericHost }))).code).toBe(
        "EAI_NONAME",
      );
    }
  });
});

test(
  "failures carry getaddrinfo codes: NXDOMAIN, no egress and a failing resolve",
  async () => {
    await withNetwork(async (network) => {
      const lab = labEgress("errors");
      const missing = await failure(network.lookup("missing.test", { egress: lab }));
      expect(missing).toMatchObject({
        name: "RuntimeNetworkLookupError",
        code: "EAI_NONAME",
        syscall: "getaddrinfo",
        hostname: "missing.test",
      });
      const broken = {
        resolve: () => Promise.reject(new Error("upstream unreachable")),
      };
      // Each is SERVFAIL or REFUSED, which musl's res_msend never accepts: it times out.
      const timedOut = await Promise.all(
        [
          network.lookup("a.test"),
          network.lookup("a.test", { egress: {} }),
          network.lookup("a.test", { egress: broken }),
          network.lookup("refused.test", { egress: lab }),
          network.lookup("servfail.test", { egress: lab }),
        ].map(async (pending) => (await failure(pending)).code),
      );
      expect(timedOut).toEqual(["EAI_AGAIN", "EAI_AGAIN", "EAI_AGAIN", "EAI_AGAIN", "EAI_AGAIN"]);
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
  },
  TIMED_OUT_TEST_MS,
);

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
    // Literals and hosts names too: the signal is checked before any answer, and before the
    // request is judged, so bad flags or a long name still reject with the reason.
    for (const name of ["127.0.0.1", "::1", "fe80::1%1", "localhost", "a".repeat(300)])
      await expect(network.lookup(name, { signal: aborted.signal })).rejects.toBe(reason);
    const badFlags = { hints: 0x40, signal: aborted.signal };
    await expect(network.lookup("127.0.0.1", badFlags)).rejects.toBe(reason);
  });
});

/** An egress whose replies wait for the test: each held entry answers its query from the lab. */
function heldEgress() {
  const zone = libcZone("192.0.2.99");
  const held: (() => void)[] = [];
  const egress = {
    resolve: (query: Uint8Array, signal: AbortSignal) =>
      new Promise<Uint8Array>((resolve, reject) => {
        held.push(() => resolve(answer(zone, query)!.message));
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  };
  return { egress, held };
}

/** Microtask turns to try between a released reply and a cancellation before giving up. */
const MAX_TURNS = 1000;

/**
 * Call `attempt` with 0, 1, 2... microtask turns between releasing a reply and cancelling, until
 * the lookup settles by itself first. Returns that count, so a caller can check the window between
 * the reply and the settle was crossed.
 */
async function everyTurn(attempt: (turns: number) => Promise<boolean>): Promise<number> {
  for (let turns = 0; turns < MAX_TURNS; turns++) if (await attempt(turns)) return turns;
  throw Error("the lookup never settled by itself");
}

async function passTurns(turns: number): Promise<void> {
  for (let turn = 0; turn < turns; turn++) await Promise.resolve();
}

/**
 * Look `name` up under a held egress, release its reply, let `turns` microtasks run and, if the
 * public promise is still pending, abort. True once the lookup settled by itself, with `code`.
 */
async function abortAfterTurns(
  network: RuntimeNetwork,
  name: string,
  code: string,
  turns: number,
): Promise<boolean> {
  const { egress, held } = heldEgress();
  const controller = new AbortController();
  const pending = network.lookup(name, { family: 4, egress, signal: controller.signal });
  void pending.catch(() => {});
  expect(await world.until(() => held.length === 1, WAIT_MS)).toBe(true);
  held[0]!();
  await passTurns(turns);
  if (Bun.peek.status(pending) !== "pending") {
    const failed: string = (await failure(pending)).code;
    expect(failed).toBe(code);
    return true;
  }
  const reason = new Error(`aborted ${turns} turns after the reply`);
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  return false;
}

test.each([
  ["NXDOMAIN", "gone.test", "EAI_NONAME"],
  ["no A record", "mx.test", "EAI_NODATA"],
])(
  "an abort after DNS answers %s, while the public promise is pending, rejects with the reason",
  async (_, name, code) => {
    await withNetwork(async (network) => {
      const settledAt = await everyTurn((turns) => abortAfterTurns(network, name, code, turns));
      expect(settledAt).toBeGreaterThan(0);
    });
  },
  TIMED_OUT_TEST_MS,
);

test(
  "disposal begun after DNS answers, while the public promise is pending, rejects it",
  async () => {
    const settledAt = await everyTurn(async (turns) => {
      const runtime = create();
      try {
        const network = await runtime.network();
        const { egress, held } = heldEgress();
        const pending = network.lookup("a.test", { family: 4, egress });
        void pending.catch(() => {});
        expect(await world.until(() => held.length === 1, WAIT_MS)).toBe(true);
        held[0]!();
        await passTurns(turns);
        if (Bun.peek.status(pending) !== "pending") {
          expect(await pending).toEqual([{ address: "192.0.2.10", family: 4 }]);
          return true;
        }
        const disposal = runtime.dispose();
        expect(Bun.peek.status(pending)).toBe("rejected");
        await expect(pending).rejects.toThrow("Runtime is disposed");
        await disposal;
        return false;
      } finally {
        await runtime.dispose();
      }
    });
    expect(settledAt).toBeGreaterThan(0);
  },
  TIMED_OUT_TEST_MS,
);

test(
  "a SERVFAIL reply is sent again at once, twice per query, then at the second round",
  async () => {
    await withNetwork(async (network) => {
      const lab = labEgress("flaky");
      const lookups = ["flaky1.test", "flaky2.test", "flaky3.test"].map(async (name) => {
        const started = Date.now();
        const answers = await network.lookup(name, { family: 4, egress: lab });
        return { answers, sent: world.callsFor(name).length, waited: Date.now() - started };
      });
      const [once, twice, thrice] = await Promise.all(lookups);
      expect(once!.answers).toEqual([{ address: "192.0.2.33", family: 4 }]);
      expect(twice!.answers).toEqual([{ address: "192.0.2.34", family: 4 }]);
      expect(thrice!.answers).toEqual([{ address: "192.0.2.35", family: 4 }]);
      expect([once!.sent, twice!.sent, thrice!.sent]).toEqual([2, 3, 4]);
      // The third SERVFAIL spends the round's budget, so the answer waits for the next round.
      expect(thrice!.waited).toBeGreaterThanOrEqual(RETRY_ROUND_MS - 50);
      // The budget is per round, for all queries: A and AAAA's two SERVFAILs each fit in the first.
      const both = labEgress("flaky-both");
      const started = Date.now();
      expect(await network.lookup("flaky2.test", { egress: both })).toEqual([
        { address: "192.0.2.34", family: 4 },
      ]);
      expect(Date.now() - started).toBeLessThan(RETRY_ROUND_MS);
      expect(world.calls.filter(({ tag }) => tag === "flaky-both").length).toBe(6);
      // A query that never gets an accepted reply is sent three times in each of the two rounds.
      expect(
        (await failure(network.lookup("servfail.test", { family: 4, egress: lab }))).code,
      ).toBe("EAI_AGAIN");
      expect(world.callsFor("servfail.test").length).toBe(6);
    });
  },
  TIMED_OUT_TEST_MS,
);

test(
  "aborting a lookup waiting to retry rejects at once and sends nothing more",
  async () => {
    await withNetwork(async (network) => {
      const lab = labEgress("retry-abort");
      const controller = new AbortController();
      const signal = controller.signal;
      const pending = network.lookup("flaky3.test", { family: 4, egress: lab, signal });
      // Three SERVFAIL replies spend the first round's budget.
      expect(await world.until(() => world.callsFor("flaky3.test").length === 3, WAIT_MS)).toBe(
        true,
      );
      const reason = new Error("caller gave up");
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
      // Past the second round's time, no query went out again.
      await Bun.sleep(RETRY_ROUND_MS + 500);
      expect(world.callsFor("flaky3.test").length).toBe(3);
    });
  },
  TIMED_OUT_TEST_MS,
);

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

test(
  "helpers resolve through the egress they were created with, and stay separate",
  async () => {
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
  },
  TIMED_OUT_TEST_MS,
);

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

import { expect, test } from "bun:test";
import { readAddressAnswers } from "../browser/net/dns-message.js";
import { DnsForwarder } from "../browser/net/dns-forwarder.js";
import { KernelSocketTable, NetDomain, NetType, NetProtocol } from "../browser/net/endpoints.js";
import { DNS_PORT, NetNamespace } from "../browser/net/namespace.js";
import { HINT_ADDRESSES, HINT_NAMES_PER_ADDRESS, NameHints } from "../browser/net/name-hints.js";
import type {
  NetConnect,
  NetOutboundTarget,
  NetResolve,
  NetworkEgress,
} from "../browser/net/outbound.js";
import { sendTo, udp, v4, v6 } from "./datagram-table.js";
import {
  encodeName,
  header,
  ipv4,
  ipv6,
  query,
  Rcode,
  responseWith,
  RrType,
  truncated,
  type Rr,
} from "./dns-lab.js";

// The kernel's address → name hints (ADR 008 "Hint set"): what a DNS answer contributes, how long
// a name lasts, how the set is bounded, and the names a numeric connect hands its connector.
const SERVER = v4("127.0.0.1", DNS_PORT);
const MINUTE = 60;
const SECOND_MS = 1000;

const a = (name: string, address: string, ttl = MINUTE): Rr => ({
  name,
  type: RrType.A,
  ttl,
  data: ipv4(address),
});
const aaaa = (name: string, address: string, ttl = MINUTE): Rr => ({
  name,
  type: RrType.AAAA,
  ttl,
  data: ipv6(address),
});
const cname = (name: string, target: string, ttl = MINUTE): Rr => ({
  name,
  type: RrType.CNAME,
  ttl,
  data: encodeName(target),
});

/** A record set for `name`'s A question, as one response. */
const answered = (name: string, records: readonly Rr[], type: number = RrType.A, rcode?: number) =>
  readAddressAnswers(responseWith(query(name, type), records, rcode));

/** A hint set on a clock the test moves. */
function clocked() {
  let now = 0;
  const hints = new NameHints(() => now);
  return { hints, advance: (ms: number) => (now += ms) };
}

test("an answer names its question's addresses at the end of the validated CNAME chain", () => {
  expect(answered("WWW.Example.test", [a("www.example.test", "93.184.216.34")])).toEqual({
    name: "www.example.test",
    answers: [{ address: "93.184.216.34", ttlSeconds: MINUTE }],
  });
  expect(answered("v6.test", [aaaa("v6.test", "2001:4860:0:0:0:0:0:8888")], RrType.AAAA)).toEqual({
    name: "v6.test",
    answers: [{ address: "2001:4860::8888", ttlSeconds: MINUTE }],
  });
  // Each address lasts as long as the shortest TTL on its path; records off the chain's end, or of
  // another type or class, add nothing.
  const chained = answered("www.test", [
    cname("www.test", "edge.test", 300),
    cname("edge.test", "host.cdn.test", 30),
    a("host.cdn.test", "8.8.8.8", 120),
    a("host.cdn.test", "8.8.4.4", 10),
    a("edge.test", "1.1.1.1"),
    aaaa("host.cdn.test", "2001:4860::8888"),
    { ...a("host.cdn.test", "9.9.9.9"), qclass: 3 },
  ]);
  expect(chained).toEqual({
    name: "www.test",
    answers: [
      { address: "8.8.8.8", ttlSeconds: 30 },
      { address: "8.8.4.4", ttlSeconds: 10 },
    ],
  });
  // RFC 2181 §8: a TTL with its top bit set counts as zero.
  expect(answered("big.test", [a("big.test", "8.8.8.8", 0x80000000)])?.answers).toEqual([
    { address: "8.8.8.8", ttlSeconds: 0 },
  ]);
});

test("invalid chains, other questions and unreadable answers give no hints", () => {
  const hops = (count: number) =>
    Array.from({ length: count }, (_, hop) => cname(`h${hop}.test`, `h${hop + 1}.test`));
  expect(answered("h0.test", hops(8).concat([a("h8.test", "8.8.8.8")]))?.answers).toHaveLength(1);
  for (const records of [
    hops(9).concat([a("h9.test", "8.8.8.8")]),
    [cname("h0.test", "h1.test"), cname("h1.test", "h0.test")],
    [cname("h0.test", "h1.test"), cname("h0.test", "h2.test"), a("h1.test", "8.8.8.8")],
    [{ ...cname("h0.test", "h1.test"), qclass: 3 }, a("h1.test", "8.8.8.8")],
    [{ ...a("h0.test", "8.8.8.8"), data: [8, 8, 8] }],
  ])
    expect(answered("h0.test", records)).toBeUndefined();
  expect(answered("gone.test", [], RrType.A, Rcode.NxDomain)).toBeUndefined();
  expect(answered("mail.test", [], RrType.MX)).toBeUndefined();
  // A name no relay grant can hold: an underscore label, or an all-numeric name.
  expect(answered("_srv.test", [a("_srv.test", "8.8.8.8")])).toBeUndefined();
  expect(answered("1.2.3.4", [a("1.2.3.4", "8.8.8.8")])).toBeUndefined();
});

test("a truncated answer gives no hints (RFC 2181 §9)", () => {
  const complete = responseWith(query("cut.test", RrType.A), [a("cut.test", "8.8.8.8")]);
  expect(readAddressAnswers(complete)?.answers).toHaveLength(1);
  expect(readAddressAnswers(truncated(complete))).toBeUndefined();
});

test("a fresh zero-TTL answer expires that name's hint at once and allocates nothing", () => {
  const { hints, advance } = clocked();
  const record: NetworkEgress = {};
  hints.learn(record, "n.test", [{ address: "8.8.8.8", ttlSeconds: MINUTE }]);
  hints.learn(record, "m.test", [{ address: "8.8.8.8", ttlSeconds: MINUTE }]);
  advance(10 * SECOND_MS);
  hints.learn(record, "n.test", [{ address: "8.8.8.8", ttlSeconds: 0 }]);
  expect(hints.names(record, "8.8.8.8")).toEqual(["m.test"]);
  hints.learn(record, "m.test", [{ address: "8.8.8.8", ttlSeconds: 0 }]);
  expect(hints.names(record, "8.8.8.8")).toBeUndefined();
  expect(hints.addressCount(record)).toBe(0);
  const fresh: NetworkEgress = {};
  hints.learn(fresh, "n.test", [{ address: "8.8.8.8", ttlSeconds: 0 }]);
  expect(hints.addressCount(fresh)).toBe(0);
});

test("an address keeps its two most recent names, each until its own expiry", () => {
  const { hints, advance } = clocked();
  const record: NetworkEgress = {};
  hints.learn(record, "one.test", [{ address: "8.8.8.8", ttlSeconds: 10 }]);
  hints.learn(record, "two.test", [{ address: "8.8.8.8", ttlSeconds: 30 }]);
  expect(hints.names(record, "8.8.8.8")).toEqual(["two.test", "one.test"]);
  hints.learn(record, "three.test", [{ address: "8.8.8.8", ttlSeconds: 30 }]);
  expect(hints.names(record, "8.8.8.8")).toHaveLength(HINT_NAMES_PER_ADDRESS);
  expect(hints.names(record, "8.8.8.8")).toEqual(["three.test", "two.test"]);
  // Reading never renews a name; at its expiry it is gone.
  advance(29 * SECOND_MS);
  expect(hints.names(record, "8.8.8.8")).toEqual(["three.test", "two.test"]);
  advance(SECOND_MS);
  expect(hints.names(record, "8.8.8.8")).toBeUndefined();
  // A later answer sets the expiry from its own TTL; a TTL of zero adds nothing.
  hints.learn(record, "one.test", [{ address: "8.8.8.8", ttlSeconds: 5 }]);
  hints.learn(record, "zero.test", [{ address: "8.8.8.8", ttlSeconds: 0 }]);
  expect(hints.names(record, "8.8.8.8")).toEqual(["one.test"]);
  hints.learn(record, "one.test", [{ address: "8.8.8.8", ttlSeconds: 1 }]);
  advance(SECOND_MS);
  expect(hints.names(record, "8.8.8.8")).toBeUndefined();
  // A zero-TTL answer does not even take an address slot.
  const fresh: NetworkEgress = {};
  hints.learn(fresh, "zero.test", [{ address: "8.8.8.8", ttlSeconds: 0 }]);
  expect(hints.addressCount(fresh)).toBe(0);
});

test("hints belong to one record, and a v4-mapped address finds its IPv4 hint", () => {
  const { hints } = clocked();
  const record: NetworkEgress = {};
  hints.learn(record, "www.test", [
    { address: "93.184.216.34", ttlSeconds: MINUTE },
    { address: "2001:4860::8888", ttlSeconds: MINUTE },
  ]);
  expect(hints.names({}, "93.184.216.34")).toBeUndefined();
  expect(hints.names(undefined, "93.184.216.34")).toBeUndefined();
  expect(hints.names(record, "::ffff:93.184.216.34")).toEqual(["www.test"]);
  expect(hints.names(record, "::FFFF:93.184.216.34")).toEqual(["www.test"]);
  expect(hints.names(record, "2001:4860::8888")).toEqual(["www.test"]);
  expect(hints.names(record, "::ffff:5db8:d822")).toBeUndefined();
});

test("a record keeps its 4096 most recently used addresses", () => {
  const { hints } = clocked();
  const record: NetworkEgress = {};
  const address = (index: number) =>
    `11.${(index >> 16) & 0xff}.${(index >> 8) & 0xff}.${index & 0xff}`;
  for (let index = 0; index < HINT_ADDRESSES; index++)
    hints.learn(record, "n.test", [{ address: address(index), ttlSeconds: MINUTE }]);
  expect(hints.addressCount(record)).toBe(HINT_ADDRESSES);
  // Reading the oldest makes it recent, so the next new address pushes out the second oldest.
  expect(hints.names(record, address(0))).toEqual(["n.test"]);
  hints.learn(record, "n.test", [{ address: address(HINT_ADDRESSES), ttlSeconds: MINUTE }]);
  expect(hints.addressCount(record)).toBe(HINT_ADDRESSES);
  expect(hints.names(record, address(0))).toEqual(["n.test"]);
  expect(hints.names(record, address(1))).toBeUndefined();
  expect(hints.names(record, address(HINT_ADDRESSES))).toEqual(["n.test"]);
});

interface World {
  readonly ns: NetNamespace;
  readonly table: KernelSocketTable;
  /** Moves the namespace's hint clock forward. */
  readonly advance: (ms: number) => void;
}

async function withForwarder(run: (world: World) => Promise<void>): Promise<void> {
  let now = 0;
  const ns = await NetNamespace.create(undefined, { now: () => now });
  const table = new KernelSocketTable(ns);
  ns.installDns(new DnsForwarder(ns.nameHints));
  try {
    await run({ ns, table, advance: (ms) => (now += ms) });
  } finally {
    table.dispose();
    ns.dispose();
  }
}

async function until(ready: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A record whose `resolve` the test settles and whose `connect` records each target. */
function egressRecord() {
  const resolves: { query: Uint8Array; settle: (message: Uint8Array) => void }[] = [];
  const targets: NetOutboundTarget[] = [];
  const resolve: NetResolve = (sent) =>
    new Promise((settle) => resolves.push({ query: sent, settle }));
  const connect: NetConnect = (target, signal) => {
    targets.push(target);
    return new Promise((_, fail) => signal.addEventListener("abort", () => fail(signal.reason)));
  };
  return { egress: { resolve, connect } satisfies NetworkEgress, resolves, targets };
}

/**
 * Connects a fresh TCP socket of `domain` to `address`:443 with `egress`; the connector's target.
 * `pending` runs right after `connectTcp` returns, before the connector is called.
 */
async function connectTarget(
  table: KernelSocketTable,
  world: ReturnType<typeof egressRecord>,
  address: string,
  domain: 1 | 2 = NetDomain.INET4,
  pending: () => void = () => {},
): Promise<NetOutboundTarget> {
  const socket = table.createSocket(domain, NetType.STREAM, NetProtocol.DEFAULT);
  if ("error" in socket) throw new Error(`socket: ${socket.error}`);
  const before = world.targets.length;
  const target = domain === NetDomain.INET4 ? v4(address, 443) : v6(address, 443);
  table.connectTcp(socket, target, world.egress);
  pending();
  await until(() => world.targets.length > before);
  table.onLastRef(socket.id);
  return world.targets.at(-1)!;
}

test("a connect to an address the record's DNS answer gave carries that answer's name", async () => {
  await withForwarder(async ({ table }) => {
    const world = egressRecord();
    const other = egressRecord();
    const ep = udp(table);
    sendTo(ep, query("www.example.test", RrType.A), SERVER, world.egress);
    await until(() => world.resolves.length === 1);
    const asked = world.resolves[0]!;
    asked.settle(responseWith(asked.query, [a("www.example.test", "93.184.216.34")]));
    await until(() => ep.readiness().readable);
    expect(header(ep.datagram!.receive(65_536, false)!.bytes).answers).toBe(1);
    expect(await connectTarget(table, world, "93.184.216.34")).toEqual({
      host: "93.184.216.34",
      port: 443,
      names: ["www.example.test"],
    });
    // A dual-stack socket's mapped connect carries it too; another record and address do not.
    const mapped = await connectTarget(table, world, "::ffff:93.184.216.34", NetDomain.INET6);
    expect(mapped.names).toEqual(["www.example.test"]);
    expect(await connectTarget(table, other, "93.184.216.34")).toEqual({
      host: "93.184.216.34",
      port: 443,
    });
    expect((await connectTarget(table, world, "93.184.216.35")).names).toBeUndefined();
  });
});

test("only a live, matching completion adds hints", async () => {
  await withForwarder(async ({ table }) => {
    const world = egressRecord();
    // A completion with the wrong transaction ID is not the answer.
    const wrongId = udp(table);
    sendTo(wrongId, query("wrong.test", RrType.A), SERVER, world.egress);
    await until(() => world.resolves.length === 1);
    const first = world.resolves[0]!;
    const forged = responseWith(first.query, [a("wrong.test", "8.8.8.8")]);
    forged[1] = forged[1]! ^ 1;
    first.settle(forged);
    // A late answer after the asking socket closed goes nowhere.
    const closed = udp(table);
    sendTo(closed, query("late.test", RrType.A), SERVER, world.egress);
    await until(() => world.resolves.length === 2);
    table.onLastRef(closed.id);
    const late = world.resolves[1]!;
    late.settle(responseWith(late.query, [a("late.test", "8.8.4.4")]));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await connectTarget(table, world, "8.8.8.8")).names).toBeUndefined();
    expect((await connectTarget(table, world, "8.8.4.4")).names).toBeUndefined();
    table.onLastRef(wrongId.id);
  });
});

/** Asks `name`'s A question through the forwarder for `world` and settles it with `reply`. */
async function learnThrough(
  table: KernelSocketTable,
  world: ReturnType<typeof egressRecord>,
  name: string,
  reply: (asked: Uint8Array) => Uint8Array,
): Promise<void> {
  const ep = udp(table);
  const before = world.resolves.length;
  sendTo(ep, query(name, RrType.A), SERVER, world.egress);
  await until(() => world.resolves.length > before);
  const asked = world.resolves.at(-1)!;
  asked.settle(reply(asked.query));
  await until(() => ep.readiness().readable);
  table.onLastRef(ep.id);
}

test("a truncated upstream answer neither adds nor evicts a hint", async () => {
  await withForwarder(async ({ table }) => {
    const world = egressRecord();
    for (const name of ["one.test", "two.test"])
      await learnThrough(table, world, name, (asked) => responseWith(asked, [a(name, "8.8.8.8")]));
    await learnThrough(table, world, "three.test", (asked) =>
      truncated(responseWith(asked, [a("three.test", "8.8.8.8")])),
    );
    expect((await connectTarget(table, world, "8.8.8.8")).names).toEqual(["two.test", "one.test"]);
  });
});

test("the connector gets only names still live when it is called", async () => {
  await withForwarder(async ({ table, advance }) => {
    const world = egressRecord();
    await learnThrough(table, world, "brief.test", (asked) =>
      responseWith(asked, [a("brief.test", "8.8.8.8", 1)]),
    );
    // The hint is live when connect() runs and expires before the connector is called.
    const target = await connectTarget(table, world, "8.8.8.8", NetDomain.INET4, () =>
      advance(SECOND_MS),
    );
    expect(target).toEqual({ host: "8.8.8.8", port: 443 });
  });
});

test("upstream truncation teaches nothing; the forwarder's own UDP truncation still learns", async () => {
  await withForwarder(async ({ table }) => {
    const world = egressRecord();
    // TC set by `resolve`: the record sets may be partial.
    await learnThrough(table, world, "partial.test", (asked) =>
      truncated(responseWith(asked, [a("partial.test", "8.8.8.8")])),
    );
    expect((await connectTarget(table, world, "8.8.8.8")).names).toBeUndefined();
    // A complete answer too large for the guest's 512-byte UDP limit: the guest gets TC and no
    // answers, and still the name is learned from the complete answer.
    const addresses = Array.from({ length: 40 }, (_, index) => `8.8.4.${index + 1}`);
    const ep = udp(table);
    sendTo(ep, query("large.test", RrType.A), SERVER, world.egress);
    await until(() => world.resolves.length === 2);
    const asked = world.resolves[1]!;
    asked.settle(
      responseWith(
        asked.query,
        addresses.map((address) => a("large.test", address)),
      ),
    );
    await until(() => ep.readiness().readable);
    const reply = header(ep.datagram!.receive(65_536, false)!.bytes);
    expect({ truncated: reply.truncated, answers: reply.answers }).toEqual({
      truncated: true,
      answers: 0,
    });
    table.onLastRef(ep.id);
    expect((await connectTarget(table, world, "8.8.4.40")).names).toEqual(["large.test"]);
  });
});

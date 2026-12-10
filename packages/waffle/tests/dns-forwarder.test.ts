import { expect, jest, test } from "bun:test";
import { EADDRINUSE, ECONNREFUSED } from "../core/control/errno.js";
import {
  DnsForwarder,
  EXCHANGE_DEADLINE_MS,
  PENDING_EXCHANGES,
  TCP_IDLE_MS,
  TCP_SESSIONS,
} from "../browser/net/dns-forwarder.js";
import {
  KernelSocketTable,
  NetDomain,
  type KernelSocketEndpoint,
} from "../browser/net/endpoints.js";
import { DNS_PORT, NetNamespace, type LoopbackSocket } from "../browser/net/namespace.js";
import type { NetResolve, NetworkEgress } from "../browser/net/outbound.js";
import { sendTo, udp, v4, v6 } from "./datagram-table.js";
import {
  answer,
  bigText,
  framed,
  header,
  libcZone,
  query,
  questionOf,
  Rcode,
  response,
  RrType,
} from "./dns-lab.js";

// The kernel DNS forwarder on the namespace's reserved 127.0.0.1:53: what it answers, to whom,
// with which egress record, and how its pending work ends.
const SERVER = v4("127.0.0.1", DNS_PORT);
const zone = libcZone("192.0.2.1");

interface Call {
  readonly query: Uint8Array;
  readonly signal: AbortSignal;
  readonly settle: (message: Uint8Array) => void;
  readonly fail: (error: unknown) => void;
}

/** A `resolve` that records each call and leaves it to the test to settle. */
function heldResolve() {
  const calls: Call[] = [];
  const resolve: NetResolve = (sent, signal) =>
    new Promise((settle, fail) => calls.push({ query: sent, signal, settle, fail }));
  return { egress: { resolve } satisfies NetworkEgress, calls };
}

/** A `resolve` the lab zone answers at once. */
function labResolve(calls: Uint8Array[] = []): NetworkEgress {
  return {
    resolve: async (sent) => {
      calls.push(sent);
      const answered = answer(zone, sent);
      if (!answered) return new Promise<Uint8Array>(() => {});
      return answered.message;
    },
  };
}

interface World {
  readonly ns: NetNamespace;
  readonly table: KernelSocketTable;
  readonly forwarder: DnsForwarder;
}

async function withForwarder(run: (world: World) => Promise<void>, install = true): Promise<void> {
  const ns = await NetNamespace.create();
  const table = new KernelSocketTable(ns);
  const forwarder = new DnsForwarder(ns.nameHints);
  if (install) ns.installDns(forwarder);
  try {
    await run({ ns, table, forwarder });
  } finally {
    table.dispose();
    ns.dispose();
  }
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function until(ready: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function received(ep: KernelSocketEndpoint) {
  const got = ep.datagram!.receive(65_536, false);
  return got && { message: got.bytes, source: got.source };
}

async function reply(ep: KernelSocketEndpoint) {
  await until(() => ep.readiness().readable);
  return received(ep)!;
}

test("port 53 is reserved for UDP and TCP on every alias, family and wildcard", async () => {
  await withForwarder(async ({ ns, table }) => {
    for (const address of ["127.0.0.1", "127.0.0.53", "0.0.0.0"]) {
      expect(udp(table).datagram!.bind(v4(address, DNS_PORT))).toBe(EADDRINUSE);
    }
    for (const address of ["::1", "::"]) {
      expect(udp(table, NetDomain.INET6).datagram!.bind(v6(address, DNS_PORT))).toBe(EADDRINUSE);
    }
    const tcp = table.createSocket(NetDomain.INET4, 1, 0);
    if ("error" in tcp) throw new Error("socket");
    expect(table.bindTcp(tcp, v4("0.0.0.0", DNS_PORT))).toBe(EADDRINUSE);
    // Kernel services never show up as listeners.
    expect(Array.from(ns.activeListeners())).toEqual([]);
    expect(ns.activeListener(DNS_PORT)).toBeUndefined();
  }, false);
});

test("before the forwarder is installed, queries are dropped and connections closed", async () => {
  await withForwarder(async ({ ns, table }) => {
    const ep = udp(table);
    expect(sendTo(ep, query("a.test", RrType.A), SERVER, labResolve())).toBe(0);
    await settle();
    expect(received(ep)).toBeUndefined();
    expect(ep.takeSoError()).toBe(0);
    let ended = false;
    const connected = ns.connect(DNS_PORT, { data() {}, end: () => (ended = true) }, "127.0.0.1");
    expect(typeof connected).toBe("object");
    await until(() => ended);
  }, false);
});

test("a query without resolve egress gets SERVFAIL from 127.0.0.1:53 with its own ID", async () => {
  await withForwarder(async ({ table }) => {
    const ep = udp(table);
    expect(sendTo(ep, query("a.test", RrType.A, { id: 0xbeef }), SERVER, {})).toBe(0);
    const got = await reply(ep);
    expect(got.source).toEqual(SERVER);
    expect(header(got.message)).toMatchObject({
      id: 0xbeef,
      response: true,
      rcode: Rcode.ServFail,
    });
    expect(questionOf(got.message)).toMatchObject({ name: "a.test", type: RrType.A });
    // A dual-stack IPv6 socket asks over v4-mapped IPv4 and hears the mapped source back.
    const six = udp(table, NetDomain.INET6);
    const mapped = v6("::ffff:127.0.0.1", DNS_PORT);
    expect(sendTo(six, query("a.test", RrType.A), mapped, undefined)).toBe(0);
    expect((await reply(six)).source).toEqual(mapped);
    // Only 127.0.0.1 serves DNS: ::1:53 has no receiver.
    const loopback6 = udp(table, NetDomain.INET6);
    expect(loopback6.datagram!.connect(v6("::1", DNS_PORT), undefined)).toBe(0);
    expect(sendTo(loopback6, query("a.test", RrType.A), undefined, undefined)).toBe(0);
    expect(loopback6.takeSoError()).toBe(ECONNREFUSED);
  });
});

test("the resolve exchange uses its own ID; the guest gets the answer under its own", async () => {
  await withForwarder(async ({ table }) => {
    const { egress, calls } = heldResolve();
    const ep = udp(table);
    sendTo(ep, query("a.test", RrType.A, { id: 1 }), SERVER, egress);
    calls[0]!.settle(answer(zone, calls[0]!.query)!.message);
    await reply(ep);
    // Forwarder IDs count up, so a guest ID two past the last one differs from the next one.
    const guestId = (header(calls[0]!.query).id + 2) & 0xffff;
    expect(sendTo(ep, query("a.test", RrType.A, { id: guestId }), SERVER, egress)).toBe(0);
    expect(questionOf(calls[1]!.query).name).toBe("a.test");
    expect(header(calls[1]!.query).id).not.toBe(guestId);
    // The response must carry the forwarder's ID: one with the guest's ID is not accepted.
    calls[1]!.settle(response(calls[1]!.query, Rcode.NoError, [], { id: guestId }));
    await settle();
    expect(received(ep)).toBeUndefined();
    sendTo(ep, query("a.test", RrType.A, { id: guestId }), SERVER, egress);
    calls[2]!.settle(answer(zone, calls[2]!.query)!.message);
    const got = await reply(ep);
    expect(header(got.message)).toMatchObject({ id: guestId, rcode: Rcode.NoError, answers: 1 });
  });
});

test("the question matches without regard to ASCII case", async () => {
  await withForwarder(async ({ table }) => {
    const { egress, calls } = heldResolve();
    const ep = udp(table);
    sendTo(ep, query("a.test", RrType.A, { id: 3 }), SERVER, egress);
    calls[0]!.settle(response(calls[0]!.query, Rcode.NoError, [], { question: "A.TeSt" }));
    expect(header((await reply(ep)).message)).toMatchObject({ id: 3, rcode: Rcode.NoError });
    sendTo(ep, query("V4.TEST", RrType.A, { id: 4 }), SERVER, egress);
    calls[1]!.settle(response(calls[1]!.query, Rcode.NoError, [], { question: "v4.test" }));
    expect(header((await reply(ep)).message)).toMatchObject({ id: 4, rcode: Rcode.NoError });
  });
});

test("a completion with the wrong ID or question gets no reply; the deadline answers SERVFAIL", async () => {
  await withForwarder(async ({ table, forwarder }) => {
    const { egress, calls } = heldResolve();
    const wrongId = udp(table);
    const wrongQuestion = udp(table);
    sendTo(wrongId, query("a.test", RrType.A), SERVER, egress);
    sendTo(wrongQuestion, query("a.test", RrType.A), SERVER, egress);
    const [first, second] = calls;
    const sentId = header(first!.query).id;
    first!.settle(response(first!.query, Rcode.NoError, [], { id: (sentId + 1) & 0xffff }));
    second!.settle(response(second!.query, Rcode.NoError, [], { question: "b.test" }));
    await settle();
    expect(received(wrongId)).toBeUndefined();
    expect(received(wrongQuestion)).toBeUndefined();
    expect(forwarder.usage.exchanges).toBe(2);
    await Bun.sleep(EXCHANGE_DEADLINE_MS + 100);
    expect(header((await reply(wrongId)).message).rcode).toBe(Rcode.ServFail);
    expect(header((await reply(wrongQuestion)).message).rcode).toBe(Rcode.ServFail);
    expect(first!.signal.aborted && second!.signal.aborted).toBe(true);
    expect(forwarder.usage.exchanges).toBe(0);
  });
}, 10_000);

test("a stale completion after identical key reuse is dropped; identical queries are not coalesced", async () => {
  await withForwarder(async ({ table }) => {
    const { egress, calls } = heldResolve();
    const ep = udp(table);
    const asked = query("a.test", RrType.A, { id: 42 });
    sendTo(ep, asked, SERVER, egress);
    await Bun.sleep(EXCHANGE_DEADLINE_MS + 100);
    expect(header((await reply(ep)).message).rcode).toBe(Rcode.ServFail);
    // The same socket, ID and question again: a new exchange with its own token.
    sendTo(ep, asked, SERVER, egress);
    sendTo(ep, asked, SERVER, egress);
    expect(calls).toHaveLength(3);
    calls[0]!.settle(answer(zone, calls[0]!.query)!.message);
    await settle();
    expect(received(ep)).toBeUndefined();
    calls[2]!.settle(answer(zone, calls[2]!.query)!.message);
    calls[1]!.settle(answer(zone, calls[1]!.query)!.message);
    expect(header((await reply(ep)).message)).toMatchObject({ id: 42, answers: 1 });
    expect(header((await reply(ep)).message)).toMatchObject({ id: 42, answers: 1 });
    await settle();
    expect(received(ep)).toBeUndefined();
  });
}, 10_000);

test("a UDP reply over the query's limit is cut to TC; EDNS raises the limit up to 4096", async () => {
  await withForwarder(async ({ table }) => {
    const big = (size: number): NetworkEgress => ({
      resolve: async (sent) =>
        response(sent, Rcode.NoError, [txt(new TextEncoder().encode(bigText(size)))]),
    });
    const cases = [
      { edns: undefined, size: 400, truncated: false },
      { edns: undefined, size: 600, truncated: true },
      { edns: 1232, size: 1000, truncated: false },
      { edns: 1232, size: 1300, truncated: true },
      { edns: 100, size: 400, truncated: false },
      { edns: 65_000, size: 3900, truncated: false },
      { edns: 65_000, size: 4200, truncated: true },
    ];
    for (const { edns, size, truncated } of cases) {
      const ep = udp(table);
      const asked = query("mx.test", RrType.TXT, edns === undefined ? {} : { edns });
      sendTo(ep, asked, SERVER, big(size));
      const got = (await reply(ep)).message;
      const head = header(got);
      expect({ edns, size, truncated: head.truncated }).toEqual({ edns, size, truncated });
      if (!truncated) continue;
      expect(head).toMatchObject({ questions: 1, answers: 0, additionals: edns ? 1 : 0 });
      expect(got.byteLength).toBeLessThanOrEqual(512);
    }
  });
});

/** TXT rdata holding `bytes`, split into 255-byte strings. */
function txt(bytes: Uint8Array): number[] {
  const out: number[] = [];
  for (let at = 0; at < bytes.byteLength; at += 255) {
    const chunk = Array.from(bytes.subarray(at, at + 255));
    out.push(chunk.length, ...chunk);
  }
  return out;
}

/** A TCP client of the forwarder: frames in, the byte stream out. One that does not read
 * returns no credit, so the forwarder's replies stall once the 1 MiB window is full. */
function tcpClient(ns: NetNamespace, egress: NetworkEgress | undefined, reads = true) {
  const chunks: Uint8Array[] = [];
  let ended = false;
  // The sink needs the socket that `connect` returns.
  const opened: { socket?: LoopbackSocket } = {};
  const connected = ns.connect(
    DNS_PORT,
    {
      data: (bytes) => {
        chunks.push(bytes.slice());
        if (reads) opened.socket?.consumed(bytes.byteLength);
      },
      end: () => (ended = true),
    },
    "127.0.0.1",
    undefined,
    egress,
  );
  if (typeof connected === "number") throw new Error(`connect: ${connected}`);
  opened.socket = connected.socket;
  const bytes = () => {
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.byteLength;
    }
    return out;
  };
  /** The framed messages received so far. */
  const messages = () => {
    const stream = bytes();
    const out: Uint8Array[] = [];
    let at = 0;
    while (at + 2 <= stream.byteLength) {
      const length = (stream[at]! << 8) | stream[at + 1]!;
      if (at + 2 + length > stream.byteLength) break;
      out.push(stream.subarray(at + 2, at + 2 + length));
      at += 2 + length;
    }
    return out;
  };
  return {
    socket: connected.socket,
    messages,
    received: () => bytes().byteLength,
    ended: () => ended,
  };
}

test("TCP takes split and pipelined frames and returns answers of up to 64 KiB", async () => {
  await withForwarder(async ({ ns, forwarder }) => {
    const size = 60_000;
    const egress: NetworkEgress = {
      resolve: async (sent) =>
        response(sent, Rcode.NoError, [txt(new TextEncoder().encode(bigText(size)))]),
    };
    const client = tcpClient(ns, egress);
    const frame = framed(query("big.test", RrType.TXT, { id: 9 }));
    // One byte of the length, then the rest with a second query behind it.
    expect(client.socket.write(frame.subarray(0, 1))).toBe(1);
    await settle();
    const second = framed(query("big.test", RrType.TXT, { id: 10 }));
    const rest = new Uint8Array(frame.byteLength - 1 + second.byteLength);
    rest.set(frame.subarray(1));
    rest.set(second, frame.byteLength - 1);
    expect(client.socket.write(rest)).toBe(rest.byteLength);
    await until(() => client.messages().length === 2);
    const ids = client.messages().map((message) => header(message).id);
    expect(ids.toSorted((x, y) => x - y)).toEqual([9, 10]);
    for (const message of client.messages()) expect(message.byteLength).toBeGreaterThan(size);
    // A frame longer than a query may be ends the session.
    client.socket.write(new Uint8Array([0x20, 0x00]));
    await until(() => client.ended());
    client.socket.close();
    await until(() => forwarder.usage.sessions === 0);
  });
});

test("a connection without process egress, like the ring helper's, gets SERVFAIL", async () => {
  await withForwarder(async ({ ns }) => {
    const client = tcpClient(ns, undefined);
    client.socket.write(framed(query("a.test", RrType.A, { id: 5 })));
    await until(() => client.messages().length === 1);
    expect(header(client.messages()[0]!)).toMatchObject({ id: 5, rcode: Rcode.ServFail });
  });
});

test("closing the asking socket aborts its exchanges; late completions go nowhere", async () => {
  await withForwarder(async ({ table, ns, forwarder }) => {
    const { egress, calls } = heldResolve();
    const ep = udp(table);
    sendTo(ep, query("a.test", RrType.A), SERVER, egress);
    const local = ep.localAddr;
    if (local?.domain !== NetDomain.INET4) throw new Error("unbound");
    const port = local.port;
    table.onLastRef(ep.id);
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(forwarder.usage.exchanges).toBe(0);
    // A new socket on the same port is another incarnation: the late answer does not reach it.
    const next = udp(table);
    expect(next.datagram!.bind(v4("127.0.0.1", port))).toBe(0);
    calls[0]!.settle(answer(zone, calls[0]!.query)!.message);
    await settle();
    expect(received(next)).toBeUndefined();
    // A TCP client's close does the same, at once rather than at the exchange deadline.
    const tcp = tcpClient(ns, egress);
    tcp.socket.write(framed(query("a.test", RrType.A)));
    await until(() => calls.length === 2);
    tcp.socket.close();
    expect(calls[1]!.signal.aborted).toBe(true);
    expect(forwarder.usage).toEqual({ exchanges: 0, sessions: 0 });
  });
});

test("a TCP client that half-closes still gets its answers", async () => {
  await withForwarder(async ({ ns, forwarder }) => {
    const { egress, calls } = heldResolve();
    const tcp = tcpClient(ns, egress);
    tcp.socket.write(framed(query("a.test", RrType.A, { id: 11 })));
    await until(() => calls.length === 1);
    tcp.socket.shutdown();
    await settle();
    expect(calls[0]!.signal.aborted).toBe(false);
    calls[0]!.settle(answer(zone, calls[0]!.query)!.message);
    await until(() => tcp.messages().length === 1);
    expect(header(tcp.messages()[0]!)).toMatchObject({ id: 11, rcode: Rcode.NoError });
    // With nothing left to answer, the session ends.
    await until(() => tcp.ended());
    expect(forwarder.usage.sessions).toBe(0);
  });
});

/** Pipeline big-answer queries on a client that never reads until the replies stall. */
async function stalledClient(ns: NetNamespace) {
  const egress: NetworkEgress = {
    resolve: async (sent) =>
      response(sent, Rcode.NoError, [txt(new TextEncoder().encode(bigText(60_000)))]),
  };
  const client = tcpClient(ns, egress, false);
  const queries = 40;
  for (let id = 0; id < queries; id++)
    client.socket.write(framed(query("big.test", RrType.TXT, { id })));
  let seen = -1;
  while (seen !== client.received()) {
    seen = client.received();
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }
  expect(client.messages().length).toBeLessThan(queries);
  return client;
}

test("a TCP client that closes with replies stalled frees its session at once", async () => {
  await withForwarder(async ({ ns, forwarder }) => {
    const sessions = await Promise.all(
      Array.from({ length: TCP_SESSIONS }, () => stalledClient(ns)),
    );
    expect(forwarder.usage.sessions).toBe(TCP_SESSIONS);
    for (const client of sessions) client.socket.close();
    expect(forwarder.usage).toEqual({ exchanges: 0, sessions: 0 });
    // The forwarder takes new connections again.
    const fresh = tcpClient(ns, undefined);
    fresh.socket.write(framed(query("a.test", RrType.A, { id: 12 })));
    await until(() => fresh.messages().length === 1);
    expect(header(fresh.messages()[0]!)).toMatchObject({ id: 12, rcode: Rcode.ServFail });
  });
});

test("a TCP client that never reads is closed once its session stays idle", async () => {
  await withForwarder(async ({ ns, forwarder }) => {
    jest.useFakeTimers();
    try {
      const client = await stalledClient(ns);
      expect(forwarder.usage).toEqual({ exchanges: 0, sessions: 1 });
      jest.advanceTimersByTime(TCP_IDLE_MS - 1);
      expect(forwarder.usage.sessions).toBe(1);
      jest.advanceTimersByTime(1);
      expect(forwarder.usage.sessions).toBe(0);
      expect(client.ended()).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});

test("namespace disposal aborts pending exchanges", async () => {
  const ns = await NetNamespace.create();
  const table = new KernelSocketTable(ns);
  ns.installDns(new DnsForwarder(ns.nameHints));
  const { egress, calls } = heldResolve();
  sendTo(udp(table), query("a.test", RrType.A), SERVER, egress);
  const tcp = tcpClient(ns, egress);
  tcp.socket.write(framed(query("a.test", RrType.AAAA)));
  await until(() => calls.length === 2);
  table.dispose();
  ns.dispose();
  expect(calls.every((call) => call.signal.aborted)).toBe(true);
});

test("pending exchanges and TCP sessions are bounded", async () => {
  await withForwarder(async ({ table, ns, forwarder }) => {
    const { egress, calls } = heldResolve();
    const ep = udp(table);
    for (let i = 0; i < PENDING_EXCHANGES; i++)
      sendTo(ep, query("a.test", RrType.A, { id: i }), SERVER, egress);
    expect(calls).toHaveLength(PENDING_EXCHANGES);
    sendTo(ep, query("a.test", RrType.A, { id: 999 }), SERVER, egress);
    expect(calls).toHaveLength(PENDING_EXCHANGES);
    expect(header((await reply(ep)).message)).toMatchObject({ id: 999, rcode: Rcode.ServFail });
    const clients = Array.from({ length: TCP_SESSIONS + 1 }, () => tcpClient(ns, egress));
    await until(() => clients.at(-1)!.ended());
    expect(clients.slice(0, -1).some((client) => client.ended())).toBe(false);
    expect(forwarder.usage.sessions).toBe(TCP_SESSIONS);
  });
});

test("malformed queries get FORMERR or NOTIMP; responses and runts get nothing", async () => {
  await withForwarder(async ({ table }) => {
    const ep = udp(table);
    const ask = async (bytes: Uint8Array) => {
      sendTo(ep, bytes, SERVER, labResolve());
      await settle();
      const got = received(ep);
      return got && header(got.message).rcode;
    };
    expect(await ask(query("a.test", RrType.A, { opcode: 2 }))).toBe(Rcode.NotImp);
    expect(await ask(query("a.test", RrType.A, { qclass: 3 }))).toBe(Rcode.NotImp);
    expect(await ask(query("a.test", RrType.A).subarray(0, 15))).toBe(Rcode.FormErr);
    const forward = query("a.test", RrType.A);
    forward[12] = 0xc0;
    forward[13] = 20;
    expect(await ask(forward)).toBe(Rcode.FormErr);
    const twoOpt = query("a.test", RrType.A, { edns: 1232 });
    const doubled = new Uint8Array(twoOpt.byteLength + 11);
    doubled.set(twoOpt);
    doubled.set(twoOpt.subarray(twoOpt.byteLength - 11), twoOpt.byteLength);
    doubled[11] = 2;
    expect(await ask(doubled)).toBe(Rcode.FormErr);
    const bigQuery = new Uint8Array(600);
    bigQuery.set(query("a.test", RrType.A));
    expect(await ask(bigQuery)).toBe(Rcode.FormErr);
    expect(await ask(response(query("a.test", RrType.A), Rcode.NoError))).toBeUndefined();
    expect(await ask(new Uint8Array(11))).toBeUndefined();
  });
});

test("each send uses the record its own process holds", async () => {
  await withForwarder(async ({ table }) => {
    const a: Uint8Array[] = [];
    const b: Uint8Array[] = [];
    const ep = udp(table);
    sendTo(ep, query("a.test", RrType.A, { id: 1 }), SERVER, labResolve(a));
    sendTo(ep, query("v4.test", RrType.A, { id: 2 }), SERVER, labResolve(b));
    await until(() => a.length === 1 && b.length === 1);
    expect([questionOf(a[0]!).name, questionOf(b[0]!).name]).toEqual(["a.test", "v4.test"]);
    const ids = [header((await reply(ep)).message).id, header((await reply(ep)).message).id];
    expect(ids.toSorted((x, y) => x - y)).toEqual([1, 2]);
  });
});

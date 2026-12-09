import { expect, test } from "bun:test";
import {
  EADDRINUSE,
  EADDRNOTAVAIL,
  EAFNOSUPPORT,
  ECONNREFUSED,
  EDESTADDRREQ,
  EMSGSIZE,
  ENETDOWN,
  ENETUNREACH,
  ENOBUFS,
  ENOTCONN,
  ENOTSUP,
  EPROTONOSUPPORT,
} from "../core/control/errno.js";
import { DATAGRAM_BUFFER } from "../browser/net/datagram.js";
import {
  KernelSocketTable,
  NetDomain,
  NetProtocol,
  NetType,
  type KernelSocketAddr,
  type KernelSocketEndpoint,
} from "../browser/net/endpoints.js";
import { NetworkOwnerFailure } from "../browser/net/buffer-module.js";
import { NetNamespace } from "../browser/net/namespace.js";
import { receiveDatagram } from "../browser/net/socket-router-datagram.js";
import { SocketState } from "../browser/net/net-constants.js";
import {
  NET_SOL_SOCKET,
  NET_SO_BROADCAST,
  NET_SO_ERROR,
  NET_SO_RCVBUF,
  NET_SO_TYPE,
} from "../browser/net/socket-lane-layout.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function withTable(run: (table: KernelSocketTable) => void): Promise<void> {
  const ns = await NetNamespace.create();
  const table = new KernelSocketTable(ns);
  try {
    run(table);
  } finally {
    table.dispose();
    ns.dispose();
  }
}

function udp(table: KernelSocketTable, domain: 1 | 2 = NetDomain.INET4): KernelSocketEndpoint {
  const created = table.createSocket(domain, NetType.DGRAM, NetProtocol.DEFAULT);
  if ("error" in created) throw new Error(`socket: ${created.error}`);
  return created;
}

const v4 = (address: string, port: number): KernelSocketAddr => ({ domain: 1, address, port });
const v6 = (address: string, port: number): KernelSocketAddr => ({
  domain: 2,
  address,
  port,
  scopeId: 0,
});

function port(ep: KernelSocketEndpoint): number {
  const local = ep.localAddr;
  if (!local || local.domain === 3) throw new Error("unbound");
  return local.port;
}

function bound(table: KernelSocketTable, addr: KernelSocketAddr): KernelSocketEndpoint {
  const ep = udp(table, addr.domain === 1 ? NetDomain.INET4 : NetDomain.INET6);
  expect(ep.datagram!.bind(addr)).toBe(0);
  return ep;
}

function receive(ep: KernelSocketEndpoint, cap = 65_536, peek = false) {
  const got = ep.datagram!.receive(cap, peek);
  if (!got) return undefined;
  return { text: dec.decode(got.bytes), length: got.length, source: got.source };
}

function optionInt(ep: KernelSocketEndpoint, optname: number): number {
  const bytes = ep.getOption(NET_SOL_SOCKET, optname)!;
  return new DataView(bytes.buffer, bytes.byteOffset, 4).getInt32(0, true);
}

function int32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setInt32(0, value, true);
  return out;
}

test("datagram sockets: creation rules, options and listener-only ops", async () => {
  await withTable((table) => {
    const unix = table.createSocket(NetDomain.UNIX, NetType.DGRAM, NetProtocol.DEFAULT);
    expect(unix).toEqual({ error: ENOTSUP });
    const tcpProto = table.createSocket(NetDomain.INET4, NetType.DGRAM, NetProtocol.TCP);
    expect(tcpProto).toEqual({ error: EPROTONOSUPPORT });
    const udpStream = table.createSocket(NetDomain.INET4, NetType.STREAM, NetProtocol.UDP);
    expect(udpStream).toEqual({ error: EPROTONOSUPPORT });
    const ep = udp(table);
    expect(ep.protocol).toBe(NetProtocol.UDP);
    expect(optionInt(ep, NET_SO_TYPE)).toBe(NetType.DGRAM);
    expect(optionInt(ep, NET_SO_RCVBUF)).toBe(DATAGRAM_BUFFER);
    expect(optionInt(ep, NET_SO_BROADCAST)).toBe(0);
    expect(ep.setOption(NET_SOL_SOCKET, NET_SO_BROADCAST, int32(1))).toBe(ENOTSUP);
    expect(ep.setOption(NET_SOL_SOCKET, NET_SO_BROADCAST, int32(0))).toBe(0);
    expect(table.listen(ep, 4)).toBe(ENOTSUP);
    expect(ep.shutdown(1)).toBe(ENOTCONN);
    expect(ep.readiness()).toEqual({
      readable: false,
      writable: true,
      hangup: false,
      error: false,
    });
  });
});

test("datagram echo keeps record boundaries, zero-length records, peek and truncation", async () => {
  await withTable((table) => {
    const server = bound(table, v4("127.0.0.1", 0));
    const client = udp(table);
    const serverPort = port(server);
    let wakes = 0;
    server.onStateChange(() => wakes++);
    // An unbound send binds the wildcard to an ephemeral port first.
    expect(client.datagram!.send(enc.encode("hello"), v4("127.0.0.1", serverPort))).toBe(0);
    expect(client.localAddr).toEqual(v4("0.0.0.0", port(client)));
    expect(client.datagram!.send(new Uint8Array(0), v4("127.0.0.1", serverPort))).toBe(0);
    expect(client.datagram!.send(enc.encode("world!"), v4("127.0.0.1", serverPort))).toBe(0);
    expect(wakes).toBe(1);
    expect(server.readiness().readable).toBe(true);
    expect(receive(server, 3, true)).toEqual({
      text: "hel",
      length: 5,
      source: v4("127.0.0.1", port(client)),
    });
    expect(receive(server)?.text).toBe("hello");
    expect(receive(server)).toEqual({ text: "", length: 0, source: v4("127.0.0.1", port(client)) });
    expect(receive(server, 2)).toMatchObject({ text: "wo", length: 6 });
    expect(receive(server)).toBeUndefined();
    expect(server.readiness().readable).toBe(false);
    // The reply goes back to the source the server saw.
    expect(server.datagram!.send(enc.encode("pong"), v4("127.0.0.1", port(client)))).toBe(0);
    expect(receive(client)).toEqual({
      text: "pong",
      length: 4,
      source: v4("127.0.0.1", serverPort),
    });
  });
});

test("datagram ports are strict across aliases, wildcards, families and IPV6_V6ONLY", async () => {
  await withTable((table) => {
    const first = bound(table, v4("127.0.0.1", 0));
    const p = port(first);
    for (const addr of [v4("0.0.0.0", p), v4("127.0.0.2", p), v6("::1", p), v6("::", p)]) {
      const ep = udp(table, addr.domain === 1 ? NetDomain.INET4 : NetDomain.INET6);
      expect(ep.datagram!.bind(addr)).toBe(EADDRINUSE);
    }
    const only = udp(table, NetDomain.INET6);
    expect(only.setV6Only(true)).toBe(0);
    expect(only.datagram!.bind(v6("::", p))).toBe(EADDRINUSE);
    expect(udp(table).datagram!.bind(v4("10.0.0.1", 0))).toBe(EADDRNOTAVAIL);
    expect(udp(table, NetDomain.INET6).datagram!.bind(v6("::ffff:127.0.0.1", 0))).toBe(
      EADDRNOTAVAIL,
    );
    // A UDP port does not hold the TCP port of the same number.
    const tcp = table.createSocket(NetDomain.INET4, NetType.STREAM, NetProtocol.DEFAULT);
    if ("error" in tcp) throw new Error("tcp socket");
    expect(table.bindTcp(tcp, v4("127.0.0.1", p))).toBe(0);
    // Closing frees the port at once.
    table.onLastRef(first.id);
    expect(bound(table, v4("127.0.0.1", p)).localAddr).toEqual(v4("127.0.0.1", p));
  });
});

test("dual-stack sources, IPV6_V6ONLY delivery and v4-mapped destinations", async () => {
  await withTable((table) => {
    const dual = bound(table, v6("::", 0));
    const v4client = udp(table);
    expect(v4client.datagram!.send(enc.encode("a"), v4("127.0.0.1", port(dual)))).toBe(0);
    expect(receive(dual)?.source).toEqual(v6("::ffff:127.0.0.1", port(v4client)));
    // A dual-stack socket replies to the v4-mapped source it saw.
    expect(dual.datagram!.send(enc.encode("b"), v6("::ffff:127.0.0.1", port(v4client)))).toBe(0);
    expect(receive(v4client)?.source).toEqual(v4("127.0.0.1", port(dual)));

    const only = udp(table, NetDomain.INET6);
    expect(only.setV6Only(true)).toBe(0);
    expect(only.datagram!.bind(v6("::", 0))).toBe(0);
    expect(v4client.datagram!.send(enc.encode("c"), v4("127.0.0.1", port(only)))).toBe(0);
    expect(receive(only)).toBeUndefined();
    expect(only.datagram!.send(enc.encode("d"), v6("::ffff:127.0.0.1", port(v4client)))).toBe(
      ENETUNREACH,
    );
    const v6client = bound(table, v6("::1", 0));
    expect(v6client.datagram!.send(enc.encode("e"), v6("::1", port(only)))).toBe(0);
    expect(receive(only)?.source).toEqual(v6("::1", port(v6client)));
    expect(v6client.datagram!.send(enc.encode("f"), v6("::ffff:127.0.0.1", port(dual)))).toBe(
      EADDRNOTAVAIL,
    );
    // A v4-only receiver never sees IPv6 traffic.
    const v4server = bound(table, v4("0.0.0.0", 0));
    expect(v6client.datagram!.send(enc.encode("g"), v6("::1", port(v4server)))).toBe(0);
    expect(receive(v4server)).toBeUndefined();
  });
});

test("connect filters by exact peer, reports refusals and AF_UNSPEC dissolves it", async () => {
  await withTable((table) => {
    const server = bound(table, v4("127.0.0.1", 0));
    const other = bound(table, v4("127.0.0.1", 0));
    const client = udp(table);
    expect(client.datagram!.send(enc.encode("x"), undefined)).toBe(EDESTADDRREQ);
    expect(client.datagram!.connect(v4("127.0.0.1", port(server)))).toBe(0);
    expect(client.state).toBe(SocketState.Connected);
    expect(client.localAddr).toEqual(v4("127.0.0.1", port(client)));
    expect(client.peerAddr).toEqual(v4("127.0.0.1", port(server)));
    expect(server.datagram!.send(enc.encode("from server"), v4("127.0.0.1", port(client)))).toBe(0);
    expect(other.datagram!.send(enc.encode("from other"), v4("127.0.0.1", port(client)))).toBe(0);
    expect(receive(client)?.text).toBe("from server");
    expect(receive(client)).toBeUndefined();
    expect(client.datagram!.send(enc.encode("to server"), undefined)).toBe(0);
    expect(receive(server)?.text).toBe("to server");

    table.onLastRef(server.id);
    expect(client.datagram!.send(enc.encode("lost"), undefined)).toBe(0);
    expect(client.readiness()).toMatchObject({ readable: true, error: true });
    expect(optionInt(client, NET_SO_ERROR)).toBe(ECONNREFUSED);
    expect(client.readiness().error).toBe(false);

    expect(client.datagram!.disconnect()).toBe(0);
    expect(client.state).toBe(SocketState.Bound);
    expect(client.peerAddr).toBeUndefined();
    expect(client.localAddr).toEqual(v4("0.0.0.0", port(client)));
    expect(other.datagram!.send(enc.encode("now open"), v4("127.0.0.1", port(client)))).toBe(0);
    expect(receive(client)?.text).toBe("now open");
    expect(client.datagram!.connect(v6("::1", 1))).toBe(EAFNOSUPPORT);
    expect(client.datagram!.connect(v4("192.0.2.1", 9))).toBe(ENETUNREACH);
  });
});

test("an explicit sendto reports refusal only for the connected peer", async () => {
  await withTable((table) => {
    const server = bound(table, v4("127.0.0.1", 0));
    const closed = bound(table, v4("127.0.0.1", 0));
    const client = udp(table);
    expect(client.datagram!.connect(v4("127.0.0.1", port(server)))).toBe(0);
    const closedPort = port(closed);
    table.onLastRef(closed.id);
    expect(client.datagram!.send(enc.encode("elsewhere"), v4("127.0.0.1", closedPort))).toBe(0);
    expect(client.readiness().error).toBe(false);
    expect(optionInt(client, NET_SO_ERROR)).toBe(0);

    const serverPort = port(server);
    table.onLastRef(server.id);
    // A different address spelling of the same peer is the same destination.
    expect(client.datagram!.send(enc.encode("peer"), v4("127.0.0.1", serverPort))).toBe(0);
    expect(optionInt(client, NET_SO_ERROR)).toBe(ECONNREFUSED);
    expect(client.datagram!.send(enc.encode("peer"), v4("127.0.0.9", serverPort))).toBe(0);
    expect(optionInt(client, NET_SO_ERROR)).toBe(ECONNREFUSED);
  });
});

/** Fail the namespace's module the way a trapped module call does. */
function retire(table: KernelSocketTable): void {
  const ns = table.namespace as unknown as { retire(failure: NetworkOwnerFailure): void };
  ns.retire(new NetworkOwnerFailure(Error("injected module failure")));
}

const parked = {
  nonBlock: false,
  timedOut: () => false,
  interrupted: () => undefined,
  wait: () => Promise.reject(Error("a receive on a retired namespace parked")),
};

test("namespace retirement makes bound and unbound receivers terminal", async () => {
  const ns = await NetNamespace.create();
  const table = new KernelSocketTable(ns);
  try {
    const bound4 = bound(table, v4("127.0.0.1", 0));
    const unbound = udp(table);
    let wakes = 0;
    unbound.onStateChange(() => wakes++);
    retire(table);
    expect(wakes).toBeGreaterThan(0);
    expect(optionInt(bound4, NET_SO_ERROR)).toBe(ENETDOWN);
    expect(optionInt(unbound, NET_SO_ERROR)).toBe(ENETDOWN);
    for (const ep of [bound4, unbound]) {
      // SO_ERROR is consumed; the socket stays readable and receives fail instead of parking.
      expect(ep.readiness().readable).toBe(true);
      const reply = await receiveDatagram(ep, ep.datagram!, 16, 0, parked);
      expect(reply.errno).toBe(ENETDOWN);
    }
    const late = udp(table);
    expect(late.readiness().readable).toBe(true);
    expect((await receiveDatagram(late, late.datagram!, 16, 0, parked)).errno).toBe(ENETDOWN);
  } finally {
    table.dispose();
    ns.dispose();
  }
});

test("payload limits, receive budget and whole-record drops", async () => {
  await withTable((table) => {
    const server = bound(table, v4("127.0.0.1", 0));
    const server6 = bound(table, v6("::1", 0));
    const client = udp(table);
    const client6 = udp(table, NetDomain.INET6);
    const to = v4("127.0.0.1", port(server));
    expect(client.datagram!.send(new Uint8Array(65_508), to)).toBe(EMSGSIZE);
    expect(client.datagram!.send(new Uint8Array(65_507), to)).toBe(0);
    expect(client6.datagram!.send(new Uint8Array(65_528), v6("::1", port(server6)))).toBe(EMSGSIZE);
    expect(client6.datagram!.send(new Uint8Array(65_527), v6("::1", port(server6)))).toBe(0);
    expect(receive(server)?.length).toBe(65_507);
    expect(receive(server6)?.length).toBe(65_527);

    // 4,096 bytes of receive buffer: 2,000-byte records charge 2,024 each, so two fit.
    expect(server.setOption(NET_SOL_SOCKET, NET_SO_RCVBUF, int32(4096))).toBe(0);
    for (let i = 0; i < 3; i++) {
      expect(client.datagram!.send(new Uint8Array(2000).fill(i + 1), to)).toBe(0);
    }
    expect(receive(server)?.length).toBe(2000);
    expect(receive(server)?.length).toBe(2000);
    expect(receive(server)).toBeUndefined();
    // Record count: 256 records whatever their size; the 257th is dropped whole.
    expect(server.setOption(NET_SOL_SOCKET, NET_SO_RCVBUF, int32(1 << 20))).toBe(0);
    for (let i = 0; i < 257; i++) {
      expect(client.datagram!.send(enc.encode(String(i)), to)).toBe(0);
    }
    let count = 0;
    while (receive(server)) count++;
    expect(count).toBe(256);
  });
});

test("datagram sockets share the namespace's endpoint records with TCP", async () => {
  await withTable((table) => {
    const sockets: KernelSocketEndpoint[] = [];
    let errno = 0;
    while (errno === 0 && sockets.length < 600) {
      const ep = udp(table);
      errno = ep.datagram!.bind(v4("127.0.0.1", 0));
      sockets.push(ep);
    }
    expect(errno).toBe(ENOBUFS);
    expect(sockets.length).toBe(513);
    table.onLastRef(sockets[0]!.id);
    expect(udp(table).datagram!.bind(v4("127.0.0.1", 0))).toBe(0);
  });
});

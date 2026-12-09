import { expect, test } from "bun:test";
import {
  EAFNOSUPPORT,
  EAGAIN,
  ECONNREFUSED,
  EDESTADDRREQ,
  EFAULT,
  EINTR,
  EMSGSIZE,
  ENOTSUP,
  SUCCESS,
} from "../core/control/errno.js";
import { Riflags, Roflags } from "../core/sock-flags.js";
import { FT_SOCKET, FT_SOCKET_DGRAM } from "../core/wasi/constants.js";
import {
  NET_DOMAIN_INET4,
  NET_DOMAIN_INET6,
  NET_DOMAIN_UNSPEC,
  NET_MSG_DONTWAIT,
  NET_MSG_PEEK,
  NET_MSG_TRUNC,
  NET_SOCK_NONBLOCK,
  NET_SOL_SOCKET,
  NET_SO_ERROR,
  NET_TYPE_STREAM,
  decodeWireSockAddr,
  encodeWireSockAddr,
  type WireSockAddr,
} from "../browser/net/socket-lane-layout.js";
import { NetProtocol, NetType } from "../browser/net/endpoints.js";
import { requestSignal, setSignalDisposition, SignalDisposition } from "../proc/signals.js";
import { Signal } from "../proc/types.js";
import { defineProgramPackage, installPrograms } from "../programs/index.js";
import { createRuntime } from "../runtime.js";
import { createNetHarness } from "./fixtures/n1-socket-harness.js";
import { buildNetUdpLoopbackWasm } from "./fixtures/udp-wasm-program.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

type Rig = Awaited<ReturnType<Awaited<ReturnType<typeof createNetHarness>>["spawnWorker"]>>;

interface RecvFrom {
  readonly errno: number;
  readonly read: number;
  readonly data: Uint8Array;
  readonly outFlags: number;
  readonly addr: Uint8Array;
  readonly addrLen: number;
}

function wire(addr: WireSockAddr): Uint8Array {
  const bytes = encodeWireSockAddr(addr);
  if (!bytes) throw new Error(`bad address ${JSON.stringify(addr)}`);
  return bytes;
}

const v4 = (port: number) => wire({ domain: 1, address: "127.0.0.1", port });
const v6 = (address: string, port: number) => wire({ domain: 2, address, port, scopeId: 0 });

async function udpSocket(rig: Rig, domain = NET_DOMAIN_INET4, flags = 0): Promise<number> {
  const res = await rig.call<{ errno: number; fd: number }>({
    op: "socket",
    domain,
    type: NetType.DGRAM | flags,
    protocol: NetProtocol.UDP,
  });
  expect(res.errno).toBe(SUCCESS);
  return res.fd;
}

async function boundPort(rig: Rig, fd: number, addr: Uint8Array): Promise<number> {
  expect((await rig.call<{ errno: number }>({ op: "bind", fd, addr })).errno).toBe(SUCCESS);
  return localPort(rig, fd);
}

async function localPort(rig: Rig, fd: number): Promise<number> {
  const name = await rig.call<{ errno: number; addr: Uint8Array }>({
    op: "getsockname",
    fd,
    bufLen: 64,
  });
  const decoded = decodeWireSockAddr(name.addr);
  if (!decoded || decoded.domain === 3) throw new Error("no address");
  return decoded.port;
}

async function sendto(rig: Rig, fd: number, text: string, addr?: Uint8Array): Promise<number> {
  const res = await rig.call<{ errno: number; written: number }>({
    op: "sendto",
    fd,
    data: enc.encode(text),
    flags: 0,
    ...(addr ? { addr } : {}),
  });
  return res.errno === SUCCESS ? res.written : -res.errno;
}

function recvfrom(rig: Rig, fd: number, len: number, flags = 0, extra = {}): Promise<RecvFrom> {
  return rig.call<RecvFrom>({ op: "recvfrom", fd, len, flags, ...extra });
}

test("raw recvfrom: PEEK/TRUNC matrix, source addresses, zero-length records and EFAULT before take", async () => {
  const h = await createNetHarness();
  try {
    const server = await h.spawnWorker();
    const client = await h.spawnWorker();
    const srv = await udpSocket(server);
    const port = await boundPort(server, srv, v4(0));
    const cli = await udpSocket(client);
    expect(await sendto(client, cli, "abcdefgh", v4(port))).toBe(8);
    const clientPort = await localPort(client, cli);

    // Every output is validated before the record is taken.
    for (const fault of ["outLen", "outFlags", "addr"] as const) {
      expect((await recvfrom(server, srv, 4, 0, { fault })).errno).toBe(EFAULT);
    }
    const peek = await recvfrom(server, srv, 4, NET_MSG_PEEK);
    expect([peek.read, dec.decode(peek.data), peek.outFlags]).toEqual([4, "abcd", NET_MSG_TRUNC]);
    expect(decodeWireSockAddr(peek.addr)).toEqual({
      domain: 1,
      address: "127.0.0.1",
      port: clientPort,
    });
    const both = await recvfrom(server, srv, 4, NET_MSG_PEEK | NET_MSG_TRUNC);
    expect([both.read, dec.decode(both.data), both.outFlags]).toEqual([8, "abcd", NET_MSG_TRUNC]);
    const trunc = await recvfrom(server, srv, 3, NET_MSG_TRUNC);
    expect([trunc.read, dec.decode(trunc.data), trunc.outFlags]).toEqual([8, "abc", NET_MSG_TRUNC]);
    // The truncated record is gone whole.
    expect((await recvfrom(server, srv, 64, NET_MSG_DONTWAIT)).errno).toBe(EAGAIN);

    expect(await sendto(client, cli, "xyz", v4(port))).toBe(3);
    const neither = await recvfrom(server, srv, 2);
    expect([neither.read, dec.decode(neither.data), neither.outFlags]).toEqual([
      2,
      "xy",
      NET_MSG_TRUNC,
    ]);
    expect(await sendto(client, cli, "fits", v4(port))).toBe(4);
    const fits = await recvfrom(server, srv, 64);
    expect([fits.read, fits.outFlags, fits.addrLen]).toEqual([4, 0, 7]);

    expect(await sendto(client, cli, "", v4(port))).toBe(0);
    expect(await sendto(client, cli, "after", v4(port))).toBe(5);
    const empty = await recvfrom(server, srv, 0);
    expect([empty.errno, empty.read, empty.outFlags]).toEqual([SUCCESS, 0, 0]);
    expect(dec.decode((await recvfrom(server, srv, 64, 0, { omitAddr: true })).data)).toBe("after");

    // A short address buffer is filled and the full length reported.
    expect(await sendto(client, cli, "s", v4(port))).toBe(1);
    const short = await recvfrom(server, srv, 8, 0, { addrBufLen: 3 });
    expect([short.addrLen, short.addr.byteLength]).toEqual([7, 3]);

    // Stream sockets keep their contract: MSG_TRUNC is refused, recvfrom names no source.
    const tcp = await server.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    expect((await recvfrom(server, tcp.fd, 4, NET_MSG_TRUNC)).errno).toBe(ENOTSUP);
  } finally {
    await h.dispose();
  }
});

test("raw sendto: connected peers, EDESTADDRREQ, AF_UNSPEC, ECONNREFUSED and EMSGSIZE", async () => {
  const h = await createNetHarness();
  try {
    const rig = await h.spawnWorker();
    const a = await udpSocket(rig);
    const b = await udpSocket(rig);
    const portA = await boundPort(rig, a, v4(0));
    expect(await sendto(rig, b, "no peer")).toBe(-EDESTADDRREQ);
    expect(
      (await rig.call<{ errno: number }>({ op: "connect", fd: b, addr: v4(portA) })).errno,
    ).toBe(SUCCESS);
    expect(await sendto(rig, b, "to a")).toBe(4);
    const send = await rig.call<{ errno: number; written: number }>({
      op: "send",
      fd: b,
      data: enc.encode("send"),
      flags: 0,
    });
    expect(send.written).toBe(4);
    expect(dec.decode((await recvfrom(rig, a, 64)).data)).toBe("to a");
    expect(dec.decode((await recvfrom(rig, a, 64)).data)).toBe("send");

    // A 64 KiB + 1 datagram is too large before anything is sent.
    const huge = await rig.call<{ errno: number }>({
      op: "sendto",
      fd: b,
      data: new Uint8Array(65_537),
      flags: 0,
    });
    expect(huge.errno).toBe(EMSGSIZE);
    expect((await recvfrom(rig, a, 64, NET_MSG_DONTWAIT)).errno).toBe(EAGAIN);

    expect((await rig.call<{ errno: number }>({ op: "close", fd: a })).errno).toBe(SUCCESS);
    expect(await sendto(rig, b, "refused")).toBe(7);
    expect((await recvfrom(rig, b, 64)).errno).toBe(ECONNREFUSED);
    expect(await sendto(rig, b, "refused again")).toBe(13);
    const soError = await rig.call<{ errno: number; value: Uint8Array }>({
      op: "getsockopt",
      fd: b,
      level: NET_SOL_SOCKET,
      optname: NET_SO_ERROR,
      bufLen: 4,
    });
    expect(new DataView(soError.value.buffer).getInt32(0, true)).toBe(ECONNREFUSED);

    const unspec = Uint8Array.of(NET_DOMAIN_UNSPEC);
    expect((await rig.call<{ errno: number }>({ op: "connect", fd: b, addr: unspec })).errno).toBe(
      SUCCESS,
    );
    expect(await sendto(rig, b, "x")).toBe(-EDESTADDRREQ);
    const stream = await rig.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    expect(
      (await rig.call<{ errno: number }>({ op: "connect", fd: stream.fd, addr: unspec })).errno,
    ).toBe(EAFNOSUPPORT);
  } finally {
    await h.dispose();
  }
});

test("Preview 1 sock_recv, sock_send, fd_read, fd_write and poll on a datagram socket", async () => {
  const h = await createNetHarness();
  try {
    const rig = await h.spawnWorker();
    const srv = await udpSocket(rig, NET_DOMAIN_INET6, NET_SOCK_NONBLOCK);
    const port = await boundPort(rig, srv, v6("::", 0));
    const cli = await udpSocket(rig);
    expect(
      (await rig.call<{ errno: number }>({ op: "connect", fd: cli, addr: v4(port) })).errno,
    ).toBe(SUCCESS);
    const idle = await rig.call<{ errno: number }>({ op: "wasiRead", fd: srv, len: 16 });
    expect(idle.errno).toBe(EAGAIN);

    const write = await rig.call<{ errno: number; written: number }>({
      op: "wasiWrite",
      fd: cli,
      data: enc.encode("one record"),
    });
    expect(write.written).toBe(10);
    const sent = await rig.call<{ errno: number; written: number }>({
      op: "wasiSockSend",
      fd: cli,
      data: enc.encode("second"),
    });
    expect(sent.written).toBe(6);
    const polled = await rig.call<{ errno: number; nevents: number }>({
      op: "wasiPollOneoff",
      fd: srv,
      eventType: 1,
      timeoutNs: "1000000000",
    });
    expect(polled.errno).toBe(SUCCESS);

    type SockRecv = { errno: number; read: number; roflags: number; data: Uint8Array };
    const peeked = await rig.call<SockRecv>({
      op: "wasiSockRecv",
      fd: srv,
      len: 3,
      flags: Riflags.RECV_PEEK,
    });
    expect([dec.decode(peeked.data), peeked.roflags]).toEqual(["one", Roflags.RECV_DATA_TRUNCATED]);
    const taken = await rig.call<SockRecv>({ op: "wasiSockRecv", fd: srv, len: 64, flags: 0 });
    expect([dec.decode(taken.data), taken.roflags]).toEqual(["one record", Roflags.NONE]);
    const read = await rig.call<{ errno: number; data: Uint8Array }>({
      op: "wasiRead",
      fd: srv,
      len: 3,
    });
    expect(dec.decode(read.data)).toBe("sec");
    expect((await rig.call<{ errno: number }>({ op: "wasiRead", fd: srv, len: 16 })).errno).toBe(
      EAGAIN,
    );
  } finally {
    await h.dispose();
  }
});

test("a handled signal interrupts a parked zero-capacity datagram receive with EINTR", async () => {
  const h = await createNetHarness();
  try {
    const rig = await h.spawnWorker({ withSignals: true });
    const signals = rig.signals!.transport;
    setSignalDisposition(signals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);
    const fd = await udpSocket(rig);
    const port = await boundPort(rig, fd, v4(0));
    const parked = rig.call<{ errno: number }>({ op: "recv", fd, len: 0, flags: 0 });
    await Bun.sleep(25);
    requestSignal(signals, Signal.SIGUSR1);
    const hung = Symbol("hung");
    const outcome = await Promise.race([parked, Bun.sleep(10_000).then(() => hung)]);
    if (outcome === hung) {
      // Release the parked call so teardown does not wait on it, then fail.
      const sender = await h.spawnWorker();
      await sendto(sender, await udpSocket(sender), "wake", v4(port));
      await parked;
    }
    expect(outcome).toMatchObject({ errno: EINTR });
  } finally {
    await h.dispose();
  }
}, 30_000);

test("a datagram socket adopted by another worker shares its port and queue", async () => {
  const h = await createNetHarness();
  try {
    const parent = await h.spawnWorker();
    const srv = await udpSocket(parent);
    const port = await boundPort(parent, srv, v4(0));
    const kernel = await parent.call<{ kernelFd: number; slotIncarnation: number }>({
      op: "kernelFdOf",
      fd: srv,
    });
    const child = await h.spawnWorker({ siblingOf: parent.identity });
    const adopted = await child.call<{ fd: number }>({
      op: "adoptSocket",
      kernelFd: kernel.kernelFd,
      slotIncarnation: kernel.slotIncarnation,
    });
    // WASI reports SOCKET_DGRAM from the socket itself, on the owner's and the inherited fd.
    for (const [rig, fd] of [
      [parent, srv],
      [child, adopted.fd],
    ] as const) {
      const stat = await rig.call<{ errno: number; filetype: number }>({ op: "wasiFdstatGet", fd });
      expect(stat).toMatchObject({ errno: SUCCESS, filetype: FT_SOCKET_DGRAM });
    }
    const stream = await parent.call<{ fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM,
      protocol: NetProtocol.TCP,
    });
    const streamStat = await parent.call<{ filetype: number }>({
      op: "wasiFdstatGet",
      fd: stream.fd,
    });
    expect(streamStat.filetype).toBe(FT_SOCKET);
    const sender = await udpSocket(child);
    expect(await sendto(child, sender, "inherited", v4(port))).toBe(9);
    expect(dec.decode((await recvfrom(child, adopted.fd, 64)).data)).toBe("inherited");
    // Both descriptors name one socket: a record queued through one is taken through the other.
    expect(await sendto(child, sender, "shared", v4(port))).toBe(6);
    expect(dec.decode((await recvfrom(parent, srv, 64)).data)).toBe("shared");
  } finally {
    await h.dispose();
  }
});

test("a guest exchanges UDP datagrams over runtime_net in a real runtime", async () => {
  const runtime = createRuntime();
  try {
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "udp-loopback",
        programs: [{ path: "/usr/bin/net-udp", source: async () => buildNetUdpLoopbackWasm() }],
      }),
    ]);
    const result = await runtime.run("/usr/bin/net-udp", []);
    expect(result.exit).toEqual({ kind: "exited", code: 0, status: 0 });
    expect(dec.decode(result.stdout.bytes)).toBe("udp-loopback-ok");
  } finally {
    await runtime.dispose();
  }
}, 60_000);

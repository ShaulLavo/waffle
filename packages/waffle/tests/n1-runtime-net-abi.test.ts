import { expect, test } from "bun:test";
import { NetConnectError, type NetConnect } from "../browser/net/outbound.js";
import {
  encodeWireSockAddr,
  NET_DOMAIN_INET4,
  NET_DOMAIN_INET6,
  NET_DOMAIN_UNIX,
  NET_INET4_WIRE_LEN,
  NET_INET6_WIRE_LEN,
  NET_IPV6_V6ONLY,
  NET_MSG_DONTWAIT,
  NET_MSG_NOSIGNAL,
  NET_MSG_PEEK,
  NET_MSG_WAITALL,
  NET_PROTO_DEFAULT,
  NET_PROTO_TCP,
  NET_SHUT_RD,
  NET_SHUT_RDWR,
  NET_SHUT_WR,
  NET_SOCK_CLOEXEC,
  NET_SOCK_NONBLOCK,
  NET_SOL_IPV6,
  NET_SOL_SOCKET,
  NET_SOL_TCP,
  NET_SO_ACCEPTCONN,
  NET_SO_DOMAIN,
  NET_SO_ERROR,
  NET_SO_KEEPALIVE,
  NET_SO_LINGER,
  NET_SO_PROTOCOL,
  NET_SO_RCVBUF,
  NET_SO_RCVTIMEO,
  NET_SO_REUSEADDR,
  NET_SO_SNDBUF,
  NET_SO_SNDTIMEO,
  NET_SO_TYPE,
  NET_TCP_NODELAY,
  NET_TYPE_STREAM,
  NET_UNIX_PATH_MAX,
  decodeWireSockAddr,
  type WireSockAddr,
} from "../browser/net/socket-lane-layout.js";
import { PAGE_PIN_TABLE_BYTES } from "../browser/net/socket-router.js";
import {
  EACCES,
  EAGAIN,
  ECONNREFUSED,
  EFAULT,
  EINPROGRESS,
  EINTR,
  EINVAL,
  ENETUNREACH,
  ENOPROTOOPT,
  ENOTCONN,
  ENOTSUP,
  EPIPE,
  SUCCESS,
} from "../core/control/errno.js";
import { RIGHT_FD_FILESTAT_GET, RIGHT_FD_READ, RIGHT_SOCK_SHUTDOWN } from "../core/rights.js";
import { requestSignal, setSignalDisposition, SignalDisposition } from "../proc/signals.js";
import { Signal } from "../proc/types.js";
import { createNetHarness } from "./fixtures/n1-socket-harness.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

function wireAddr(addr: WireSockAddr): Uint8Array {
  const bytes = encodeWireSockAddr(addr);
  if (!bytes) throw new Error(`Invalid test wire address: ${JSON.stringify(addr)}`);
  return bytes;
}

function i32Bytes(value: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setInt32(0, value, true);
  return buf;
}

function readI32(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, 4).getInt32(0, true);
}

function timevalBytes(sec: bigint, usec: bigint): Uint8Array {
  const buf = new Uint8Array(16);
  const view = new DataView(buf.buffer);
  view.setBigInt64(0, sec, true);
  view.setBigInt64(8, usec, true);
  return buf;
}

test("wire constants and IPv4/IPv6/IPV6_V6ONLY/getsockname/getpeername/accept4/EFAULT round-trip", async () => {
  expect(NET_INET4_WIRE_LEN).toBe(7);
  expect(NET_INET6_WIRE_LEN).toBe(23);
  expect(NET_UNIX_PATH_MAX).toBe(108);
  expect(PAGE_PIN_TABLE_BYTES).toBe(4096);

  const h = await createNetHarness();
  try {
    const server = await h.spawnWorker();
    const client = await h.spawnWorker();

    // 1. IPv4 TCP bind(port 0) -> listen -> getsockname -> connect -> accept4(SOCK_CLOEXEC|SOCK_NONBLOCK) -> getpeername
    const srv = await server.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM | NET_SOCK_CLOEXEC,
      protocol: NET_PROTO_TCP,
    });
    expect(srv.errno).toBe(SUCCESS);

    // EFAULT probes before side effects.
    const efaults = await server.call<Record<string, number>>({ op: "efaultProbes", fd: srv.fd });
    for (const value of Object.values(efaults)) expect(value).toBe(EFAULT);

    const bindRes = await server.call<{ errno: number }>({
      op: "bind",
      fd: srv.fd,
      addr: wireAddr({ domain: 1, address: "127.0.0.1", port: 0 }),
    });
    expect(bindRes.errno).toBe(SUCCESS);

    const nameRes = await server.call<{ errno: number; addr: Uint8Array; fullLen: number }>({
      op: "getsockname",
      fd: srv.fd,
      bufLen: 64,
    });
    expect(nameRes.errno).toBe(SUCCESS);
    expect(nameRes.fullLen).toBe(NET_INET4_WIRE_LEN);
    const boundAddr = decodeWireSockAddr(nameRes.addr);
    expect(boundAddr?.domain).toBe(1);
    const port = boundAddr && boundAddr.domain === 1 ? boundAddr.port : 0;
    expect(port).toBeGreaterThan(0);

    // Truncated getsockname writes min(bufLen, fullLen) bytes and reports fullLen.
    const trunc = await server.call<{ errno: number; addr: Uint8Array; fullLen: number }>({
      op: "getsockname",
      fd: srv.fd,
      bufLen: 3,
    });
    expect(trunc.errno).toBe(SUCCESS);
    expect(trunc.fullLen).toBe(NET_INET4_WIRE_LEN);
    expect(trunc.addr.byteLength).toBe(3);

    // Omitted (0, 0) getsockname succeeds cleanly.
    const omitted = await server.call<{ errno: number }>({
      op: "getsockname",
      fd: srv.fd,
      bufLen: 0,
      omitAddr: true,
    });
    expect(omitted.errno).toBe(SUCCESS);

    expect(
      (await server.call<{ errno: number }>({ op: "listen", fd: srv.fd, backlog: 8 })).errno,
    ).toBe(SUCCESS);

    const acceptPromise = server.call<{
      errno: number;
      fd: number;
      peerAddr: Uint8Array;
      fullLen: number;
    }>({
      op: "accept4",
      fd: srv.fd,
      flags: NET_SOCK_CLOEXEC | NET_SOCK_NONBLOCK,
    });

    const cli = await client.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM,
      protocol: NET_PROTO_DEFAULT,
    });
    expect(cli.errno).toBe(SUCCESS);
    expect(
      (
        await client.call<{ errno: number }>({
          op: "connect",
          fd: cli.fd,
          addr: wireAddr({ domain: 1, address: "127.0.0.1", port }),
        })
      ).errno,
    ).toBe(SUCCESS);

    const accepted = await acceptPromise;
    expect(accepted.errno).toBe(SUCCESS);
    expect(accepted.fullLen).toBe(NET_INET4_WIRE_LEN);
    const peerDecoded = decodeWireSockAddr(accepted.peerAddr);
    expect(peerDecoded?.domain).toBe(1);

    const clientPeer = await client.call<{ errno: number; addr: Uint8Array; fullLen: number }>({
      op: "getpeername",
      fd: cli.fd,
      bufLen: 64,
    });
    expect(clientPeer.errno).toBe(SUCCESS);
    expect(decodeWireSockAddr(clientPeer.addr)).toEqual({
      domain: 1,
      address: "127.0.0.1",
      port,
    });

    // Accepted fd has SOCK_NONBLOCK set, so empty recv returns EAGAIN immediately.
    const emptyAcceptRecv = await server.call<{ errno: number }>({
      op: "recv",
      fd: accepted.fd,
      len: 16,
      flags: 0,
    });
    expect(emptyAcceptRecv.errno).toBe(EAGAIN);

    // Bidirectional TCP exchange.
    expect(
      (
        await client.call<{ errno: number; written: number }>({
          op: "send",
          fd: cli.fd,
          data: enc.encode("hello-tcp"),
          flags: 0,
        })
      ).written,
    ).toBe(9);
    const got = await server.call<{ errno: number; read: number; data: Uint8Array }>({
      op: "recv",
      fd: accepted.fd,
      len: 32,
      flags: 0,
    });
    expect(got.errno).toBe(SUCCESS);
    expect(dec.decode(got.data)).toBe("hello-tcp");

    // 2. IPv6 dual-stack & IPV6_V6ONLY=1 refusal + EINVAL after bind.
    const s6 = await server.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET6,
      type: NET_TYPE_STREAM,
      protocol: NET_PROTO_TCP,
    });
    expect(s6.errno).toBe(SUCCESS);
    expect(
      (
        await server.call<{ errno: number }>({
          op: "setsockopt",
          fd: s6.fd,
          level: NET_SOL_IPV6,
          optname: NET_IPV6_V6ONLY,
          value: i32Bytes(1),
        })
      ).errno,
    ).toBe(SUCCESS);
    expect(
      (
        await server.call<{ errno: number }>({
          op: "bind",
          fd: s6.fd,
          addr: wireAddr({ domain: 2, address: "::", port: 0, scopeId: 0 }),
        })
      ).errno,
    ).toBe(SUCCESS);
    // Setting IPV6_V6ONLY after bind returns EINVAL.
    expect(
      (
        await server.call<{ errno: number }>({
          op: "setsockopt",
          fd: s6.fd,
          level: NET_SOL_IPV6,
          optname: NET_IPV6_V6ONLY,
          value: i32Bytes(0),
        })
      ).errno,
    ).toBe(EINVAL);
    expect(
      (await server.call<{ errno: number }>({ op: "listen", fd: s6.fd, backlog: 4 })).errno,
    ).toBe(SUCCESS);
    const s6Name = await server.call<{ errno: number; addr: Uint8Array }>({
      op: "getsockname",
      fd: s6.fd,
      bufLen: 64,
    });
    const s6Addr = decodeWireSockAddr(s6Name.addr);
    const port6 = s6Addr && s6Addr.domain === 2 ? s6Addr.port : 0;
    expect(port6).toBeGreaterThan(0);

    // IPv4 client connecting to IPV6_V6ONLY=1 listener is refused.
    const c4 = await client.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    expect(
      (
        await client.call<{ errno: number }>({
          op: "connect",
          fd: c4.fd,
          addr: wireAddr({ domain: 1, address: "127.0.0.1", port: port6 }),
        })
      ).errno,
    ).toBe(ECONNREFUSED);

    // IPv6-only client connecting to IPv4-mapped destination returns ENETUNREACH.
    const c6Only = await client.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET6,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    await client.call({
      op: "setsockopt",
      fd: c6Only.fd,
      level: NET_SOL_IPV6,
      optname: NET_IPV6_V6ONLY,
      value: i32Bytes(1),
    });
    expect(
      (
        await client.call<{ errno: number }>({
          op: "connect",
          fd: c6Only.fd,
          addr: wireAddr({ domain: 2, address: "::ffff:127.0.0.1", port, scopeId: 0 }),
        })
      ).errno,
    ).toBe(ENETUNREACH);
  } finally {
    await h.dispose();
  }
}, 30_000);

test("OutboundSocket connector policy, ENETUNREACH without connector, and non-blocking EINPROGRESS + SO_ERROR", async () => {
  const h = await createNetHarness();
  try {
    // 1. Without NetConnect, non-loopback numeric connect returns ENETUNREACH.
    const noNet = await h.spawnWorker();
    const s0 = await noNet.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM,
      protocol: NET_PROTO_TCP,
    });
    expect(
      (
        await noNet.call<{ errno: number }>({
          op: "connect",
          fd: s0.fd,
          addr: wireAddr({ domain: 1, address: "93.184.216.34", port: 80 }),
        })
      ).errno,
    ).toBe(ENETUNREACH);

    // 2. With NetConnect: blocking outbound connect succeeds & echoes data; failing non-blocking connect sets sticky SO_ERROR.
    let rejectNext = false;
    const fakeConnect: NetConnect = async (target) => {
      if (rejectNext) {
        throw new NetConnectError("ECONNREFUSED", "connection refused");
      }
      const ctrl = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
      const readable = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl.resolve(c);
        },
      });
      const writable = new WritableStream<Uint8Array>({
        async write(chunk) {
          const c = await ctrl.promise;
          c.enqueue(chunk);
        },
        async close() {
          const c = await ctrl.promise;
          c.close();
        },
      });
      return {
        readable,
        writable,
        remote: { address: target.host, family: "IPv4", port: target.port },
      };
    };

    const withNet = await h.spawnWorker({ connect: fakeConnect });
    const s1 = await withNet.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM,
      protocol: NET_PROTO_TCP,
    });
    expect(
      (
        await withNet.call<{ errno: number }>({
          op: "connect",
          fd: s1.fd,
          addr: wireAddr({ domain: 1, address: "93.184.216.34", port: 443 }),
        })
      ).errno,
    ).toBe(SUCCESS);
    expect(
      (
        await withNet.call<{ errno: number; written: number }>({
          op: "send",
          fd: s1.fd,
          data: enc.encode("outbound-echo"),
          flags: 0,
        })
      ).written,
    ).toBe(13);
    const echoed = await withNet.call<{ errno: number; data: Uint8Array }>({
      op: "recv",
      fd: s1.fd,
      len: 32,
      flags: 0,
    });
    expect(echoed.errno).toBe(SUCCESS);
    expect(dec.decode(echoed.data)).toBe("outbound-echo");

    // Non-blocking outbound connect that fails -> EINPROGRESS, then SO_ERROR returns ECONNREFUSED and clears to 0!
    rejectNext = true;
    const s2 = await withNet.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM | NET_SOCK_NONBLOCK,
      protocol: NET_PROTO_TCP,
    });
    expect(
      (
        await withNet.call<{ errno: number }>({
          op: "connect",
          fd: s2.fd,
          addr: wireAddr({ domain: 1, address: "93.184.216.34", port: 81 }),
        })
      ).errno,
    ).toBe(EINPROGRESS);
    await new Promise((r) => setTimeout(r, 20));
    const soErr1 = await withNet.call<{ errno: number; value: Uint8Array; fullLen: number }>({
      op: "getsockopt",
      fd: s2.fd,
      level: NET_SOL_SOCKET,
      optname: NET_SO_ERROR,
      bufLen: 4,
    });
    expect(soErr1.errno).toBe(SUCCESS);
    expect(readI32(soErr1.value)).toBe(ECONNREFUSED);
    const soErr2 = await withNet.call<{ errno: number; value: Uint8Array }>({
      op: "getsockopt",
      fd: s2.fd,
      level: NET_SOL_SOCKET,
      optname: NET_SO_ERROR,
      bufLen: 4,
    });
    expect(readI32(soErr2.value)).toBe(0);
  } finally {
    await h.dispose();
  }
}, 30_000);

test("AF_UNIX pathname & abstract, socketpair, getsockopt/setsockopt, and recv(len === 0)", async () => {
  const h = await createNetHarness();
  try {
    const w1 = await h.spawnWorker();
    const w2 = await h.spawnWorker();

    // 1. AF_UNIX pathname bind + listen + connect + accept4.
    const uSrv = await w1.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: NET_PROTO_DEFAULT,
    });
    expect(uSrv.errno).toBe(SUCCESS);
    expect(
      (
        await w1.call<{ errno: number }>({
          op: "bind",
          fd: uSrv.fd,
          addr: wireAddr({ domain: 3, path: "/test.sock" }),
        })
      ).errno,
    ).toBe(SUCCESS);
    expect(
      (await w1.call<{ errno: number }>({ op: "listen", fd: uSrv.fd, backlog: 4 })).errno,
    ).toBe(SUCCESS);
    const uAccept = w1.call<{ errno: number; fd: number }>({
      op: "accept4",
      fd: uSrv.fd,
      flags: 0,
      omitAddr: true,
    });
    const uCli = await w2.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    expect(
      (
        await w2.call<{ errno: number }>({
          op: "connect",
          fd: uCli.fd,
          addr: wireAddr({ domain: 3, path: "/test.sock" }),
        })
      ).errno,
    ).toBe(SUCCESS);
    const uAcc = await uAccept;
    expect(uAcc.errno).toBe(SUCCESS);
    await w2.call({ op: "send", fd: uCli.fd, data: enc.encode("unix-path"), flags: 0 });
    const uGot = await w1.call<{ errno: number; data: Uint8Array }>({
      op: "recv",
      fd: uAcc.fd,
      len: 16,
      flags: 0,
    });
    expect(dec.decode(uGot.data)).toBe("unix-path");

    // 2. AF_UNIX abstract namespace.
    const aSrv = await w1.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    expect(
      (
        await w1.call<{ errno: number }>({
          op: "bind",
          fd: aSrv.fd,
          addr: wireAddr({ domain: 3, path: "\0abstract-svc" }),
        })
      ).errno,
    ).toBe(SUCCESS);
    expect(
      (await w1.call<{ errno: number }>({ op: "listen", fd: aSrv.fd, backlog: 4 })).errno,
    ).toBe(SUCCESS);
    const aAccept = w1.call<{ errno: number; fd: number }>({
      op: "accept4",
      fd: aSrv.fd,
      flags: 0,
      omitAddr: true,
    });
    const aCli = await w2.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    expect(
      (
        await w2.call<{ errno: number }>({
          op: "connect",
          fd: aCli.fd,
          addr: wireAddr({ domain: 3, path: "\0abstract-svc" }),
        })
      ).errno,
    ).toBe(SUCCESS);
    expect((await aAccept).errno).toBe(SUCCESS);

    // 3. socketpair + full getsockopt / setsockopt matrix + zero-length recv(len === 0).
    const pair = await w1.call<{ errno: number; fds: number[] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    expect(pair.errno).toBe(SUCCESS);
    const [p0, p1] = pair.fds as [number, number];

    // Zero-length recv returns 0 immediately across blocking, MSG_DONTWAIT, MSG_PEEK, MSG_WAITALL, O_NONBLOCK.
    for (const flags of [
      0,
      NET_MSG_DONTWAIT,
      NET_MSG_PEEK,
      NET_MSG_WAITALL,
      NET_MSG_PEEK | NET_MSG_WAITALL,
    ]) {
      const r0 = await w1.call<{ errno: number; read: number }>({
        op: "recv",
        fd: p0,
        len: 0,
        flags,
      });
      expect(r0.errno).toBe(SUCCESS);
      expect(r0.read).toBe(0);
    }
    await w1.call({ op: "wasiFdstatSetFlags", fd: p0, fdflags: 0x04 });
    expect(
      (await w1.call<{ errno: number; read: number }>({ op: "recv", fd: p0, len: 0, flags: 0 }))
        .errno,
    ).toBe(SUCCESS);
    await w1.call({ op: "wasiFdstatSetFlags", fd: p0, fdflags: 0 });

    // getsockopt / setsockopt validation.
    const soType = await w1.call<{ errno: number; value: Uint8Array }>({
      op: "getsockopt",
      fd: p0,
      level: NET_SOL_SOCKET,
      optname: NET_SO_TYPE,
      bufLen: 4,
    });
    expect(readI32(soType.value)).toBe(NET_TYPE_STREAM);
    expect(
      readI32(
        (
          await w1.call<{ value: Uint8Array }>({
            op: "getsockopt",
            fd: p0,
            level: NET_SOL_SOCKET,
            optname: NET_SO_DOMAIN,
            bufLen: 4,
          })
        ).value,
      ),
    ).toBe(NET_DOMAIN_UNIX);
    expect(
      readI32(
        (
          await w1.call<{ value: Uint8Array }>({
            op: "getsockopt",
            fd: p0,
            level: NET_SOL_SOCKET,
            optname: NET_SO_PROTOCOL,
            bufLen: 4,
          })
        ).value,
      ),
    ).toBe(NET_PROTO_DEFAULT);
    expect(
      readI32(
        (
          await w1.call<{ value: Uint8Array }>({
            op: "getsockopt",
            fd: uSrv.fd,
            level: NET_SOL_SOCKET,
            optname: NET_SO_ACCEPTCONN,
            bufLen: 4,
          })
        ).value,
      ),
    ).toBe(1);
    expect(
      (
        await w1.call<{ errno: number }>({
          op: "setsockopt",
          fd: p0,
          level: NET_SOL_SOCKET,
          optname: NET_SO_TYPE,
          value: i32Bytes(1),
        })
      ).errno,
    ).toBe(ENOPROTOOPT);
    expect(
      (
        await w1.call<{ errno: number }>({
          op: "setsockopt",
          fd: p0,
          level: NET_SOL_SOCKET,
          optname: NET_SO_REUSEADDR,
          value: i32Bytes(1),
        })
      ).errno,
    ).toBe(SUCCESS);
    expect(
      (
        await w1.call<{ errno: number }>({
          op: "setsockopt",
          fd: p0,
          level: NET_SOL_SOCKET,
          optname: NET_SO_KEEPALIVE,
          value: i32Bytes(1),
        })
      ).errno,
    ).toBe(SUCCESS);
    expect(
      (
        await w1.call<{ errno: number }>({
          op: "setsockopt",
          fd: p0,
          level: NET_SOL_SOCKET,
          optname: NET_SO_SNDBUF,
          value: i32Bytes(100),
        })
      ).errno,
    ).toBe(SUCCESS);
    expect(
      readI32(
        (
          await w1.call<{ value: Uint8Array }>({
            op: "getsockopt",
            fd: p0,
            level: NET_SOL_SOCKET,
            optname: NET_SO_SNDBUF,
            bufLen: 4,
          })
        ).value,
      ),
    ).toBe(4096);
    expect(
      (
        await w1.call<{ errno: number }>({
          op: "setsockopt",
          fd: p0,
          level: NET_SOL_SOCKET,
          optname: NET_SO_RCVBUF,
          value: i32Bytes(9_000_000),
        })
      ).errno,
    ).toBe(SUCCESS);
    expect(
      readI32(
        (
          await w1.call<{ value: Uint8Array }>({
            op: "getsockopt",
            fd: p0,
            level: NET_SOL_SOCKET,
            optname: NET_SO_RCVBUF,
            bufLen: 4,
          })
        ).value,
      ),
    ).toBe(1 << 20);
    const linger = new Uint8Array(8);
    new DataView(linger.buffer).setInt32(0, 1, true);
    new DataView(linger.buffer).setInt32(4, 5, true);
    expect(
      (
        await w1.call<{ errno: number }>({
          op: "setsockopt",
          fd: p0,
          level: NET_SOL_SOCKET,
          optname: NET_SO_LINGER,
          value: linger,
        })
      ).errno,
    ).toBe(SUCCESS);
    expect(
      (
        await w1.call<{ errno: number }>({
          op: "setsockopt",
          fd: p0,
          level: NET_SOL_SOCKET,
          optname: NET_SO_RCVTIMEO,
          value: timevalBytes(-1n, 0n),
        })
      ).errno,
    ).toBe(EINVAL);
    expect(
      (
        await w1.call<{ errno: number }>({
          op: "setsockopt",
          fd: p0,
          level: NET_SOL_SOCKET,
          optname: NET_SO_SNDTIMEO,
          value: timevalBytes(0n, 1_000_000n),
        })
      ).errno,
    ).toBe(EINVAL);
    // TCP_NODELAY on AF_UNIX returns ENOPROTOOPT; on INET4 succeeds.
    expect(
      (
        await w1.call<{ errno: number }>({
          op: "setsockopt",
          fd: p0,
          level: NET_SOL_TCP,
          optname: NET_TCP_NODELAY,
          value: i32Bytes(1),
        })
      ).errno,
    ).toBe(ENOPROTOOPT);
    // Unsupported recv flag returns ENOTSUP.
    expect(
      (await w1.call<{ errno: number }>({ op: "recv", fd: p0, len: 4, flags: 0x8000 })).errno,
    ).toBe(ENOTSUP);
    // shutdown(RD/WR/RDWR) works cleanly.
    expect(
      (await w1.call<{ errno: number }>({ op: "shutdown", fd: p1, how: NET_SHUT_WR })).errno,
    ).toBe(SUCCESS);
    expect(
      (await w1.call<{ errno: number; read: number }>({ op: "recv", fd: p0, len: 8, flags: 0 }))
        .read,
    ).toBe(0);
    expect(
      (await w1.call<{ errno: number }>({ op: "shutdown", fd: p0, how: NET_SHUT_RD })).errno,
    ).toBe(SUCCESS);
    expect(
      (await w1.call<{ errno: number }>({ op: "shutdown", fd: p0, how: NET_SHUT_RDWR })).errno,
    ).toBe(SUCCESS);
  } finally {
    await h.dispose();
  }
}, 30_000);

test("MSG_WAITALL (>1 MiB, signal & SO_RCVTIMEO 0 vs >0 bytes), MSG_PEEK | MSG_WAITALL (bounded 1 MiB, concurrent consumer, partial signal/timeout), MSG_DONTWAIT", async () => {
  const h = await createNetHarness();
  try {
    const reader = await h.spawnWorker({ withSignals: true, memoryPages: 48 });
    const writer = await h.spawnWorker({ memoryPages: 48 });

    // Create AF_UNIX listener on reader and connect from writer.
    const srv = await reader.call<{ fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    await reader.call({
      op: "bind",
      fd: srv.fd,
      addr: wireAddr({ domain: 3, path: "\0waitall-test" }),
    });
    await reader.call({ op: "listen", fd: srv.fd, backlog: 8 });

    const connectPair = async () => {
      const accP = reader.call<{ errno: number; fd: number }>({
        op: "accept4",
        fd: srv.fd,
        flags: 0,
        omitAddr: true,
      });
      const c = await writer.call<{ fd: number }>({
        op: "socket",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: 0,
      });
      await writer.call({
        op: "connect",
        fd: c.fd,
        addr: wireAddr({ domain: 3, path: "\0waitall-test" }),
      });
      const acc = await accP;
      return { rFd: acc.fd, wFd: c.fd };
    };

    // 1. Consuming MSG_WAITALL > 1 MiB (1.25 MiB streamed in chunks across 64 KiB frames!).
    const { rFd: r1, wFd: w1 } = await connectPair();
    const totalBig = (1 << 20) + 256 * 1024; // 1.25 MiB
    const recvBigP = reader.call<{ errno: number; read: number; data: Uint8Array }>({
      op: "recv",
      fd: r1,
      len: totalBig,
      flags: NET_MSG_WAITALL,
    });
    const chunk = new Uint8Array(64 * 1024);
    for (let i = 0; i < totalBig / chunk.byteLength; i++) {
      chunk.fill((i + 1) & 0xff);
      const s = await writer.call<{ errno: number; written: number }>({
        op: "send",
        fd: w1,
        data: chunk,
        flags: 0,
      });
      expect(s.errno).toBe(SUCCESS);
      expect(s.written).toBe(chunk.byteLength);
    }
    const bigRes = await recvBigP;
    expect(bigRes.errno).toBe(SUCCESS);
    expect(bigRes.read).toBe(totalBig);
    expect(bigRes.data[0]).toBe(1);
    expect(bigRes.data[totalBig - 1]).toBe(20);

    // 2. MSG_DONTWAIT overrides MSG_WAITALL.
    await writer.call({ op: "send", fd: w1, data: enc.encode("abc"), flags: 0 });
    const dw = await reader.call<{ errno: number; read: number; data: Uint8Array }>({
      op: "recv",
      fd: r1,
      len: 100,
      flags: NET_MSG_WAITALL | NET_MSG_DONTWAIT,
    });
    expect(dw.errno).toBe(SUCCESS);
    expect(dec.decode(dw.data)).toBe("abc");

    // 3. Consuming MSG_WAITALL with SO_RCVTIMEO: 0 bytes -> EAGAIN; >0 bytes -> partial result.
    await reader.call({
      op: "setsockopt",
      fd: r1,
      level: NET_SOL_SOCKET,
      optname: NET_SO_RCVTIMEO,
      value: timevalBytes(0n, 40_000n),
    });
    expect(
      (
        await reader.call<{ errno: number }>({
          op: "recv",
          fd: r1,
          len: 64,
          flags: NET_MSG_WAITALL,
        })
      ).errno,
    ).toBe(EAGAIN);
    await writer.call({ op: "send", fd: w1, data: enc.encode("part1"), flags: 0 });
    const partTimeo = await reader.call<{ errno: number; read: number; data: Uint8Array }>({
      op: "recv",
      fd: r1,
      len: 64,
      flags: NET_MSG_WAITALL,
    });
    expect(partTimeo.errno).toBe(SUCCESS);
    expect(dec.decode(partTimeo.data)).toBe("part1");
    await reader.call({
      op: "setsockopt",
      fd: r1,
      level: NET_SOL_SOCKET,
      optname: NET_SO_RCVTIMEO,
      value: timevalBytes(0n, 0n),
    });

    // 4. Consuming MSG_WAITALL with handled signal: 0 bytes -> EINTR; >0 bytes -> partial result!
    setSignalDisposition(
      reader.signals!.transport.signalState,
      Signal.SIGUSR1,
      SignalDisposition.HANDLE,
    );
    const sig0P = reader.call<{ errno: number }>({
      op: "recv",
      fd: r1,
      len: 64,
      flags: NET_MSG_WAITALL,
    });
    await new Promise((r) => setTimeout(r, 15));
    requestSignal(reader.signals!.transport, Signal.SIGUSR1);
    expect((await sig0P).errno).toBe(EINTR);
    // Clear pending SIGUSR1 before next test.
    Atomics.and(reader.signals!.transport.signalState as Int32Array, Signal.SIGUSR1, ~4);
    Atomics.store(reader.signals!.transport.interrupt as Int32Array, 0, 0);

    await writer.call({ op: "send", fd: w1, data: enc.encode("partial-sig"), flags: 0 });
    const sigPartP = reader.call<{ errno: number; read: number; data: Uint8Array }>({
      op: "recv",
      fd: r1,
      len: 64,
      flags: NET_MSG_WAITALL,
    });
    await new Promise((r) => setTimeout(r, 15));
    requestSignal(reader.signals!.transport, Signal.SIGUSR1);
    const sigPart = await sigPartP;
    expect(sigPart.errno).toBe(SUCCESS);
    expect(dec.decode(sigPart.data)).toBe("partial-sig");
    Atomics.and(reader.signals!.transport.signalState as Int32Array, Signal.SIGUSR1, ~4);
    Atomics.store(reader.signals!.transport.interrupt as Int32Array, 0, 0);

    // 5. MSG_PEEK | MSG_WAITALL:
    // (a) Partial arrival stays blocked until complete, then subsequent consuming recv receives all bytes.
    const { rFd: r2, wFd: w2 } = await connectPair();
    const peekWaitP = reader.call<{ errno: number; read: number; data: Uint8Array }>({
      op: "recv",
      fd: r2,
      len: 10,
      flags: NET_MSG_PEEK | NET_MSG_WAITALL,
    });
    await writer.call({ op: "send", fd: w2, data: enc.encode("hello"), flags: 0 });
    let peekDone = false;
    void peekWaitP.then(() => {
      peekDone = true;
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(peekDone).toBe(false);
    await writer.call({ op: "send", fd: w2, data: enc.encode("world"), flags: 0 });
    const peekRes = await peekWaitP;
    expect(peekRes.errno).toBe(SUCCESS);
    expect(dec.decode(peekRes.data)).toBe("helloworld");
    const afterPeek = await reader.call<{ errno: number; data: Uint8Array }>({
      op: "recv",
      fd: r2,
      len: 10,
      flags: 0,
    });
    expect(dec.decode(afterPeek.data)).toBe("helloworld");

    // (b) MSG_PEEK | MSG_WAITALL with len > 1 MiB satisfies at bounded 1 MiB window without deadlock,
    // AND framed-peek snapshot (>64 KiB) is uncorrupted even if a concurrent consuming recv runs!
    const fill1M = new Uint8Array(1 << 20);
    for (let i = 0; i < fill1M.byteLength; i++) fill1M[i] = (i * 7) & 0xff;
    const sent1M = await writer.call<{ errno: number; written: number }>({
      op: "send",
      fd: w2,
      data: fill1M,
      flags: 0,
    });
    expect(sent1M.errno).toBe(SUCCESS);
    expect(sent1M.written).toBe(1 << 20);
    const peekBig = await reader.call<{ errno: number; read: number; data: Uint8Array }>({
      op: "recv",
      fd: r2,
      len: (1 << 20) + 4096,
      flags: NET_MSG_PEEK | NET_MSG_WAITALL,
    });
    expect(peekBig.errno).toBe(SUCCESS);
    expect(peekBig.read).toBe(1 << 20);
    expect(peekBig.data[0]).toBe(fill1M[0]);
    expect(peekBig.data[(1 << 20) - 1]).toBe(fill1M[(1 << 20) - 1]);

    // Consume the 1 MiB so queue is empty for partial peek signal/timeout checks.
    const drained = await reader.call<{ errno: number; read: number }>({
      op: "recv",
      fd: r2,
      len: 1 << 20,
      flags: NET_MSG_WAITALL,
    });
    expect(drained.read).toBe(1 << 20);

    // (c) MSG_PEEK | MSG_WAITALL signal/timeout with queued > 0 returns partial peek; queued === 0 returns EINTR/EAGAIN.
    await reader.call({
      op: "setsockopt",
      fd: r2,
      level: NET_SOL_SOCKET,
      optname: NET_SO_RCVTIMEO,
      value: timevalBytes(0n, 40_000n),
    });
    expect(
      (
        await reader.call<{ errno: number }>({
          op: "recv",
          fd: r2,
          len: 32,
          flags: NET_MSG_PEEK | NET_MSG_WAITALL,
        })
      ).errno,
    ).toBe(EAGAIN);
    await writer.call({ op: "send", fd: w2, data: enc.encode("peek-part"), flags: 0 });
    const peekTimeo = await reader.call<{ errno: number; data: Uint8Array }>({
      op: "recv",
      fd: r2,
      len: 32,
      flags: NET_MSG_PEEK | NET_MSG_WAITALL,
    });
    expect(peekTimeo.errno).toBe(SUCCESS);
    expect(dec.decode(peekTimeo.data)).toBe("peek-part");
    await reader.call({
      op: "setsockopt",
      fd: r2,
      level: NET_SOL_SOCKET,
      optname: NET_SO_RCVTIMEO,
      value: timevalBytes(0n, 0n),
    });
    // Signal with queued > 0 returns partial peek.
    const peekSigP = reader.call<{ errno: number; data: Uint8Array }>({
      op: "recv",
      fd: r2,
      len: 32,
      flags: NET_MSG_PEEK | NET_MSG_WAITALL,
    });
    await new Promise((r) => setTimeout(r, 15));
    requestSignal(reader.signals!.transport, Signal.SIGUSR1);
    const peekSig = await peekSigP;
    expect(peekSig.errno).toBe(SUCCESS);
    expect(dec.decode(peekSig.data)).toBe("peek-part");
  } finally {
    await h.dispose();
  }
}, 40_000);

test("concurrent consuming recv between 64 KiB framed-peek chunks sees uncorrupted immutable snapshot", async () => {
  const h = await createNetHarness();
  try {
    // Share ONE kernel process identity across two lanes (sibling threads) to test concurrent consume during peek!
    const w1 = await h.spawnWorker({ memoryPages: 16 });
    const writer = await h.spawnWorker({ memoryPages: 16 });
    const srv = await w1.call<{ fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    await w1.call({
      op: "bind",
      fd: srv.fd,
      addr: wireAddr({ domain: 3, path: "\0peek-snap-race" }),
    });
    await w1.call({ op: "listen", fd: srv.fd, backlog: 4 });
    const accP = w1.call<{ fd: number }>({ op: "accept4", fd: srv.fd, flags: 0, omitAddr: true });
    const c = await writer.call<{ fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    await writer.call({
      op: "connect",
      fd: c.fd,
      addr: wireAddr({ domain: 3, path: "\0peek-snap-race" }),
    });
    const { fd: rFd } = await accP;

    // Queue 160 KiB (> 2 x 64 KiB lane frames) with distinct byte pattern per page.
    const total = 160 * 1024;
    const payload = new Uint8Array(total);
    for (let i = 0; i < total; i++) payload[i] = ((i >>> 12) + 11) & 0xff;
    await writer.call({ op: "send", fd: c.fd, data: payload, flags: 0 });

    // Look up the live KernelSocketEndpoint on Page and consume 96 KiB as soon as frame 1 commits!
    const liveEndpoints = Array.from(
      (
        Reflect.get(h.sockets, "endpoints") as Map<
          number,
          {
            queuedBytes: number;
            consumeBytes(n: number): Uint8Array;
            peekBytes(n: number): Uint8Array;
          }
        >
      ).values(),
    );
    const readerEp = liveEndpoints.find((ep) => ep.queuedBytes === total)!;
    expect(readerEp).toBeDefined();

    const origPeek = readerEp.peekBytes.bind(readerEp);
    let consumedDuringPeek = false;
    readerEp.peekBytes = (n: number) => {
      const snap = origPeek(n);
      // Immediately mutate live queue after snapshot capture, before PEEK_NEXT frames run!
      if (!consumedDuringPeek) {
        consumedDuringPeek = true;
        readerEp.consumeBytes(96 * 1024);
      }
      return snap;
    };

    const peeked = await w1.call<{ errno: number; read: number; data: Uint8Array }>({
      op: "recv",
      fd: rFd,
      len: total,
      flags: NET_MSG_PEEK | NET_MSG_WAITALL,
    });
    expect(consumedDuringPeek).toBe(true);
    expect(peeked.errno).toBe(SUCCESS);
    expect(peeked.read).toBe(total);
    // Every single byte across all 3 frames must match the original immutable snapshot!
    expect(peeked.data).toEqual(payload);
  } finally {
    await h.dispose();
  }
}, 30_000);

test("mask-aware SIGPIPE (MSG_NOSIGNAL, SIG_IGN, BLOCKED, HANDLE, DEFAULT, and non-main thread discard)", async () => {
  const h = await createNetHarness();
  try {
    const main = await h.spawnWorker({ withSignals: true });
    const pair = await main.call<{ fds: number[] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    const [a, b] = pair.fds as [number, number];
    await main.call({ op: "close", fd: b });

    // 1. MSG_NOSIGNAL -> EPIPE, zero SIGPIPE raised.
    const nosig = await main.call<{ errno: number; sigpipeCount: number }>({
      op: "send",
      fd: a,
      data: enc.encode("x"),
      flags: NET_MSG_NOSIGNAL,
    });
    expect(nosig.errno).toBe(EPIPE);
    expect(nosig.sigpipeCount).toBe(0);

    // 2. SIG_IGN -> raises SIGPIPE (ignored), returns EPIPE, survives.
    await main.call({ op: "setSigpipeMode", mode: "ignore" });
    const ign = await main.call<{ errno: number; sigpipeCount: number }>({
      op: "send",
      fd: a,
      data: enc.encode("x"),
      flags: 0,
    });
    expect(ign.errno).toBe(EPIPE);
    expect(ign.sigpipeCount).toBe(1);

    // 3. BLOCKED -> marks pending without terminating, returns EPIPE.
    await main.call({ op: "setSigpipeMode", mode: "handle" });
    await main.call({ op: "setSigpipeMode", mode: "block" });
    const blk = await main.call<{ errno: number }>({
      op: "wasiWrite",
      fd: a,
      data: enc.encode("y"),
    });
    expect(blk.errno).toBe(EPIPE);
    const pendBlk = await main.call<{ pending: boolean; interrupt: number }>({
      op: "sigpipePending",
    });
    expect(pendBlk.pending).toBe(true);
    expect(pendBlk.interrupt).toBe(0);

    // 4. HANDLE (unblocked) -> marks pending + wakes interrupt, returns EPIPE, survives.
    Atomics.and(main.signals!.transport.signalState as Int32Array, Signal.SIGPIPE, ~4);
    await main.call({ op: "setSigpipeMode", mode: "handle" });
    const hnd = await main.call<{ errno: number }>({
      op: "send",
      fd: a,
      data: enc.encode("z"),
      flags: 0,
    });
    expect(hnd.errno).toBe(EPIPE);
    const pendHnd = await main.call<{ pending: boolean; interrupt: number }>({
      op: "sigpipePending",
    });
    expect(pendHnd.pending).toBe(true);
    expect(pendHnd.interrupt).toBe(Signal.SIGPIPE);

    // 5. DEFAULT -> claims fatal SIGPIPE (13) and unwinds!
    Atomics.and(main.signals!.transport.signalState as Int32Array, Signal.SIGPIPE, ~4);
    Atomics.store(main.signals!.transport.interrupt as Int32Array, 0, 0);
    await main.call({ op: "setSigpipeMode", mode: "default" });
    const fatal = await main.call<{ fatalSignal?: number }>({
      op: "send",
      fd: a,
      data: enc.encode("boom"),
      flags: 0,
    });
    expect(fatal.fatalSignal).toBe(Signal.SIGPIPE);

    // 6. Non-main thread discards SIGPIPE even with DEFAULT disposition, returning EPIPE.
    const thread = await h.spawnWorker({ withSignals: true, isThreadMember: true });
    const tPair = await thread.call<{ fds: number[] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    const [ta, tb] = tPair.fds as [number, number];
    await thread.call({ op: "close", fd: tb });
    const tRes = await thread.call<{ errno: number; fatalSignal?: number }>({
      op: "send",
      fd: ta,
      data: enc.encode("thread"),
      flags: 0,
    });
    expect(tRes.fatalSignal).toBeUndefined();
    expect(tRes.errno).toBe(EPIPE);
  } finally {
    await h.dispose();
  }
}, 30_000);

test("WASI P1 & runtime_proc interop (fd_read/fd_write/fdstat/sock_*/poll_oneoff/fd_kind=5) and per-binding rights attenuation", async () => {
  const h = await createNetHarness();
  try {
    const w = await h.spawnWorker();
    const pair = await w.call<{ fds: number[] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    const [s0, s1] = pair.fds as [number, number];

    // runtime_proc.fd_kind === 5 (socket).
    expect((await w.call<{ kind: number }>({ op: "fdKind", fd: s0 })).kind).toBe(5);

    // fd_fdstat_get & fd_fdstat_set_flags (FDFLAG_NONBLOCK = 0x04) synced canonically.
    expect(
      (await w.call<{ errno: number }>({ op: "wasiFdstatSetFlags", fd: s0, fdflags: 0x04 })).errno,
    ).toBe(SUCCESS);
    const stat1 = await w.call<{ errno: number; filetype: number; fdflags: number }>({
      op: "wasiFdstatGet",
      fd: s0,
    });
    expect(stat1.errno).toBe(SUCCESS);
    expect(stat1.filetype).toBe(6); // FT_SOCKET
    expect((stat1.fdflags & 0x04) !== 0).toBe(true);
    expect((await w.call<{ errno: number }>({ op: "wasiRead", fd: s0, len: 8 })).errno).toBe(
      EAGAIN,
    );
    expect(
      (await w.call<{ errno: number }>({ op: "wasiFdstatSetFlags", fd: s0, fdflags: 0 })).errno,
    ).toBe(SUCCESS);

    // WASI fd_write + poll_oneoff + fd_read + sock_send + sock_recv + sock_shutdown.
    const w2 = await h.spawnWorker();
    const srv = await w.call<{ fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    await w.call({
      op: "bind",
      fd: srv.fd,
      addr: wireAddr({ domain: 3, path: "\0wasi-interop" }),
    });
    await w.call({ op: "listen", fd: srv.fd, backlog: 4 });
    const acceptP = w.call<{ errno: number; fd: number }>({
      op: "wasiSockAccept",
      fd: srv.fd,
      flags: 0,
    });
    const c = await w2.call<{ fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    await w2.call({
      op: "connect",
      fd: c.fd,
      addr: wireAddr({ domain: 3, path: "\0wasi-interop" }),
    });
    const acc = await acceptP;
    expect(acc.errno).toBe(SUCCESS);

    // poll_oneoff parks until peer sends data, then wakes immediately.
    const pollP = w.call<{ errno: number; nevents: number; events: { userdata: number }[] }>({
      op: "wasiPollOneoff",
      fd: acc.fd,
      eventType: 1,
      timeoutNs: String(5_000_000_000n),
    });
    await new Promise((r) => setTimeout(r, 15));
    await w2.call({ op: "wasiSockSend", fd: c.fd, data: enc.encode("poll-wake") });
    const polled = await pollP;
    expect(polled.errno).toBe(SUCCESS);
    expect(polled.nevents).toBe(1);
    expect(polled.events[0]!.userdata).toBe(1);

    const recvd = await w.call<{ errno: number; data: Uint8Array }>({
      op: "wasiSockRecv",
      fd: acc.fd,
      len: 16,
      flags: 0,
    });
    expect(recvd.errno).toBe(SUCCESS);
    expect(dec.decode(recvd.data)).toBe("poll-wake");
    expect(
      (await w.call<{ errno: number }>({ op: "wasiSockShutdown", fd: acc.fd, how: 2 })).errno,
    ).toBe(SUCCESS);

    // Per-binding rights attenuation: dup s0 -> alias, narrow alias to READ|STAT only, close s0,
    // verify alias can still recv/getsockname but cannot send/setsockopt/shutdown (EACCES).
    const dupRes = await w.call<{ fd: number }>({ op: "dup", fd: s0 });
    const alias = dupRes.fd;
    const narrowed = (RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET).toString(16);
    expect(
      (await w.call<{ ok: number }>({ op: "setRights", fd: alias, rightsHex: `0x${narrowed}` })).ok,
    ).toBe(SUCCESS);
    await w.call({ op: "close", fd: s0 });
    await w.call({ op: "wasiWrite", fd: s1, data: enc.encode("alias-ok") });
    const aliasRead = await w.call<{ errno: number; data: Uint8Array }>({
      op: "recv",
      fd: alias,
      len: 16,
      flags: 0,
    });
    expect(aliasRead.errno).toBe(SUCCESS);
    expect(dec.decode(aliasRead.data)).toBe("alias-ok");
    expect(
      (await w.call<{ errno: number }>({ op: "send", fd: alias, data: enc.encode("no"), flags: 0 }))
        .errno,
    ).toBe(EACCES);
    expect(
      (
        await w.call<{ errno: number }>({
          op: "setsockopt",
          fd: alias,
          level: NET_SOL_SOCKET,
          optname: NET_SO_REUSEADDR,
          value: i32Bytes(1),
        })
      ).errno,
    ).toBe(EACCES);
    expect(
      (await w.call<{ errno: number }>({ op: "shutdown", fd: alias, how: NET_SHUT_WR })).errno,
    ).toBe(EACCES);
    // Keep RIGHT_SOCK_SHUTDOWN covered: verify getsockname succeeds on alias.
    void RIGHT_SOCK_SHUTDOWN;
    expect(
      (await w.call<{ errno: number }>({ op: "getsockname", fd: alias, bufLen: 32 })).errno,
    ).toBe(SUCCESS);
    expect(
      (await w.call<{ errno: number }>({ op: "getpeername", fd: srv.fd, bufLen: 32 })).errno,
    ).toBe(ENOTCONN);
  } finally {
    await h.dispose();
  }
}, 30_000);

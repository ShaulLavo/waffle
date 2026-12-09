import { expect, test } from "bun:test";
import { EBADF, SUCCESS } from "../core/control/errno.js";
import { NetProtocol, NetType } from "../browser/net/endpoints.js";
import {
  NET_DOMAIN_INET4,
  NET_DOMAIN_UNIX,
  NET_PROTO_DEFAULT,
  NET_SOL_SOCKET,
  NET_SO_TYPE,
  NET_TYPE_STREAM,
  decodeWireSockAddr,
  encodeWireSockAddr,
} from "../browser/net/socket-lane-layout.js";
import { createNetHarness, type SocketWorkerRig } from "./fixtures/n1-socket-harness.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

function loopback(port: number): Uint8Array {
  return encodeWireSockAddr({ domain: 1, address: "127.0.0.1", port })!;
}

async function udpSocket(rig: SocketWorkerRig): Promise<number> {
  const res = await rig.call<{ errno: number; fd: number }>({
    op: "socket",
    domain: NET_DOMAIN_INET4,
    type: NetType.DGRAM,
    protocol: NetProtocol.UDP,
  });
  expect(res.errno).toBe(SUCCESS);
  return res.fd;
}

async function boundPort(rig: SocketWorkerRig, fd: number): Promise<number> {
  expect((await rig.call<{ errno: number }>({ op: "bind", fd, addr: loopback(0) })).errno).toBe(
    SUCCESS,
  );
  const name = await rig.call<{ addr: Uint8Array }>({ op: "getsockname", fd, bufLen: 64 });
  const decoded = decodeWireSockAddr(name.addr);
  if (!decoded || decoded.domain === NET_DOMAIN_UNIX) throw new Error("no address");
  return decoded.port;
}

async function send(rig: SocketWorkerRig, fd: number, text: string): Promise<number> {
  const res = await rig.call<{ errno: number; written: number }>({
    op: "send",
    fd,
    data: enc.encode(text),
    flags: 0,
  });
  return res.errno === SUCCESS ? res.written : -res.errno;
}

async function recv(rig: SocketWorkerRig, fd: number, len: number): Promise<string> {
  const res = await rig.call<{ errno: number; data: Uint8Array }>({
    op: "recv",
    fd,
    len,
    flags: 0,
  });
  expect(res.errno).toBe(SUCCESS);
  return dec.decode(res.data);
}

async function rightsOf(rig: SocketWorkerRig, fd: number): Promise<string> {
  const stat = await rig.call<{ errno: number; rightsBase: string }>({ op: "wasiFdstatGet", fd });
  expect(stat.errno).toBe(SUCCESS);
  return stat.rightsBase;
}

test("T-I1: lane B, in its own Worker, adopts the sockets lane A created and does I/O on them", async () => {
  const h = await createNetHarness();
  try {
    const a = await h.spawnWorker();
    const b = await h.spawnWorker({ siblingOf: a.identity });
    const pair = await a.call<{ errno: number; fds: number[] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: NET_PROTO_DEFAULT,
    });
    expect(pair.errno).toBe(SUCCESS);
    const [mine, theirs] = pair.fds as [number, number];
    const udp = await udpSocket(a);
    const port = await boundPort(a, udp);

    // B never saw these numbers: each adopts A's slot at the same number on first use.
    expect(await send(b, theirs, "from b")).toBe(6);
    expect(await recv(a, mine, 16)).toBe("from b");
    expect(await send(a, mine, "from a")).toBe(6);
    expect(await recv(b, theirs, 16)).toBe("from a");
    expect((await b.call<{ kernelFd: number }>({ op: "kernelFdOf", fd: theirs })).kernelFd).toBe(
      theirs,
    );
    const type = await b.call<{ errno: number; value: Uint8Array }>({
      op: "getsockopt",
      fd: theirs,
      level: NET_SOL_SOCKET,
      optname: NET_SO_TYPE,
      bufLen: 4,
    });
    expect(type.errno).toBe(SUCCESS);
    expect(new DataView(type.value.buffer, type.value.byteOffset).getInt32(0, true)).toBe(
      NET_TYPE_STREAM,
    );

    // A datagram socket A bound receives in B what B's own socket sent to it.
    const sender = await udpSocket(b);
    expect([mine, theirs, udp]).not.toContain(sender);
    const sent = await b.call<{ errno: number; written: number }>({
      op: "sendto",
      fd: sender,
      data: enc.encode("datagram"),
      flags: 0,
      addr: loopback(port),
    });
    expect(sent).toMatchObject({ errno: SUCCESS, written: 8 });
    const got = await b.call<{ errno: number; data: Uint8Array }>({
      op: "recvfrom",
      fd: udp,
      len: 64,
      flags: 0,
    });
    expect(got.errno).toBe(SUCCESS);
    expect(dec.decode(got.data)).toBe("datagram");

    // A dup in B keeps the adopted socket's rights and serves I/O; closing it leaves A's slot.
    const dup = (await b.call<{ fd: number }>({ op: "dup", fd: theirs })).fd;
    expect(await rightsOf(b, dup)).toBe(await rightsOf(b, theirs));
    expect(await send(b, dup, "dup")).toBe(3);
    expect(await recv(a, mine, 16)).toBe("dup");
    expect((await b.call<{ errno: number }>({ op: "close", fd: dup })).errno).toBe(SUCCESS);
    expect(await send(a, mine, "still")).toBe(5);
    expect(await recv(b, theirs, 16)).toBe("still");

    // Closing the number in B closes the process's descriptor: A's binding sees it gone.
    expect((await b.call<{ errno: number }>({ op: "close", fd: theirs })).errno).toBe(SUCCESS);
    expect((await a.call<{ errno: number }>({ op: "wasiFdstatGet", fd: theirs })).errno).toBe(
      EBADF,
    );
  } finally {
    await h.dispose();
  }
});

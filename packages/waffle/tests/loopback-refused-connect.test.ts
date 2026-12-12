import { expect, test } from "bun:test"
import {
  decodeWireSockAddr,
  encodeWireSockAddr,
  NET_DOMAIN_INET4,
  NET_PROTO_TCP,
  NET_SHUT_RDWR,
  NET_SOCK_NONBLOCK,
  NET_SOL_SOCKET,
  NET_SO_ERROR,
  NET_TYPE_STREAM,
} from "../browser/net/socket-lane-layout.js"
import {
  ECONNABORTED,
  ECONNREFUSED,
  EINPROGRESS,
  EINVAL,
  ENOTCONN,
  SUCCESS,
} from "../core/control/errno.js"
import {
  createNetHarness,
  startLoopbackListener,
  type SocketWorkerRig,
} from "./fixtures/n1-socket-harness.js"

// Linux's connect sends a SYN and returns; a closed loopback port's reset arrives after it. A
// nonblocking connect returns EINPROGRESS and leaves ECONNREFUSED in SO_ERROR with both
// directions shut, and a blocking connect takes the refusal back and leaves the socket as if it
// never connected. tests/fixtures/libc-socket-refused-connect.expected holds Linux's rows.

interface Reply {
  readonly errno: number
}

async function closedPort(worker: SocketWorkerRig): Promise<Uint8Array> {
  const listener = await startLoopbackListener(worker)
  expect((await worker.call<Reply>({ op: "close", fd: listener.fd })).errno).toBe(SUCCESS)
  return listener.addr
}

async function tcpSocket(worker: SocketWorkerRig, flags: number): Promise<number> {
  const opened = await worker.call<{ errno: number; fd: number }>({
    op: "socket",
    domain: NET_DOMAIN_INET4,
    type: NET_TYPE_STREAM | flags,
    protocol: NET_PROTO_TCP,
  })
  expect(opened.errno).toBe(SUCCESS)
  return opened.fd
}

async function connect(worker: SocketWorkerRig, fd: number, addr: Uint8Array): Promise<number> {
  return (await worker.call<Reply>({ op: "connect", fd, addr })).errno
}

async function recv(worker: SocketWorkerRig, fd: number) {
  return worker.call<{ errno: number; data: Uint8Array }>({ op: "recv", fd, len: 1, flags: 0 })
}

async function soError(worker: SocketWorkerRig, fd: number): Promise<number> {
  const reply = await worker.call<{ errno: number; value: Uint8Array }>({
    op: "getsockopt",
    fd,
    level: NET_SOL_SOCKET,
    optname: NET_SO_ERROR,
    bufLen: 4,
  })
  expect(reply.errno).toBe(SUCCESS)
  return new DataView(reply.value.buffer, reply.value.byteOffset, 4).getInt32(0, true)
}

test("a nonblocking connect to a closed loopback port leaves the refusal pending", async () => {
  const h = await createNetHarness()
  try {
    const worker = await h.spawnWorker()
    const addr = await closedPort(worker)

    const read = await tcpSocket(worker, NET_SOCK_NONBLOCK)
    expect(await connect(worker, read, addr)).toBe(EINPROGRESS)
    expect((await recv(worker, read)).errno).toBe(ECONNREFUSED)
    // Both directions are shut: end of file.
    expect(await recv(worker, read)).toMatchObject({ errno: SUCCESS, data: new Uint8Array() })

    const taken = await tcpSocket(worker, NET_SOCK_NONBLOCK)
    expect(await connect(worker, taken, addr)).toBe(EINPROGRESS)
    expect(await soError(worker, taken)).toBe(ECONNREFUSED)
    expect(await soError(worker, taken)).toBe(SUCCESS)
    // The next connect reports the failure SO_ERROR took, then the one after starts afresh.
    expect(await connect(worker, taken, addr)).toBe(ECONNABORTED)
    expect(await connect(worker, taken, addr)).toBe(EINPROGRESS)
    expect(await connect(worker, taken, addr)).toBe(ECONNREFUSED)
  } finally {
    await h.dispose()
  }
}, 30_000)

test("a blocking connect to a closed loopback port takes the refusal back", async () => {
  const h = await createNetHarness()
  try {
    const worker = await h.spawnWorker()
    const addr = await closedPort(worker)
    const fd = await tcpSocket(worker, 0)
    expect(await connect(worker, fd, addr)).toBe(ECONNREFUSED)
    expect(await soError(worker, fd)).toBe(SUCCESS)
    expect((await recv(worker, fd)).errno).toBe(ENOTCONN)
    expect(await connect(worker, fd, addr)).toBe(ECONNREFUSED)
  } finally {
    await h.dispose()
  }
}, 30_000)

async function listen(worker: SocketWorkerRig, fd: number): Promise<number> {
  return (await worker.call<Reply>({ op: "listen", fd, backlog: 1 })).errno
}

async function localPort(worker: SocketWorkerRig, fd: number): Promise<number> {
  const name = await worker.call<Reply & { addr: Uint8Array }>({
    op: "getsockname",
    fd,
    bufLen: 32,
  })
  expect(name.errno).toBe(SUCCESS)
  const addr = decodeWireSockAddr(name.addr)
  if (addr?.domain !== NET_DOMAIN_INET4) throw new Error("expected IPv4 socket")
  return addr.port
}

test.each([false, true])(
  "listen requires connect to acknowledge refusal (bound %s)",
  async (bound) => {
    const h = await createNetHarness()
    try {
      const worker = await h.spawnWorker()
      const addr = await closedPort(worker)
      const fd = await tcpSocket(worker, NET_SOCK_NONBLOCK)
      if (bound) {
        const local = encodeWireSockAddr({
          domain: NET_DOMAIN_INET4,
          address: "127.0.0.1",
          port: 0,
        })
        if (!local) throw new Error("no IPv4 bind address")
        expect(await worker.call({ op: "bind", fd, addr: local })).toMatchObject({ errno: SUCCESS })
      }
      const port = await localPort(worker, fd)
      const revision = h.ns.revision
      expect(await connect(worker, fd, addr)).toBe(EINPROGRESS)
      expect(await listen(worker, fd)).toBe(EINVAL)
      expect(await soError(worker, fd)).toBe(ECONNREFUSED)
      expect(await listen(worker, fd)).toBe(EINVAL)
      expect(h.ns.revision).toBe(revision)
      expect(await localPort(worker, fd)).toBe(port)
      expect(await connect(worker, fd, addr)).toBe(ECONNABORTED)
      expect(await listen(worker, fd)).toBe(SUCCESS)
      expect(h.ns.activeListener(await localPort(worker, fd))).toBeDefined()
    } finally {
      await h.dispose()
    }
  },
  30_000,
)

test("a shutdown after a refused connect keeps the refusal and fails every later connect", async () => {
  const h = await createNetHarness()
  try {
    const worker = await h.spawnWorker()
    const addr = await closedPort(worker)
    const fd = await tcpSocket(worker, NET_SOCK_NONBLOCK)
    expect(await connect(worker, fd, addr)).toBe(EINPROGRESS)
    const shut = await worker.call<Reply>({ op: "shutdown", fd, how: NET_SHUT_RDWR })
    expect(shut.errno).toBe(ENOTCONN)
    expect(await listen(worker, fd)).toBe(EINVAL)
    expect(await connect(worker, fd, addr)).toBe(EINVAL)
    expect(await soError(worker, fd)).toBe(ECONNREFUSED)
    expect(await listen(worker, fd)).toBe(EINVAL)
    expect(await localPort(worker, fd)).toBe(0)
    expect(await connect(worker, fd, addr)).toBe(EINVAL)
  } finally {
    await h.dispose()
  }
}, 30_000)

test("a full loopback backlog refuses at once, and a retry connects once the listener has room", async () => {
  const h = await createNetHarness()
  try {
    const worker = await h.spawnWorker()
    const listener = await startLoopbackListener(worker, 1)
    const queued = await tcpSocket(worker, NET_SOCK_NONBLOCK)
    expect(await connect(worker, queued, listener.addr)).toBe(SUCCESS)
    const overflow = await tcpSocket(worker, NET_SOCK_NONBLOCK)
    expect(await connect(worker, overflow, listener.addr)).toBe(ECONNREFUSED)
    expect(await soError(worker, overflow)).toBe(SUCCESS)
    const accepted = await worker.call<Reply>({ op: "accept4", fd: listener.fd, flags: 0 })
    expect(accepted.errno).toBe(SUCCESS)
    expect(await connect(worker, overflow, listener.addr)).toBe(SUCCESS)
  } finally {
    await h.dispose()
  }
}, 30_000)

test("a nonblocking connect to loopback port zero is refused as a closed port is", async () => {
  const h = await createNetHarness()
  try {
    const worker = await h.spawnWorker()
    const addr = encodeWireSockAddr({ domain: NET_DOMAIN_INET4, address: "127.0.0.1", port: 0 })
    if (!addr) throw new Error("no wire address")
    const fd = await tcpSocket(worker, NET_SOCK_NONBLOCK)
    expect(await connect(worker, fd, addr)).toBe(EINPROGRESS)
    expect(await soError(worker, fd)).toBe(ECONNREFUSED)
  } finally {
    await h.dispose()
  }
}, 30_000)

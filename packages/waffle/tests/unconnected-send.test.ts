import { expect, test } from "bun:test"
import {
  NET_DOMAIN_INET4,
  NET_DOMAIN_UNIX,
  NET_MSG_NOSIGNAL,
  NET_PROTO_DEFAULT,
  NET_PROTO_TCP,
  NET_TYPE_STREAM,
} from "../browser/net/socket-lane-layout.js"
import { ENOTCONN, EPIPE, SUCCESS } from "../core/control/errno.js"
import {
  createNetHarness,
  startLoopbackListener,
  type SocketWorkerRig,
} from "./fixtures/n1-socket-harness.js"

// tests/fixtures/libc-socket-unconnected.expected holds Linux's rows for the same sends.

interface SendReply {
  readonly errno: number
  readonly sigpipeCount: number
}

function send(worker: SocketWorkerRig, fd: number, flags = 0): Promise<SendReply> {
  return worker.call<SendReply>({ op: "send", fd, data: new Uint8Array([0x78]), flags })
}

async function socket(worker: SocketWorkerRig, domain: number, protocol: number): Promise<number> {
  const opened = await worker.call<{ errno: number; fd: number }>({
    op: "socket",
    domain,
    type: NET_TYPE_STREAM,
    protocol,
  })
  expect(opened.errno).toBe(SUCCESS)
  return opened.fd
}

test("a send on a TCP socket that never connected fails EPIPE and raises SIGPIPE", async () => {
  const h = await createNetHarness()
  try {
    const worker = await h.spawnWorker()
    const fd = await socket(worker, NET_DOMAIN_INET4, NET_PROTO_TCP)
    const before = (await send(worker, fd, NET_MSG_NOSIGNAL)).sigpipeCount
    // tcp_sendmsg's sk_stream_wait_connect gives EPIPE for any state but SYN_SENT and SYN_RECV.
    expect(await send(worker, fd, NET_MSG_NOSIGNAL)).toMatchObject({
      errno: EPIPE,
      sigpipeCount: before,
    })
    expect(await send(worker, fd)).toMatchObject({ errno: EPIPE, sigpipeCount: before + 1 })
    const listening = await startLoopbackListener(worker)
    expect(await send(worker, listening.fd)).toMatchObject({
      errno: EPIPE,
      sigpipeCount: before + 2,
    })
  } finally {
    await h.dispose()
  }
}, 30_000)

test("a send on a Unix stream socket that never connected fails ENOTCONN without SIGPIPE", async () => {
  const h = await createNetHarness()
  try {
    const worker = await h.spawnWorker()
    const fd = await socket(worker, NET_DOMAIN_UNIX, NET_PROTO_DEFAULT)
    const first = await send(worker, fd)
    expect(first.errno).toBe(ENOTCONN)
    expect(await send(worker, fd)).toMatchObject({
      errno: ENOTCONN,
      sigpipeCount: first.sigpipeCount,
    })
  } finally {
    await h.dispose()
  }
}, 30_000)

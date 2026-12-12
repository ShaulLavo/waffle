import { expect, test } from "bun:test"
import { NetHelper } from "../browser/net/helper.js"
import { TcpReplyCell } from "../browser/net/net-constants.js"
import { NetRequestType } from "../browser/net/protocol.js"
import { createRing } from "../browser/net/ring.js"
import { decodeWireSockAddr, NET_DOMAIN_INET4 } from "../browser/net/socket-lane-layout.js"
import { ECONNRESET, EPIPE, SUCCESS } from "../core/control/errno.js"
import { EVENTTYPE_FD_READ } from "../core/wasi/constants.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { EVENTRWFLAGS_REVENTS, POLL_STATE_SHIFT } from "../core/wasi/poll-state.js"
import {
  createNetHarness,
  startLoopbackListener,
  type SocketWorkerRig,
} from "./fixtures/n1-socket-harness.js"

// A guest's accepted socket whose peer is a NetHelper ring connection, as a Preview 1 guest's
// connection is: the ring's close with a byte unread resets it, as Linux's tcp_close does.
const { POLLIN, POLLOUT, POLLERR, POLLHUP } = PollEvent
const RING_ID = 7
const HANG_NS = 10_000_000_000n
const data = new TextEncoder().encode("x")

/** Poll `fd` for reading and check the full state the event carries and its errno. */
async function checkPoll(worker: SocketWorkerRig, fd: number, error: number): Promise<void> {
  const result = await worker.call<{ errno: number; events: { flags: number }[] }>({
    op: "wasiPollOneoff",
    fd,
    eventType: EVENTTYPE_FD_READ,
    timeoutNs: String(HANG_NS),
  })
  expect(result.errno).toBe(SUCCESS)
  expect(result.events).toEqual([
    expect.objectContaining({ type: EVENTTYPE_FD_READ, error, userdata: 1 }),
  ])
  const flags = result.events[0]!.flags
  expect(flags & EVENTRWFLAGS_REVENTS).toBe(EVENTRWFLAGS_REVENTS)
  expect((flags & ~EVENTRWFLAGS_REVENTS) >> POLL_STATE_SHIFT).toBe(
    POLLIN | POLLOUT | POLLHUP | (error === SUCCESS ? 0 : POLLERR),
  )
}

test("a ring connection's close with a byte unread wakes the guest's poll with one reset", async () => {
  const h = await createNetHarness()
  const helper = new NetHelper(createRing(), () => Promise.reject(new Error("no fetch")), {}, h.ns)
  try {
    const worker = await h.spawnWorker()
    const listener = await startLoopbackListener(worker)
    const addr = decodeWireSockAddr(listener.addr)
    if (addr?.domain !== NET_DOMAIN_INET4) throw new Error("no IPv4 listener")
    const reply = new Int32Array(
      new SharedArrayBuffer((TcpReplyCell.Value + 1) * Int32Array.BYTES_PER_ELEMENT),
    )
    helper.handle({
      type: NetRequestType.TCP_CONNECT,
      id: RING_ID,
      host: addr.address,
      port: addr.port,
      reply: reply.buffer,
    })
    const accepted = await worker.call<{ errno: number; fd: number }>({
      op: "accept4",
      fd: listener.fd,
      flags: 0,
    })
    expect(accepted.errno).toBe(SUCCESS)
    const fd = accepted.fd
    const write = () => worker.call({ op: "wasiWrite", fd, data })
    expect(await write()).toMatchObject({ errno: SUCCESS, written: 1 })
    helper.handle({ type: NetRequestType.CLOSE, id: RING_ID })
    await checkPoll(worker, fd, ECONNRESET)
    expect(await worker.call({ op: "wasiRead", fd, len: 1 })).toMatchObject({ errno: ECONNRESET })
    expect(await write()).toMatchObject({ errno: EPIPE, sigpipeCount: 1 })
    await checkPoll(worker, fd, SUCCESS)
  } finally {
    helper.dispose()
    await h.dispose()
  }
}, 30_000)

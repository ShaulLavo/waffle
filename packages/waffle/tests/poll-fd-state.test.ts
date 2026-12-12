import { expect, test } from "bun:test"
import {
  encodeWireSockAddr,
  NET_DOMAIN_INET4,
  NET_DOMAIN_UNIX,
  NET_PROTO_DEFAULT,
  NET_PROTO_TCP,
  NET_SOCK_CLOEXEC,
  NET_SOCK_NONBLOCK,
  NET_TYPE_STREAM,
} from "../browser/net/socket-lane-layout.js"
import {
  EBADF,
  ECONNREFUSED,
  ECONNRESET,
  EINPROGRESS,
  EINTR,
  EPIPE,
  SUCCESS,
} from "../core/control/errno.js"
import { EVENTTYPE_CLOCK, EVENTTYPE_FD_STATE } from "../core/wasi/constants.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { EVENTRWFLAGS_REVENTS, POLL_STATE_SHIFT } from "../core/wasi/poll-state.js"
import { requestSignal, setSignalDisposition, SignalDisposition } from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import { untilObserved } from "../testing/page-wait.js"
import {
  createNetHarness,
  startLoopbackListener,
  type SocketWorkerRig,
} from "./fixtures/n1-socket-harness.js"

// poll_oneoff's FD_STATE subscription is Linux's pollfd with events 0: it waits for an error, a
// hangup or a closed descriptor, and a descriptor that is only readable or writable never wakes it.
// tests/fixtures/libc-poll-fd-state.c checks the same against native Linux in every engine.
const { POLLIN, POLLOUT, POLLERR, POLLHUP, POLLNVAL } = PollEvent
const FD_USERDATA = 1
const CLOCK_USERDATA = 2
// A wait long enough to show a readable socket does not wake the poll; it bounds nothing.
const QUIET_NS = String(50_000_000n)
// A parked poll must wake before this clock appears in the event list.
const HANG_NS = String(10_000_000_000n)
const enc = new TextEncoder()

interface PollReply {
  readonly errno: number
  readonly events: readonly { userdata: number; error: number; type: number; flags: number }[]
}

function pollFdState(worker: SocketWorkerRig, fd: number, timeoutNs?: string) {
  return worker.call<PollReply>({
    op: "wasiPollOneoff",
    fd,
    eventType: EVENTTYPE_FD_STATE,
    ...(timeoutNs === undefined ? {} : { timeoutNs }),
  })
}

function markedState(reply: PollReply, error: number): number {
  expect(reply.errno).toBe(SUCCESS)
  expect(reply.events).toHaveLength(1)
  const event = reply.events[0]!
  expect(event).toMatchObject({ userdata: FD_USERDATA, type: EVENTTYPE_FD_STATE, error })
  const { flags } = event
  expect(flags & EVENTRWFLAGS_REVENTS).toBe(EVENTRWFLAGS_REVENTS)
  return (flags & ~EVENTRWFLAGS_REVENTS) >> POLL_STATE_SHIFT
}

function expectState(reply: PollReply, state: number, error: number) {
  expect(markedState(reply, error) & (POLLERR | POLLHUP | POLLNVAL)).toBe(state)
}

async function unixPair(worker: SocketWorkerRig): Promise<[number, number]> {
  const pair = await worker.call<{ errno: number; fds: number[] }>({
    op: "socketpair",
    domain: NET_DOMAIN_UNIX,
    type: NET_TYPE_STREAM | NET_SOCK_CLOEXEC,
    protocol: NET_PROTO_DEFAULT,
  })
  expect(pair.errno).toBe(SUCCESS)
  return pair.fds as [number, number]
}

test("an FD_STATE subscription ignores a muted socket's unread bytes and fires on its hangup", async () => {
  const h = await createNetHarness()
  try {
    const worker = await h.spawnWorker()
    const [muted, peer] = await unixPair(worker)
    const sent = await worker.call<{ errno: number }>({
      op: "send",
      fd: peer,
      data: enc.encode("x"),
      flags: 0,
    })
    expect(sent.errno).toBe(SUCCESS)
    // Readable and writable, with nothing wrong: only the clock fires.
    const quiet = await pollFdState(worker, muted, QUIET_NS)
    expect(quiet.errno).toBe(SUCCESS)
    expect(quiet.events).toEqual([
      expect.objectContaining({ userdata: CLOCK_USERDATA, type: EVENTTYPE_CLOCK }),
    ])
    expect((await worker.call<{ errno: number }>({ op: "close", fd: peer })).errno).toBe(SUCCESS)
    const hungUp = await pollFdState(worker, muted, HANG_NS)
    expectState(hungUp, POLLHUP, SUCCESS)
  } finally {
    await h.dispose()
  }
}, 30_000)

test("an FD_STATE subscription fires on a reset and on a closed descriptor", async () => {
  const h = await createNetHarness()
  try {
    const worker = await h.spawnWorker()
    const [survivor, closing] = await unixPair(worker)
    const sent = await worker.call<{ errno: number }>({
      op: "send",
      fd: survivor,
      data: enc.encode("x"),
      flags: 0,
    })
    expect(sent.errno).toBe(SUCCESS)
    // The peer closes with that byte unread, which resets the survivor.
    expect((await worker.call<{ errno: number }>({ op: "close", fd: closing })).errno).toBe(SUCCESS)
    const reset = await pollFdState(worker, survivor, HANG_NS)
    expectState(reset, POLLERR | POLLHUP, ECONNRESET)

    expect((await worker.call<{ errno: number }>({ op: "close", fd: survivor })).errno).toBe(
      SUCCESS,
    )
    const closed = await pollFdState(worker, survivor, HANG_NS)
    expectState(closed, POLLNVAL, EBADF)
  } finally {
    await h.dispose()
  }
}, 30_000)

async function connectUnix(worker: SocketWorkerRig, peer: SocketWorkerRig) {
  const addr = encodeWireSockAddr({ domain: NET_DOMAIN_UNIX, path: "/run/poll-state" })!
  const socket = {
    op: "socket",
    domain: NET_DOMAIN_UNIX,
    type: NET_TYPE_STREAM,
    protocol: NET_PROTO_DEFAULT,
  } as const
  const listener = await peer.call<{ errno: number; fd: number }>(socket)
  const client = await worker.call<{ errno: number; fd: number }>(socket)
  expect(listener.errno).toBe(SUCCESS)
  expect(client.errno).toBe(SUCCESS)
  const fd = listener.fd
  expect(await peer.call({ op: "bind", fd, addr })).toMatchObject({ errno: SUCCESS })
  expect(await peer.call({ op: "listen", fd, backlog: 1 })).toMatchObject({ errno: SUCCESS })
  expect(await worker.call({ op: "connect", fd: client.fd, addr })).toMatchObject({
    errno: SUCCESS,
  })
  const accepted = await peer.call<{ errno: number; fd: number }>({
    op: "accept4",
    fd,
    flags: NET_SOCK_CLOEXEC,
  })
  expect(accepted.errno).toBe(SUCCESS)
  return { watched: client.fd, closing: accepted.fd }
}

const WAIT_ENTRIES = 0
const WAIT_TIMEOUTS = 3
const WAIT_STATS_WORDS = 4
const Wake = { HANGUP: "hangup", RESET: "reset", SIGNAL: "signal" } as const

async function parkedPoll(wake: (typeof Wake)[keyof typeof Wake]) {
  const h = await createNetHarness()
  try {
    const waitStats = new SharedArrayBuffer(WAIT_STATS_WORDS * Int32Array.BYTES_PER_ELEMENT)
    const stats = new Int32Array(waitStats)
    const worker = await h.spawnWorker({
      parkSab: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
      waitStats,
      withSignals: true,
    })
    const signals = worker.signals!.transport
    setSignalDisposition(signals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE)
    const peer = await h.spawnWorker()
    const { watched, closing } = await connectUnix(worker, peer)
    if (wake === Wake.RESET) {
      // A Unix close resets the survivor when the closing end has unread data.
      const sent = await worker.call({ op: "send", fd: watched, data: enc.encode("x"), flags: 0 })
      expect(sent).toMatchObject({ errno: SUCCESS, written: 1 })
    }

    const before = Atomics.load(stats, WAIT_ENTRIES)
    const pending = pollFdState(worker, watched, HANG_NS)
    await untilObserved(
      async () => h.router.pollWatchCount === 1 && Atomics.load(stats, WAIT_ENTRIES) > before,
      "FD_STATE watch and wait entry",
      10_000,
    )
    if (wake === Wake.SIGNAL) requestSignal(signals, Signal.SIGUSR1)
    else expect(await peer.call({ op: "close", fd: closing })).toMatchObject({ errno: SUCCESS })
    const reply = await pending
    await untilObserved(async () => h.router.pollWatchCount === 0, "FD_STATE watch release", 10_000)
    // A signal first observed on the deadline rescan would also return EINTR.
    expect(Atomics.load(stats, WAIT_TIMEOUTS)).toBe(0)
    return reply
  } finally {
    await h.dispose()
  }
}

test("a peer hangup wakes a parked FD_STATE poll", async () => {
  expectState(await parkedPoll(Wake.HANGUP), POLLHUP, SUCCESS)
}, 30_000)

test("a peer reset wakes a parked FD_STATE poll", async () => {
  expectState(await parkedPoll(Wake.RESET), POLLERR | POLLHUP, ECONNRESET)
}, 30_000)

test("a handled signal interrupts a parked FD_STATE poll and releases its watch", async () => {
  expect(await parkedPoll(Wake.SIGNAL)).toMatchObject({ errno: EINTR, events: [] })
}, 30_000)

test("FD_STATE leaves a refused loopback connection's error for the first send", async () => {
  const h = await createNetHarness()
  try {
    const worker = await h.spawnWorker()
    const { addr, fd: server } = await startLoopbackListener(worker)
    expect(await worker.call({ op: "close", fd: server })).toMatchObject({ errno: SUCCESS })
    const { errno, fd } = await worker.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM | NET_SOCK_NONBLOCK,
      protocol: NET_PROTO_TCP,
    })
    expect(errno).toBe(SUCCESS)
    expect(await worker.call({ op: "connect", fd, addr })).toMatchObject({ errno: EINPROGRESS })

    const shut = POLLIN | POLLOUT | POLLHUP
    const pending = await pollFdState(worker, fd, HANG_NS)
    expect(markedState(pending, ECONNREFUSED)).toBe(shut | POLLERR)
    const send = () => worker.call({ op: "send", fd, data: enc.encode("x"), flags: 0 })
    expect(await send()).toMatchObject({ errno: ECONNREFUSED, sigpipeCount: 0 })
    expect(await send()).toMatchObject({ errno: EPIPE, sigpipeCount: 1 })
    const consumed = await pollFdState(worker, fd, HANG_NS)
    expect(markedState(consumed, SUCCESS)).toBe(shut)
  } finally {
    await h.dispose()
  }
}, 30_000)

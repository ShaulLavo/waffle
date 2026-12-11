import { expect, test } from "bun:test"
import {
  NET_DOMAIN_UNIX,
  NET_PROTO_DEFAULT,
  NET_SOCK_CLOEXEC,
  NET_TYPE_STREAM,
} from "../browser/net/socket-lane-layout.js"
import { EBADF, SUCCESS } from "../core/control/errno.js"
import { EVENTTYPE_CLOCK, EVENTTYPE_FD_STATE } from "../core/wasi/constants.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { EVENTRWFLAGS_REVENTS, POLL_STATE_SHIFT } from "../core/wasi/poll-state.js"
import { createNetHarness, type SocketWorkerRig } from "./fixtures/n1-socket-harness.js"

// poll_oneoff's FD_STATE subscription is Linux's pollfd with events 0: it waits for an error, a
// hangup or a closed descriptor, and a descriptor that is only readable or writable never wakes it.
// tests/fixtures/libc-poll-fd-state.c checks the same against native Linux in every engine.
const { POLLERR, POLLHUP, POLLNVAL } = PollEvent
const FD_USERDATA = 1
const CLOCK_USERDATA = 2
// A wait long enough to show a readable socket does not wake the poll; it bounds nothing.
const QUIET_NS = String(50_000_000n)
// A cap that only bounds a hang: a state that should fire does so at once.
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

function reported(flags: number): number {
  expect(flags & EVENTRWFLAGS_REVENTS).toBe(EVENTRWFLAGS_REVENTS)
  return (flags >> POLL_STATE_SHIFT) & (POLLERR | POLLHUP | POLLNVAL)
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
    expect(hungUp.errno).toBe(SUCCESS)
    expect(hungUp.events).toHaveLength(1)
    const event = hungUp.events[0]!
    expect(event).toMatchObject({
      userdata: FD_USERDATA,
      type: EVENTTYPE_FD_STATE,
      error: SUCCESS,
    })
    expect(reported(event.flags)).toBe(POLLHUP)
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
    expect(reset.events).toHaveLength(1)
    expect(reported(reset.events[0]!.flags)).toBe(POLLERR | POLLHUP)

    expect((await worker.call<{ errno: number }>({ op: "close", fd: survivor })).errno).toBe(
      SUCCESS,
    )
    const closed = await pollFdState(worker, survivor, HANG_NS)
    expect(closed.events).toHaveLength(1)
    expect(closed.events[0]).toMatchObject({ userdata: FD_USERDATA, error: EBADF })
    expect(reported(closed.events[0]!.flags)).toBe(POLLNVAL)
  } finally {
    await h.dispose()
  }
}, 30_000)

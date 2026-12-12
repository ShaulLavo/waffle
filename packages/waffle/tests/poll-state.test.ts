import { describe, expect, test } from "bun:test"
import type { Readiness } from "../core/descriptors.js"
import { NodeKinds } from "../core/node-kinds.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { ECONNRESET } from "../core/control/errno.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import {
  EBADF,
  EIO,
  EPIPE,
  EVENTRWFLAGS_HANGUP,
  EVENTTYPE_FD_READ,
  EVENTTYPE_FD_STATE,
  EVENTTYPE_FD_WRITE,
} from "../core/wasi/constants.js"
import {
  EVENTRWFLAGS_REVENTS,
  POLL_STATE_SHIFT,
  pollEventFlags,
  pollState,
  pollStateReports,
} from "../core/wasi/poll-state.js"
import { TtyController } from "../proc/tty/controller.js"
import { allocateTtyTable, TtyIoctl, TtyTableView } from "../proc/tty/table.js"

const { POLLIN, POLLOUT, POLLERR, POLLHUP, POLLNVAL } = PollEvent
const READ_END = RIGHT_FD_READ
const WRITE_END = RIGHT_FD_WRITE
const BOTH_ENDS = RIGHT_FD_READ | RIGHT_FD_WRITE

function ready(fields: Partial<Readiness>): Readiness {
  return { readable: false, writable: false, hangup: false, ...fields }
}

describe("poll_oneoff's poll state", () => {
  test("an event's flags mark the state above Preview 1's hangup bit", () => {
    expect(pollEventFlags(false, POLLIN)).toBe(EVENTRWFLAGS_REVENTS | 0x0100)
    expect(pollEventFlags(true, POLLOUT | POLLHUP)).toBe(
      EVENTRWFLAGS_REVENTS | EVENTRWFLAGS_HANGUP | 0x0400 | 0x1000,
    )
    expect(pollEventFlags(false, POLLERR | POLLNVAL)).toBe(EVENTRWFLAGS_REVENTS | 0x0800 | 0x2000)
    expect(POLL_STATE_SHIFT).toBe(8)
  })

  test("a pipe's reading end is readable while bytes are queued and hung up without a writer", () => {
    const state = (fields: Partial<Readiness>) =>
      pollState(NodeKinds.PIPE, READ_END, EVENTTYPE_FD_READ, ready(fields))
    expect(state({})).toBe(0)
    expect(state({ readable: true, nbytes: 3 })).toBe(POLLIN)
    expect(state({ readable: true, hangup: true, nbytes: 3 })).toBe(POLLIN | POLLHUP)
    expect(state({ readable: true, hangup: true, nbytes: 0 })).toBe(POLLHUP)
    // A relayed FIFO clears `readable` once drained; the hangup still reports.
    expect(state({ hangup: true, nbytes: 0 })).toBe(POLLHUP)
  })

  test("a pipe's writing end is writable while it has room, and in error once no reader is left", () => {
    const state = (type: number, fields: Partial<Readiness>) =>
      pollState(NodeKinds.PIPE, WRITE_END, type, ready(fields))
    expect(state(EVENTTYPE_FD_WRITE, { writable: true })).toBe(POLLOUT)
    expect(state(EVENTTYPE_FD_WRITE, {})).toBe(0)
    expect(state(EVENTTYPE_FD_WRITE, { writable: true, hangup: true })).toBe(POLLOUT | POLLERR)
    // A full pipe whose reader left is in error alone, as pipe_poll reports it.
    expect(state(EVENTTYPE_FD_WRITE, { hangup: true })).toBe(POLLERR)
    // Polled for reading, the error still reports and the subscription fires.
    const error = state(EVENTTYPE_FD_READ, { hangup: true })
    expect(pollStateReports(EVENTTYPE_FD_READ, error)).toBe(true)
  })

  test("a FIFO open for both reads and writes reports both directions", () => {
    const fields = ready({ readable: true, writable: true, nbytes: 2 })
    expect(pollState(NodeKinds.PIPE, BOTH_ENDS, EVENTTYPE_FD_READ, fields)).toBe(POLLIN | POLLOUT)
  })

  test("another stream is readable or writable as its readiness says, and a hangup ends writing", () => {
    const stdin = ready({ readable: true, writable: true, hangup: true })
    expect(pollState(NodeKinds.TERMINAL, 0n, EVENTTYPE_FD_READ, stdin)).toBe(POLLIN | POLLHUP)
    expect(pollState(NodeKinds.TERMINAL, 0n, EVENTTYPE_FD_WRITE, stdin)).toBe(POLLHUP)
    // A socket's peer hangup reports only to a read subscription.
    const socket = ready({ readable: true, writable: true, hangup: true })
    expect(pollState(NodeKinds.SOCKET, 0n, EVENTTYPE_FD_READ, socket)).toBe(POLLIN | POLLHUP)
    expect(pollState(NodeKinds.SOCKET, 0n, EVENTTYPE_FD_WRITE, socket)).toBe(POLLOUT)
  })

  test("a stream's own state takes precedence, and an error without one reports alone", () => {
    const own = ready({ readable: true, writable: true, poll: POLLHUP })
    expect(pollState(NodeKinds.TERMINAL, 0n, EVENTTYPE_FD_READ, own)).toBe(POLLHUP)
    // A socket with a pending error reports its whole state, the error as POLLERR.
    const pending = ready({ error: ECONNRESET, poll: POLLIN | POLLOUT | POLLERR | POLLHUP })
    expect(pollState(NodeKinds.SOCKET, 0n, EVENTTYPE_FD_WRITE, pending)).toBe(
      POLLIN | POLLOUT | POLLERR | POLLHUP,
    )
    const failed = (error: number) =>
      pollState(NodeKinds.TERMINAL, 0n, EVENTTYPE_FD_READ, ready({ error }))
    expect(failed(EBADF)).toBe(POLLNVAL)
    expect(failed(EPIPE)).toBe(POLLHUP)
    expect(failed(EIO)).toBe(POLLERR)
  })

  test("a subscription fires for its direction or an unmaskable bit", () => {
    expect(pollStateReports(EVENTTYPE_FD_READ, POLLOUT)).toBe(false)
    expect(pollStateReports(EVENTTYPE_FD_WRITE, POLLIN)).toBe(false)
    expect(pollStateReports(EVENTTYPE_FD_READ, POLLHUP)).toBe(true)
    expect(pollStateReports(EVENTTYPE_FD_WRITE, POLLHUP)).toBe(true)
    expect(pollStateReports(EVENTTYPE_FD_WRITE, POLLNVAL)).toBe(true)
  })

  test("an FD_STATE subscription fires only for an error, hangup or closed descriptor", () => {
    expect(pollStateReports(EVENTTYPE_FD_STATE, POLLIN | POLLOUT)).toBe(false)
    expect(pollStateReports(EVENTTYPE_FD_STATE, 0)).toBe(false)
    expect(pollStateReports(EVENTTYPE_FD_STATE, POLLIN | POLLHUP)).toBe(true)
    expect(pollStateReports(EVENTTYPE_FD_STATE, POLLOUT | POLLERR)).toBe(true)
    expect(pollStateReports(EVENTTYPE_FD_STATE, POLLNVAL)).toBe(true)
  })
})

describe("a pseudoterminal end's poll state", () => {
  function pair() {
    const buffer = allocateTtyTable()
    const table = new TtyTableView(buffer)
    const controller = new TtyController(buffer, {
      signalGroup() {},
      signalSessionLeader() {},
      hasLiveGroupInSession: () => true,
      isSigttouIgnoredOrBlocked: () => false,
    })
    const caller = {
      imageKey: 1,
      holder: 1,
      pid: 100,
      logicalPid: 100,
      pgid: 100,
      sid: 100,
      uid: 1000,
      gid: 1000,
    }
    const master = controller.openPtmx(caller, 0)
    controller.ioctl(caller, master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const state = (role: "master" | "slave") =>
      table.readiness(master.slot, master.generation, role).poll
    return { controller, caller, master, state }
  }

  test("a master is writable alone, and hung up, writable and readable while bytes remain once the slave closed", () => {
    const { controller, caller, master, state } = pair()
    expect(state("master")).toBe(POLLOUT)
    const slave = controller.openPeerByMaster(caller, master.endpointId, 0)
    const written = controller.write(caller, slave.endpointId, new TextEncoder().encode("ab"), true)
    expect(written).toEqual({ kind: "done", result: 2 })
    expect(state("master")).toBe(POLLIN | POLLOUT)
    controller.closeHold(caller.imageKey, slave.endpointId)
    expect(state("master")).toBe(POLLIN | POLLOUT | POLLHUP)
    controller.read(caller, master.endpointId, 16, true)
    expect(state("master")).toBe(POLLOUT | POLLHUP)
  })

  test("a slave whose master closed is hung up and in error both ways", () => {
    const { controller, caller, master, state } = pair()
    const slave = controller.openPeerByMaster(caller, master.endpointId, 0)
    expect(state("slave")).toBe(POLLOUT)
    controller.closeHold(caller.imageKey, master.endpointId)
    expect(state("slave")).toBe(POLLIN | POLLOUT | POLLERR | POLLHUP)
    controller.closeHold(caller.imageKey, slave.endpointId)
  })
})

import type { Readiness, Resource } from "../descriptors.js"
import { NodeKinds } from "../node-kinds.js"
import { PollEvent } from "./poll-event.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../rights.js"
import {
  EBADF,
  EPIPE,
  EVENTRWFLAGS_HANGUP,
  EVENTTYPE_FD_READ,
  EVENTTYPE_FD_WRITE,
  pollHangup,
} from "./constants.js"

/**
 * Waffle's `eventrwflags` bit that marks an fd event carrying the descriptor's poll state, in the
 * bits below it. Preview 1 defines only bit 0, `HANGUP`. See docs/host-abi.md#poll-state.
 */
export const EVENTRWFLAGS_REVENTS = 0x8000
/** The state bits are Linux's `PollEvent` values shifted left by this much. */
export const POLL_STATE_SHIFT = 8

const { POLLIN, POLLOUT, POLLERR, POLLHUP, POLLNVAL } = PollEvent
const POLL_STATE_BITS = POLLIN | POLLOUT | POLLERR | POLLHUP | POLLNVAL
/** The states Linux's `poll` reports whatever a `pollfd` asked for. */
const STATE_REPORTS = POLLERR | POLLHUP | POLLNVAL
const READ_REPORTS = POLLIN | STATE_REPORTS
const WRITE_REPORTS = POLLOUT | STATE_REPORTS

/** An fd event's `eventrwflags`: Preview 1's `HANGUP`, then the marked poll state. */
export function pollEventFlags(hangup: boolean, state: number): number {
  const marked = EVENTRWFLAGS_REVENTS | ((state & POLL_STATE_BITS) << POLL_STATE_SHIFT)
  return hangup ? marked | EVENTRWFLAGS_HANGUP : marked
}

/**
 * Whether a subscription of `type` reports `state`: its own direction, or an error or hangup. An
 * `FD_STATE` subscription has no direction, so only an error or hangup reports.
 */
export function pollStateReports(type: number, state: number): boolean {
  if (type === EVENTTYPE_FD_READ) return (state & READ_REPORTS) !== 0
  if (type === EVENTTYPE_FD_WRITE) return (state & WRITE_REPORTS) !== 0
  return (state & STATE_REPORTS) !== 0
}

/**
 * A socket's whole state from its readiness, as Linux's `tcp_poll` reports it: the socket fills
 * `readable`, `writable` and `hangup` from its shutdowns, and a pending error adds `POLLERR`.
 */
export function socketPollState(readiness: {
  readonly readable: boolean
  readonly writable: boolean
  readonly hangup: boolean
  readonly error: boolean
}): number {
  let state = readiness.readable ? POLLIN : 0
  if (readiness.writable) state |= POLLOUT
  if (readiness.hangup) state |= POLLHUP
  return readiness.error ? state | POLLERR : state
}

/** A failed event's state: a closed descriptor is `POLLNVAL`, a broken pipe `POLLHUP`. */
export function pollErrorState(error: number): number {
  if (error === EBADF) return POLLNVAL
  return error === EPIPE ? POLLHUP : POLLERR
}

/**
 * A descriptor's poll state for a subscription of `type`. A stream that knows its whole state
 * sets `Readiness.poll`, as pseudoterminals and sockets do, and a pipe reports its whole state as
 * Linux's `pipe_poll` does by the ends its rights open. Any other stream reports the subscribed
 * direction as its readiness says, with a hangup that ends writability, and a failed readiness
 * reports its error alone.
 */
export function pollState(
  kind: Resource["kind"],
  rightsBase: bigint,
  type: number,
  readiness: Readiness,
): number {
  if (readiness.poll !== undefined) return readiness.poll
  if (readiness.error) return pollErrorState(readiness.error)
  if (kind === NodeKinds.PIPE) return pipePollState(rightsBase, readiness)
  const hangup = pollHangup(kind, type, readiness)
  if (type === EVENTTYPE_FD_READ) {
    const readable = readiness.readable || hangup ? POLLIN : 0
    return hangup ? readable | POLLHUP : readable
  }
  if (hangup) return POLLHUP
  return readiness.writable ? POLLOUT : 0
}

/**
 * Linux's `pipe_poll`: a reading end is readable while bytes are queued and hung up once no
 * writer is left, and a writing end is writable while the buffer has room, and in error once no
 * reader is left. The ends come from the descriptor's rights, which follow the access mode for
 * kernel pipes and FIFOs. A guest-only stdio pipe can have both rights, so its writer
 * supplies Readiness.poll when the last reader closes.
 */
function pipePollState(rightsBase: bigint, readiness: Readiness): number {
  const reading = (rightsBase & RIGHT_FD_READ) !== 0n
  let state = 0
  if (reading) {
    const queued = (readiness.nbytes ?? 0) > 0 || (readiness.readable && !readiness.hangup)
    if (queued) state |= POLLIN
    if (readiness.hangup) state |= POLLHUP
  }
  if ((rightsBase & RIGHT_FD_WRITE) === 0n) return state
  if (readiness.writable) state |= POLLOUT
  if (!reading && readiness.hangup) state |= POLLERR
  return state
}

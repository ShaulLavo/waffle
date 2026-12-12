import { SLOT_CLOSED, type SlotClosed } from "../../core/slot-closed.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { SharedSlotSnapshot } from "../kernel/slot-table.js"
import {
  NO_GRANT_REQUIREMENTS,
  carriesGrantRequirements,
  type GrantRequirement,
} from "./grant-requirements.js"
import { GRANT_REQUIREMENT_SLOTS, requestChangedState } from "./lane-layout.js"

/**
 * How many times one call runs at most when another image of the process keeps replacing the
 * descriptor it names. Past this the call answers what its last run answered.
 */
export const REPLACED_CALL_ATTEMPTS = 8

/** What the requests of the open call have done so far. */
const CallState = {
  /** No call is open: requests are not watched. */
  CLOSED: 0,
  OPEN: 1,
  /** The kernel refused a request because a slot it named now holds another description. */
  REPLACED: 1 << 1,
  /** A request that may change observable state completed. */
  EFFECTED: 1 << 2,
} as const

type SlotStatus = (fd: number) => SharedSlotSnapshot | SlotClosed | undefined

/**
 * One guest call (a WASI import) and the requests it makes on its lane: the WASI rights they run
 * under, and whether the call can run again when another image of the process replaced a
 * descriptor between the call naming it and the kernel starting a request on it.
 *
 * Linux's `fdget` binds a call to the description its descriptor number held when the call began;
 * a `dup2` or close in another thread after that does not fail the call. Here a call resolves the
 * number to the image's cached binding and each request names that slot's incarnation, so a
 * replacement in between makes the kernel refuse the request with `EBADF`. That refusal changed
 * nothing, so when no request of the call has changed state (`requestChangedState`), the
 * call runs again from the start: it resolves the number afresh and acts on the new description,
 * as if it began after the replacement. Once a request has changed state, running
 * the call again would repeat that effect (an exclusive create answering `EEXIST`, a write landing
 * twice), so the call answers the refusal instead.
 *
 * The scope sees only lane requests. Effects outside the lane (a direct pipe-ring or terminal
 * write, a socket send) are invisible to it, so it relies on no call making a grant-checked request
 * after one. Guest code run inside a call, such as a signal handler dispatched after the call's
 * effect, is the exception: it is a call of its own, and the outer call no longer runs again.
 */
export class CallScope {
  #state: number = CallState.CLOSED
  /** The WASI rights requests run under inside a `withGrantRights` scope. */
  #requirements: readonly GrantRequirement[] = NO_GRANT_REQUIREMENTS

  constructor(private readonly slotStatus: SlotStatus) {}

  /**
   * Run `run` with every request it makes authorized under `requirements` (at most
   * `GRANT_REQUIREMENT_SLOTS`): the kernel refuses a request unless each named slot's exact grant
   * holds its right. Slot bookkeeping requests are exempt (`carriesGrantRequirements`).
   */
  withGrantRights<T>(requirements: readonly GrantRequirement[], run: () => T): T {
    if (requirements.length > GRANT_REQUIREMENT_SLOTS) {
      throw new VfsErrnoError(Errno.EINVAL, "Too many grant requirements for one request")
    }
    const outer = this.#requirements
    this.#requirements = requirements
    try {
      return run()
    } finally {
      this.#requirements = outer
    }
  }

  /** The requirements a request with `opcode` runs under, published in its header. */
  requirementsFor(opcode: number): readonly GrantRequirement[] {
    return carriesGrantRequirements(opcode) ? this.#requirements : NO_GRANT_REQUIREMENTS
  }

  /** Whether a call is open, so its requests' replies must be noted. */
  get open(): boolean {
    return this.#state !== CallState.CLOSED
  }

  /**
   * Run `call` with `args` as one call, again while the kernel refused a request of it for a
   * replaced slot before any of its requests changed state, at most `REPLACED_CALL_ATTEMPTS`
   * times. A call made inside an open one is guest code the outer call ran after its own effect
   * (a signal handler), which the scope cannot see: it runs as its own call, under no grant
   * requirements until it sets its own, and the outer call resumes with its requirements and as
   * changed, so it never runs again.
   */
  run<Args extends unknown[], Result>(call: (args: Args) => Result, args: Args): Result {
    const outer = this.#state
    const outerRequirements = this.#requirements
    this.#requirements = NO_GRANT_REQUIREMENTS
    try {
      return this.#attempts(call, args)
    } finally {
      this.#state = outer === CallState.CLOSED ? CallState.CLOSED : outer | CallState.EFFECTED
      this.#requirements = outerRequirements
    }
  }

  #attempts<Args extends unknown[], Result>(call: (args: Args) => Result, args: Args): Result {
    for (let attempt = 1; ; attempt++) {
      this.#state = CallState.OPEN
      const result = call(args)
      const rerun = this.#state === (CallState.OPEN | CallState.REPLACED)
      if (!rerun || attempt === REPLACED_CALL_ATTEMPTS) return result
    }
  }

  /** Note one completed request of the open call, which answered `errno`. */
  note(opcode: number, flags: number, errno: number): void {
    if (errno === Errno.EBADF && this.#replaced(this.requirementsFor(opcode))) {
      this.#state |= CallState.REPLACED
      return
    }
    if (requestChangedState(opcode, flags, errno)) this.#state |= CallState.EFFECTED
  }

  /** Whether a slot a requirement names at a known incarnation now holds another, or none. */
  #replaced(requirements: readonly GrantRequirement[]): boolean {
    for (let i = 0; i < requirements.length; i++) {
      const { fd, incarnation } = requirements[i]!
      if (incarnation === 0) continue
      const status = this.slotStatus(fd)
      if (status === SLOT_CLOSED) return true
      if (status !== undefined && status.slotIncarnation !== incarnation) return true
    }
    return false
  }
}

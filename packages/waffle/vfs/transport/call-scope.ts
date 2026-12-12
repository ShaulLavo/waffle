import { atomicsExchange } from "../../proc/intrinsics/core.js"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  NO_GRANT_REQUIREMENTS,
  carriesGrantRequirements,
  type GrantRequirement,
} from "./grant-requirements.js"
import { CallHold, GRANT_REQUIREMENT_SLOTS, WORD_CALL_HOLD } from "./lane-layout.js"

/** The WASI grant scope of one synchronous operation on this lane. */
export class CallScope {
  #requirements: readonly GrantRequirement[] = NO_GRANT_REQUIREMENTS
  #published = false

  constructor(
    private readonly ctrl: Int32Array,
    private readonly wake: () => void,
  ) {}

  withGrantRights<T>(requirements: readonly GrantRequirement[], run: () => T): T {
    if (requirements.length > GRANT_REQUIREMENT_SLOTS) {
      throw new VfsErrnoError(Errno.EINVAL, "Too many grant requirements for one request")
    }
    const outer = this.#requirements
    // A signal handler enters after the interrupted operation ended. Its calls bind afresh.
    if (this.#published) this.#release()
    this.#requirements = requirements
    try {
      return run()
    } finally {
      this.#requirements = outer
      if (this.#published) this.#release()
    }
  }

  requirementsFor(opcode: number): readonly GrantRequirement[] {
    if (!carriesGrantRequirements(opcode)) return NO_GRANT_REQUIREMENTS
    if (this.#requirements.length !== 0) this.#published = true
    return this.#requirements
  }

  get scoped(): boolean {
    return this.#requirements.length > 0
  }

  holds(fd: number): boolean {
    for (let i = 0; i < this.#requirements.length; i++) {
      if (this.#requirements[i]!.fd === fd) return true
    }
    return false
  }

  #release(): void {
    this.#published = false
    const previous = atomicsExchange(this.ctrl, WORD_CALL_HOLD, CallHold.NONE)
    if (previous === CallHold.RETAINED) this.wake()
  }
}

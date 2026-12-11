import { Errno, VfsErrnoError } from "../errno.js"
import type { DescriptorBorrow, ProcessFdEntry, ProcessFdTable } from "../kernel/ofd.js"
import type { GrantRequirement } from "./grant-requirements.js"
import { CallHold, WORD_CALL_HOLD } from "./lane-layout.js"

/**
 * The kernel resolves a call's operands once, before any handler can await. As long as
 * the slots stay put, their references suffice. Only a close or replacement needs to
 * turn the borrow into retained OFDs. Each attachment owns at most one such borrow.
 */
export class LaneDescriptors implements DescriptorBorrow {
  readonly entries: ProcessFdEntry[] = []
  retained = false
  private table: ProcessFdTable | undefined
  private resultFd: number | undefined

  constructor(private readonly ctrl: Int32Array) {}

  /** A call can open a new file at its own directory's number after a sibling closed
   * the directory. Follow-up I/O names the new file. Its grant still comes from the directory. */
  opened(fd: number): void {
    if (this.retained && this.lookup(fd)) this.resultFd = fd
  }

  lookup(fd: number): ProcessFdEntry | undefined {
    if (this.resultFd === fd) return undefined
    for (const entry of this.entries) if (entry.fd === fd) return entry
    return undefined
  }

  authorize(fds: ProcessFdTable, requirements: readonly GrantRequirement[]): void {
    if (!this.table) {
      const entries = requirements.map(({ fd }) => fds.require(fd))
      for (const entry of entries) {
        if (!this.entries.includes(entry)) this.entries.push(entry)
      }
      this.table = fds
      fds.borrow(this)
      Atomics.store(this.ctrl, WORD_CALL_HOLD, CallHold.BORROWED)
    }
    for (const { fd, right, anyOf } of requirements) {
      const entry = this.entries.find((held) => held.fd === fd)
      if (fds !== this.table || !entry) throw new VfsErrnoError(Errno.EBADF, "Invalid call operand")
      fds.requireWasiRight(entry, right, anyOf)
    }
  }

  /** Race the guest's release. If it already returned, no reference is needed. Otherwise
   * the guest sees RETAINED and wakes the kernel even if it makes no further requests. */
  promote(): void {
    const previous = Atomics.compareExchange(
      this.ctrl,
      WORD_CALL_HOLD,
      CallHold.BORROWED,
      CallHold.RETAINED,
    )
    if (previous === CallHold.NONE) return this.release()
    if (previous === CallHold.RETAINED) return
    for (const entry of this.entries) entry.ofd.retain()
    this.retained = true
  }

  collect(): void {
    if (this.table && Atomics.load(this.ctrl, WORD_CALL_HOLD) === CallHold.NONE) this.release()
  }

  release(): void {
    this.table?.releaseBorrow(this)
    this.table = undefined
    this.resultFd = undefined
    this.entries.length = 0
    this.retained = false
  }
}

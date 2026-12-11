import { allocateSharedControl } from "../memory/control.ts"
import {
  Int32ArrayConstructor,
  objectFreeze,
  atomicsCompareExchange,
  atomicsLoad,
  sharedArrayBufferByteLength,
} from "./intrinsics.ts"
import { ProcessError, ProcessErrno } from "./types.ts"
/** Word indexes of the two counters. */
const ProcessIdentityCounter = objectFreeze({ PID: 0, JOB: 1 } as const)
/** One int32 per counter. */
const IDENTITY_BYTES = 8
/** The largest identity either namespace issues. */
const LAST_IDENTITY = 0x7fffffff
/**
 * The pid the fs kernel holds every FIFO pipe under: one registry row per root, never a process.
 * Pipes take no larger pid, so the allocator stops below it and no root may claim it.
 */
export const KERNEL_FIFO_HOLDER_PID = LAST_IDENTITY
/** The largest pid the allocator issues: pids stop below the kernel FIFO holder. */
const LAST_PID = KERNEL_FIFO_HOLDER_PID - 1
/** One past the largest pid issued, as Linux's `pid_max` reports its limit. */
export const PID_MAX = LAST_PID + 1
/** The largest identity each namespace issues. */
const LAST_ISSUED = objectFreeze([LAST_PID, LAST_IDENTITY] as const)
/** Two independent, monotonic namespaces shared by synchronous guest spawn stubs.
 * This module has no supervisor/worker imports, so a guest can reserve before proc loads.
 */
export class ProcessIdentityAllocator {
  readonly buffer: SharedArrayBuffer
  private readonly counters: Int32Array
  constructor(buffer = allocateSharedControl(IDENTITY_BYTES)) {
    if (sharedArrayBufferByteLength(buffer) !== IDENTITY_BYTES)
      throw new RangeError("process identity buffer must contain two words")
    this.buffer = buffer
    this.counters = new Int32ArrayConstructor(buffer)
  }
  pid(): number {
    return this.allocate(ProcessIdentityCounter.PID)
  }
  job(): number {
    return this.allocate(ProcessIdentityCounter.JOB)
  }
  hasJob(id: number): boolean {
    return (
      Number.isInteger(id) && id > 0 && id <= atomicsLoad(this.counters, ProcessIdentityCounter.JOB)
    )
  }
  observePid(id: number): void {
    this.observe(ProcessIdentityCounter.PID, id)
  }
  observeJob(id: number): void {
    this.observe(ProcessIdentityCounter.JOB, id)
  }
  private allocate(index: number): number {
    for (;;) {
      const current = atomicsLoad(this.counters, index)
      if (current < 0 || current >= LAST_ISSUED[index]!)
        throw new ProcessError(ProcessErrno.AGAIN, "process identity namespace exhausted")
      if (atomicsCompareExchange(this.counters, index, current, current + 1) === current)
        return current + 1
    }
  }
  private observe(index: number, id: number): void {
    if (!Number.isInteger(id) || id <= 0 || id > LAST_ISSUED[index]!)
      throw new RangeError("invalid process identity")
    for (;;) {
      const current = atomicsLoad(this.counters, index)
      if (current < 0) throw new RangeError("invalid process identity counter")
      if (current >= id || atomicsCompareExchange(this.counters, index, current, id) === current)
        return
    }
  }
}

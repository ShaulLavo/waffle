import { allocateSharedControl } from "../memory/control.ts";
import {
  Int32ArrayConstructor,
  objectFreeze,
  atomicsCompareExchange,
  atomicsLoad,
  sharedArrayBufferByteLength,
} from "./intrinsics.ts";
import { ProcessError, ProcessErrno } from "./types.ts";
/** Word indexes of the two counters. */
const ProcessIdentityCounter = objectFreeze({ PID: 0, JOB: 1 } as const);
/** Two independent, monotonic namespaces shared by synchronous guest spawn stubs.
 * This module has no supervisor/worker imports, so a guest can reserve before proc loads.
 */
export class ProcessIdentityAllocator {
  readonly buffer: SharedArrayBuffer;
  private readonly counters: Int32Array;
  constructor(buffer = allocateSharedControl(8)) {
    if (sharedArrayBufferByteLength(buffer) !== 8)
      throw new RangeError("process identity buffer must contain two words");
    this.buffer = buffer;
    this.counters = new Int32ArrayConstructor(buffer);
  }
  pid(): number {
    return this.allocate(ProcessIdentityCounter.PID);
  }
  job(): number {
    return this.allocate(ProcessIdentityCounter.JOB);
  }
  hasJob(id: number): boolean {
    return (
      Number.isInteger(id) && id > 0 && id <= atomicsLoad(this.counters, ProcessIdentityCounter.JOB)
    );
  }
  observePid(id: number): void {
    this.observe(ProcessIdentityCounter.PID, id);
  }
  observeJob(id: number): void {
    this.observe(ProcessIdentityCounter.JOB, id);
  }
  private allocate(index: number): number {
    for (;;) {
      const current = atomicsLoad(this.counters, index);
      if (current < 0 || current === 0x7fffffff)
        throw new ProcessError(ProcessErrno.AGAIN, "process identity namespace exhausted");
      if (atomicsCompareExchange(this.counters, index, current, current + 1) === current)
        return current + 1;
    }
  }
  private observe(index: number, id: number): void {
    if (!Number.isInteger(id) || id <= 0 || id > 0x7fffffff)
      throw new RangeError("invalid process identity");
    for (;;) {
      const current = atomicsLoad(this.counters, index);
      if (current < 0) throw new RangeError("invalid process identity counter");
      if (current >= id || atomicsCompareExchange(this.counters, index, current, id) === current)
        return;
    }
  }
}

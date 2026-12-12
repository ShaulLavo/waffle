import { RIGHT_FD_READ, RIGHT_POLL_FD_READWRITE } from "../../core/rights.js"
import type { DescriptorTable } from "../../core/descriptors.js"
import { PipeDirection } from "../../core/slot-kind.js"
import { ExecutionUnwind } from "../../core/unwind.js"
import { PipeEndpoint } from "../../proc/pipes.js"
import { controlWait } from "../../proc/control.js"
import { errorInstance } from "../../proc/start-diagnostic.js"
import {
  DataViewConstructor,
  dataViewGetUint32,
  isInstance,
  wasmMemoryBuffer,
} from "../../proc/intrinsics.js"
import { Result, type ResultCode } from "./cells.js"
import type { OperationWriter } from "./writer.js"

export { createOperationWriters } from "./writer.js"

type Poll = (...args: number[]) => number
const PIPE_READ_RIGHTS = RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE

function pollResult(result: number): ResultCode {
  if (result === 1) return Result.completed
  return result === 0 ? Result.signalPending : Result.pollError
}

function qualifyingPipe(
  memory: WebAssembly.Memory | undefined,
  descriptors: DescriptorTable,
  ptr: number,
): boolean {
  if (!memory) return false
  try {
    const subscription = new DataViewConstructor(wasmMemoryBuffer(memory), ptr >>> 0, 16)
    if (dataViewGetUint32(subscription, 0, true) !== 0) return false
    const descriptor = descriptors.get(dataViewGetUint32(subscription, 4, true))
    return (
      descriptor !== undefined &&
      (descriptor.rightsBase & PIPE_READ_RIGHTS) === PIPE_READ_RIGHTS &&
      isInstance(descriptor.resource, PipeEndpoint) &&
      descriptor.resource.mode === PipeDirection.READ
    )
  } catch {
    // The actual import owns validation and its error result.
    return false
  }
}

export function observePipePoll(options: {
  readonly writer: OperationWriter
  readonly entered: () => boolean
  readonly memory: () => WebAssembly.Memory | undefined
  readonly descriptors: DescriptorTable
  readonly checkActive: () => void
}) {
  const { writer, entered, memory, descriptors, checkActive } = options
  let qualified = false
  function pollObserved(
    poll: Poll,
    ptr: number,
    count: number,
    timeout: number,
    out: number,
  ): number {
    if (count !== 1 || timeout !== -1 || !entered() || !qualifyingPipe(memory(), descriptors, ptr))
      return poll(ptr, count, timeout, out)
    qualified = true
    try {
      const result = poll(ptr, count, timeout, out)
      writer.settle(pollResult(result))
      return result
    } catch (error) {
      // A fatal signal can reach the poll rescan after the wait guard has returned.
      writer.settle(errorInstance(error, ExecutionUnwind) ? Result.processStop : Result.pollError)
      throw error
    } finally {
      qualified = false
    }
  }
  return {
    wait(ms: number, word: Int32Array, expected: number): void {
      checkActive()
      if (qualified) writer.begin()
      controlWait(word, 0, expected, ms)
      checkActive()
    },
    wrap(poll: Poll): Poll {
      return (ptr, count, timeout, out) => pollObserved(poll, ptr!, count!, timeout!, out!)
    },
  }
}

import { parkLaneWaitCells, readWaitRegistration } from "../../core/control/park-lane.js"
import { ThreadImageWorkers } from "../threads-runtime-images.js"
import { check, deadline, until } from "../threads-runtime-regression-controls.js"
import { ThreadedProgram } from "./threaded-program.js"
import {
  execGate,
  execSuccessor,
  parkedExecSource,
  siblingCount,
  successorCode,
  successorEntered,
  successorPath,
} from "./thread-exec.js"

const source = parkedExecSource()
const successor = execSuccessor()

/** Resolve on the new program's first store, even if the host missed its notify. */
async function observeEntry(memory: WebAssembly.Memory): Promise<void> {
  const cells = new Int32Array(memory.buffer)
  const index = successorEntered / Int32Array.BYTES_PER_ELEMENT
  while (!Atomics.load(cells, index)) {
    const wake = await Atomics.waitAsync(cells, index, 0, 15_000).value
    if (wake === "timed-out") throw new Error("no entry receipt from successor")
  }
}

function parked(images: ThreadImageWorkers, count: number): boolean {
  if (images.started.size !== count || images.parkLanes.size !== count + 1) return false
  for (const [worker, lane] of images.parkLanes) {
    const wait = readWaitRegistration(parkLaneWaitCells(lane))
    if (!wait || (wait.address === execGate) === images.tids.has(worker)) return false
  }
  return true
}

/** Starts and finishes observations outside sibling construction and process cleanup. */
export async function parkedExec<T>(count: number, begin: () => () => T): Promise<T> {
  const program = new ThreadedProgram()
  const images = new ThreadImageWorkers()
  const restore = images.install()
  const entered = Promise.withResolvers<void>()
  images.onMemory = (memory) => {
    if (!images.memories.size) {
      Atomics.store(
        new Int32Array(memory.buffer),
        siblingCount / Int32Array.BYTES_PER_ELEMENT,
        count,
      )
      return
    }
    entered.resolve(observeEntry(memory))
  }
  try {
    const command = await program.start(source, undefined, [
      { path: successorPath, source: async () => successor },
    ])
    await until(() => parked(images, count), "exec caller and every sibling parked")
    const end = begin()
    images.signal(execGate)
    await deadline(entered.promise, "successor entry")
    const result = end()
    const { exit } = await program.settled(command)
    check(exit?.kind === "exited" && exit.code === successorCode, "successor failed")
    check(images.memories.size === 2 && images.images.size === count + 2, "unexpected image set")
    check(
      Array.from(images.images).every((image) => images.stopped.has(image)),
      "live image",
    )
    return result
  } finally {
    restore()
    await program.dispose()
  }
}

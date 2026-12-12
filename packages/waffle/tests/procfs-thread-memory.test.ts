import { afterEach, expect, test } from "bun:test"
import { parkLaneWaitCells, readWaitRegistration } from "../core/control/park-lane.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { ThreadedProgram } from "./fixtures/threaded-program.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { call, guestModule, i32, store, wait32 } from "./threads-guest-module.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

const PID = 64
const TID = 68
const RELEASE_MAIN = 72
const ALLOW_GROWTH = 76
const PREVIOUS_SIZE = 80
const REPORTED_PID = 84
const RELEASE_THREAD = 88
const SPAWN = 0
const PROCESS_ID = 1
const GROW_MEMORY = [0x40, 0]
const INITIAL_PAGES = 2
const EXTRA_PAGES = 3

// Main stays in a single supervised wait across both renders. Only the secondary image can
// observe memory.grow when it calls process_id before its second wait.
const source = guestModule({
  imports: [
    { module: "wasi", name: "thread-spawn", params: [0x7f] },
    { module: "runtime_proc", name: "process_id", params: [] },
  ],
  initial: store(PID, call(PROCESS_ID)).concat(
    store(TID, i32(0).concat(call(SPAWN))),
    wait32(RELEASE_MAIN),
  ),
  secondary: wait32(ALLOW_GROWTH).concat(
    store(PREVIOUS_SIZE, i32(EXTRA_PAGES).concat(GROW_MEMORY)),
    store(REPORTED_PID, call(PROCESS_ID)),
    wait32(RELEASE_THREAD),
  ),
})

function registration(workers: ThreadImageWorkers, secondary: boolean) {
  for (const [worker, lane] of workers.parkLanes) {
    if (workers.tids.has(worker) === secondary) return readWaitRegistration(parkLaneWaitCells(lane))
  }
  return null
}

const program = new ThreadedProgram()
afterEach(() => program.dispose())
useGlobalWorkerRestore(afterEach)

test(
  "statm sees secondary growth while the leader stays in the original supervised wait",
  async () => {
    const workers = new ThreadImageWorkers()
    const restore = workers.install()
    try {
      const command = await program.start(source)
      await eventually(() => registration(workers, false)?.address, RELEASE_MAIN)
      await eventually(() => registration(workers, true)?.address, ALLOW_GROWTH)
      const parked = registration(workers, false)
      expect(parked?.address).toBe(RELEASE_MAIN)
      const pid = workers.word(PID)
      const tid = workers.word(TID)
      expect(pid).toBeGreaterThan(0)
      expect(workers.started.has(tid)).toBe(true)
      const read = async () => {
        const bytes = await program.runtime.filesystem.readFile(`/proc/${pid}/statm`)
        return new TextDecoder().decode(bytes).trim().split(" ").map(Number)
      }
      expect(await read()).toEqual([INITIAL_PAGES, INITIAL_PAGES, 0, 0, 0, 0, 0])
      expect(registration(workers, false)).toEqual(parked)
      workers.signal(ALLOW_GROWTH)
      await eventually(() => registration(workers, true)?.address, RELEASE_THREAD)
      expect(workers.word(PREVIOUS_SIZE)).toBe(INITIAL_PAGES)
      expect(workers.word(REPORTED_PID)).toBe(pid)
      const grown = INITIAL_PAGES + EXTRA_PAGES
      expect(await read()).toEqual([grown, grown, 0, 0, 0, 0, 0])
      expect(registration(workers, false)).toEqual(parked)
      expect(registration(workers, true)?.address).toBe(RELEASE_THREAD)
      workers.signal(RELEASE_THREAD)
      await eventually(() => workers.retired(tid), true)
      expect(registration(workers, false)).toEqual(parked)
      workers.signal(RELEASE_MAIN)
      expect((await program.settled(command)).exit).toEqual({ kind: "exited", code: 0, status: 0 })
      expect(workers.images.size).toBe(2)
      for (const image of workers.images) expect(workers.stopped.has(image)).toBe(true)
      expect(workers.pendingBootstrap).toBe(false)
    } finally {
      restore()
    }
  },
  TEST_CAP_MS,
)

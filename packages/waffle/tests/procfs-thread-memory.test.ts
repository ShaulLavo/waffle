import { afterEach, expect, test } from "bun:test"
import {
  IMAGE_INACTIVE,
  ParkLaneWord,
  parkLaneWaitCells,
  readWaitRegistration,
} from "../core/control/park-lane.js"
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
const MAIN_BUSY = 92
const THREAD_BUSY = 96
const PARK_MAIN = 100
const PARK_THREAD = 104
const ALLOW_SPAWN = 108
const BEFORE_SPAWN = 112
const SPAWN = 0
const PROCESS_ID = 1
const GROW_MEMORY = [0x40, 0]
const INITIAL_PAGES = 2
const EXTRA_PAGES = 3

// Each image announces its entry, then spins on an atomic load until the page releases it.
const LOOP = [0x03, 0x40]
const ATOMIC_LOAD = [0xfe, 0x10, 2, 0]
const REPEAT_IF_ZERO = [0x45, 0x0d, 0, 0x0b]
function busy(entered: number, gate: number) {
  return store(entered, i32(1)).concat(LOOP, i32(gate), ATOMIC_LOAD, REPEAT_IF_ZERO)
}

// Main stays in a single supervised wait across both renders. Only the secondary image can
// observe memory.grow when it calls process_id before its second wait.
const source = guestModule({
  imports: [
    { module: "wasi", name: "thread-spawn", params: [0x7f] },
    { module: "runtime_proc", name: "process_id", params: [] },
  ],
  initial: store(PID, call(PROCESS_ID)).concat(
    busy(BEFORE_SPAWN, ALLOW_SPAWN),
    store(TID, i32(0).concat(call(SPAWN))),
    busy(MAIN_BUSY, PARK_MAIN),
    wait32(RELEASE_MAIN),
  ),
  secondary: busy(THREAD_BUSY, PARK_THREAD).concat(
    wait32(ALLOW_GROWTH),
    store(PREVIOUS_SIZE, i32(EXTRA_PAGES).concat(GROW_MEMORY)),
    store(REPORTED_PID, call(PROCESS_ID)),
    wait32(RELEASE_THREAD),
  ),
})

function registration(workers: ThreadImageWorkers, secondary: boolean) {
  for (const [worker, lane] of workers.parkLanes) {
    if (workers.tids.has(worker) !== secondary) continue
    if (Atomics.load(new Int32Array(lane), ParkLaneWord.ACTIVITY) < 0)
      return readWaitRegistration(parkLaneWaitCells(lane))
  }
  return null
}

const program = new ThreadedProgram()
// runtime.spawn adds one page-hosted command root. It has no executing guest.
const COMMAND_ROOT_TASKS = 1
const decoder = new TextDecoder()
const readText = async (path: string) =>
  decoder.decode(await program.runtime.filesystem.readFile(path))

/** proc(5) field 20, counting from field 3 after the final parenthesis in comm. */
const NUM_THREADS = 20 - 3

async function expectMembership(pid: number, images: number) {
  const path = `/proc/${pid}`
  const directory = await program.runtime.filesystem.lookup(`${path}/task`)
  if (directory?.kind !== "dir") throw new Error("missing task directory")
  const tids = Array.from(directory.children.keys())
  expect(tids).toHaveLength(images)
  expect(tids).toContain(String(pid))
  const stat = await readText(`${path}/stat`)
  expect(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[NUM_THREADS]).toBe(String(images))
  expect(await readText(`${path}/status`)).toContain(`Threads:\t${images}\n`)
  for (const tid of tids) {
    const status = await readText(`${path}/task/${tid}/status`)
    expect(status).toContain(`Tgid:\t${pid}\nPid:\t${tid}\n`)
    expect(status).toContain(`Threads:\t${images}\n`)
  }
  return tids
}

async function expectState(path: string, state: string) {
  const stat = await readText(`${path}/stat`)
  expect(stat.at(stat.lastIndexOf(")") + 2)).toBe(state[0]!)
  expect(await readText(`${path}/status`)).toContain(`State:\t${state}\n`)
}

async function expectTasks(pid: number, running: number, images: number) {
  const tasks = images + COMMAND_ROOT_TASKS
  expect((await readText("/proc/loadavg")).split(" ")[3]).toBe(`${running}/${tasks}`)
  expect(await readText("/proc/stat")).toContain(`\nprocs_running ${running}\n`)
  return expectMembership(pid, images)
}

afterEach(() => program.dispose())
useGlobalWorkerRestore(afterEach)

test(
  "shared images count once each and publish secondary growth while the leader stays parked",
  async () => {
    const workers = new ThreadImageWorkers()
    const restore = workers.install()
    try {
      const command = await program.start(source)
      await eventually(() => workers.memories.size, 1)
      await eventually(() => workers.word(BEFORE_SPAWN), 1)
      const pid = workers.word(PID)
      expect(pid).toBeGreaterThan(0)
      const leader = await expectTasks(pid, 1, 1)
      workers.signal(ALLOW_SPAWN)
      await eventually(() => workers.word(MAIN_BUSY), 1)
      await eventually(() => workers.word(THREAD_BUSY), 1)
      const siblings = await expectTasks(pid, 2, 2)
      const path = `/proc/${pid}`
      const sibling = siblings.find((id) => id !== String(pid))
      await expectState(path, "R (running)")
      workers.signal(PARK_MAIN)
      await eventually(() => registration(workers, false)?.address, RELEASE_MAIN)
      expect(await expectTasks(pid, 1, 2)).toEqual(siblings)
      await expectState(path, "S (sleeping)")
      await expectState(`${path}/task/${pid}`, "S (sleeping)")
      await expectState(`${path}/task/${sibling}`, "R (running)")
      workers.signal(PARK_THREAD)
      await eventually(() => registration(workers, true)?.address, ALLOW_GROWTH)
      expect(await expectTasks(pid, 0, 2)).toEqual(siblings)
      await expectState(`${path}/task/${sibling}`, "S (sleeping)")
      const parked = registration(workers, false)
      expect(parked?.address).toBe(RELEASE_MAIN)
      const tid = workers.word(TID)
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
      expect(await expectMembership(pid, 2)).toEqual(siblings)
      const grown = INITIAL_PAGES + EXTRA_PAGES
      expect(await read()).toEqual([grown, grown, 0, 0, 0, 0, 0])
      expect(registration(workers, false)).toEqual(parked)
      expect(registration(workers, true)?.address).toBe(RELEASE_THREAD)
      workers.signal(RELEASE_THREAD)
      await eventually(() => workers.retired(tid), true)
      expect(await expectTasks(pid, 0, 1)).toEqual(leader)
      expect(registration(workers, false)).toEqual(parked)
      await expectState(path, "S (sleeping)")
      workers.signal(RELEASE_MAIN)
      expect((await program.settled(command)).exit).toEqual({ kind: "exited", code: 0, status: 0 })
      expect(workers.images.size).toBe(2)
      for (const image of workers.images) expect(workers.stopped.has(image)).toBe(true)
      for (const lane of workers.parkLanes.values())
        expect(Atomics.load(new Int32Array(lane), ParkLaneWord.ACTIVITY)).toBe(IMAGE_INACTIVE)
      expect(workers.pendingBootstrap).toBe(false)
    } finally {
      restore()
      if (workers.memories.size === 1) {
        workers.signal(ALLOW_SPAWN)
        workers.signal(PARK_MAIN)
        workers.signal(PARK_THREAD)
      }
    }
  },
  TEST_CAP_MS,
)

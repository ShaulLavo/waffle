import { afterEach, expect, spyOn, test } from "bun:test"
import { enterClaimedReleases } from "../core/control/bootstrap-claim.js"
import { parkLaneStopAck } from "../core/control/park-lane.js"
import { JOB_STOP_ACK_FUTEX } from "../proc/signals.js"
import { createRuntime, type Runtime } from "../index.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { call, guestModule, i32, i64, notify, store, wait32 } from "./threads-guest-module.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

// Threaded Preview 1 programs on the default launcher: every thread is an image of its process,
// launched through the same Worker entry as the main image and mapping the same shared memory.

/** Where the guests below meet in shared memory. */
const FLAG = 64
/** A word nothing writes: a wait on it parks until the process ends. */
const NEVER = 68
/** Main sets it right before its own wait on `MAIN_NEVER`. */
const MAIN_PARKING = 72
/** Main's own never-written word, so no wake of the thread's wait reaches main's. */
const MAIN_NEVER = 76
/** Where main sums the answers of the spawns the page fails. */
const SPAWN_ANSWERS = 80
const SIGKILL = 9
const SIGSTOP = 19
const START_ARG = 7
const MAIN_EXIT = 5
const THREAD_EXIT = 9
const EAGAIN = 6
/** The owner's cap on one process's thread reservations. */
const MAX_PROCESS_THREADS = 4
const IMPORTS = [
  { module: "wasi", name: "thread-spawn", params: [0x7f] },
  { name: "proc_exit", params: [0x7f], result: false },
  { name: "poll_oneoff", params: [0x7f, 0x7f, 0x7f, 0x7f] },
]
const THREAD_SPAWN = 0
const PROC_EXIT = 1
const POLL_ONEOFF = 2
const LOCAL_GET = 0x20
const START_ARG_LOCAL = 1
const DROP = 0x1a
const I32_ADD = 0x6a
const UNREACHABLE = 0x00
const I32_LOAD = [0x28, 2, 0]
const I64_STORE = [0x37, 3, 0]
const store64 = (address: number, value: bigint) => i32(address).concat(i64(value), I64_STORE)

/** One relative monotonic clock subscription, an hour long, written where `poll_oneoff` reads it. */
const SUBSCRIPTION = 256
const EVENTS = 512
const EVENT_COUNT = 600
const CLOCK_ID = SUBSCRIPTION + 16
const CLOCK_TIMEOUT = SUBSCRIPTION + 24
const MONOTONIC = 1
const HOUR_NS = 3_600_000_000_000n
const pollAnHour = store(CLOCK_ID, i32(MONOTONIC)).concat(
  store64(CLOCK_TIMEOUT, HOUR_NS),
  i32(SUBSCRIPTION),
  i32(EVENTS),
  i32(1),
  i32(EVENT_COUNT),
  call(POLL_ONEOFF),
  [DROP],
)
/** The thread tells main it is about to block. */
const arrived = store(FLAG, i32(1)).concat(notify(FLAG))
const spawnThread = i32(START_ARG).concat(call(THREAD_SPAWN), [DROP])
/** Main spawns a thread, waits for it to arrive, and exits on its own. */
const exitAfterArrival = spawnThread.concat(wait32(FLAG), i32(MAIN_EXIT), call(PROC_EXIT))

let runtime: Runtime | undefined
afterEach(async () => {
  await runtime?.dispose()
  runtime = undefined
})
useGlobalWorkerRestore(afterEach)

type GuestInput = Parameters<typeof guestModule>[0]
type RuntimeOptions = Parameters<typeof createRuntime>[0]

/** Install the guest as `/bin/threaded` in a fresh runtime and start it. */
async function start(input: GuestInput, options?: RuntimeOptions) {
  const source = guestModule({ imports: IMPORTS, ...input })
  runtime = createRuntime(options)
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "threaded",
      programs: [{ path: "/bin/threaded", source: async () => source }],
    }),
  ])
  return runtime.spawn("/bin/threaded", [])
}

/** The command's result once every image stopped and passed the images fence. */
async function settled(command: Awaited<ReturnType<typeof start>>) {
  const result = await command.result
  const owner = runtime!
  const retired = () =>
    owner.sharedMemory
      .snapshot()
      .sharedGuests.every((backing) => backing.phase === "awaiting-collection")
  await eventually(retired, true)
  return result
}

async function spawn(input: GuestInput, options?: RuntimeOptions) {
  return settled(await start(input, options))
}

/** The thread ids of the operation diagnostics rows `rows` names, in order. */
function diagnosticTids(rows: "owned" | "departed"): string {
  const diagnostics = runtime!.operationDiagnostics()
  if (diagnostics.status !== "recording") return diagnostics.status
  return diagnostics[rows].map(({ tid }) => tid).join()
}
const run = async (input: Parameters<typeof guestModule>[0]) => (await spawn(input)).exit

test("a thread the main image spawns runs in the process's shared memory", async () => {
  // The thread publishes its start argument; main joins on it and exits with it.
  const exit = await run({
    initial: spawnThread.concat(wait32(FLAG), i32(FLAG), I32_LOAD, call(PROC_EXIT)),
    secondary: store(FLAG, [LOCAL_GET, START_ARG_LOCAL]).concat(notify(FLAG)),
  })
  expect(exit).toMatchObject({ kind: "exited", code: START_ARG })
})

test("a thread blocked in poll_oneoff ends with its process", async () => {
  const exit = await run({ initial: exitAfterArrival, secondary: arrived.concat(pollAnHour) })
  expect(exit).toMatchObject({ kind: "exited", code: MAIN_EXIT })
})

test("operation diagnostics record a thread blocked at exit as departed with its tid", async () => {
  // A detached thread still asleep in poll_oneoff when main exits, as dd's alarm thread is.
  const { exit } = await spawn(
    { initial: exitAfterArrival, secondary: arrived.concat(pollAnHour) },
    { observeOperations: true },
  )
  expect(exit).toMatchObject({ kind: "exited", code: MAIN_EXIT })
  const diagnostics = runtime!.operationDiagnostics()
  if (diagnostics.status !== "recording") throw new Error(`diagnostics ${diagnostics.status}`)
  expect(diagnostics.owned).toEqual([])
  // Both images of the one process: main, then the thread that departed with it.
  expect(diagnostics.departed.map(({ tid }) => tid)).toEqual([1, 2])
  expect(new Set(diagnostics.departed.map(({ pid }) => pid)).size).toBe(1)
})

test("operation diagnostics keep a running thread's row owned until its Worker stops", async () => {
  const command = await start(
    { initial: spawnThread.concat(wait32(NEVER)), secondary: arrived.concat(wait32(NEVER)) },
    { observeOperations: true },
  )
  await eventually(() => diagnosticTids("owned"), "1,2")
  expect((await command.kill()).exit).toMatchObject({ kind: "signaled", code: SIGKILL })
  await settled(command)
  expect(diagnosticTids("owned")).toBe("")
  expect(diagnosticTids("departed")).toBe("1,2")
})

test("a kill wakes every image parked in a memory wait, so each unwinds", async () => {
  const workers = new ThreadImageWorkers()
  const restore = workers.install()
  try {
    const command = await start({
      initial: spawnThread.concat(wait32(FLAG), store(MAIN_PARKING, i32(1)), wait32(MAIN_NEVER)),
      secondary: arrived.concat(wait32(NEVER)),
    })
    await eventually(() => workers.memories.size === 1 && workers.word(MAIN_PARKING), 1)
    expect((await command.kill()).exit).toMatchObject({ kind: "signaled", code: SIGKILL })
    await settled(command)
    // Each image's guest left its wait and reported its end; none had to be stopped mid-wait.
    expect(workers.images.size).toBe(2)
    expect(workers.finished.size).toBe(2)
  } finally {
    restore()
  }
})

test("a thread stopped inside its lane's releases is reported, and its exit proof frees the backing", async () => {
  const workers = new ThreadImageWorkers()
  const restore = workers.install()
  const errors = spyOn(console, "error").mockImplementation(() => {})
  try {
    const command = await start({
      initial: spawnThread.concat(wait32(NEVER)),
      secondary: arrived.concat(wait32(NEVER)),
    })
    await eventually(() => workers.memories.size === 1 && workers.word(FLAG), 1)
    // The thread's lane claimed a reply's releases and never ran them.
    const [claim] = workers.claims.values()
    expect(enterClaimedReleases(new Int32Array(claim!))).toBe(true)
    expect((await command.kill()).exit).toMatchObject({ kind: "signaled", code: SIGKILL })
    // The backing retires on the thread Worker's exit proof, lost releases or not.
    await settled(command)
    expect(errors.mock.calls.flat().join("\n")).toContain("stopped inside its lane's releases")
  } finally {
    errors.mockRestore()
    restore()
  }
})

test("a kill throws every image of a stopped process out of its stop park", async () => {
  const workers = new ThreadImageWorkers()
  const restore = workers.install()
  try {
    const command = await start({
      initial: spawnThread.concat(wait32(FLAG), store(MAIN_PARKING, i32(1)), wait32(MAIN_NEVER)),
      secondary: arrived.concat(wait32(NEVER)),
    })
    await eventually(() => workers.memories.size === 1 && workers.word(MAIN_PARKING), 1)
    await command.signal(SIGSTOP)
    const acks = () =>
      Array.from(workers.parkLanes.values(), (lane) => Atomics.load(parkLaneStopAck(lane), 0))
    // Each sleeping waiter acknowledges the stop where it sleeps.
    await eventually(() => acks().join(), [JOB_STOP_ACK_FUTEX, JOB_STOP_ACK_FUTEX].join())
    // Woken while stopped, each wait parks on the job stop and acknowledges its token.
    expect(workers.wake32(MAIN_NEVER) + workers.wake32(NEVER)).toBe(2)
    await eventually(() => acks().filter((ack) => ack > 0).length, 2)
    expect((await command.kill()).exit).toMatchObject({ kind: "signaled", code: SIGKILL })
    await settled(command)
    // The claimed kill unwound each guest out of its park; none was ended while parked.
    expect(workers.finished.size).toBe(2)
  } finally {
    restore()
  }
})

/** Page faults before a thread image runs: each fails its spawn with EAGAIN. */
const LAUNCH_FAULTS = [
  [
    "cannot be constructed",
    (workers: ThreadImageWorkers) => (workers.refusedConstructions = MAX_PROCESS_THREADS),
  ],
  [
    "cannot be posted its start",
    (workers: ThreadImageWorkers) => (workers.refusedThreadPosts = MAX_PROCESS_THREADS),
  ],
] as const

test.each(LAUNCH_FAULTS)(
  "a thread whose Worker %s answers EAGAIN and drops its reservation",
  async (_fault, inject) => {
    const workers = new ThreadImageWorkers()
    inject(workers)
    const restore = workers.install()
    const errors = spyOn(console, "error").mockImplementation(() => {})
    try {
      // As many spawns as the process may hold reservations for, each failed by the page, then
      // one more: a reservation kept by any failed spawn would refuse it.
      const failed = Array.from({ length: MAX_PROCESS_THREADS }, () =>
        i32(START_ARG).concat(call(THREAD_SPAWN), [I32_ADD]),
      ).flat()
      const { exit } = await spawn({
        initial: store(SPAWN_ANSWERS, i32(0).concat(failed)).concat(
          spawnThread,
          wait32(FLAG),
          i32(FLAG),
          I32_LOAD,
          call(PROC_EXIT),
        ),
        secondary: store(FLAG, [LOCAL_GET, START_ARG_LOCAL]).concat(notify(FLAG)),
      })
      expect(workers.word(SPAWN_ANSWERS)).toBe(-EAGAIN * MAX_PROCESS_THREADS)
      expect(exit).toMatchObject({ kind: "exited", code: START_ARG })
      // The page reported each injected fault and nothing else: no step of a failed launch ran twice.
      const reports = errors.mock.calls.map((call) => call.map(String).join(" "))
      expect(reports).toHaveLength(MAX_PROCESS_THREADS)
      for (const report of reports) expect(report).toContain("refused")
    } finally {
      errors.mockRestore()
      restore()
    }
  },
)

test("a thread blocked in a memory wait ends with its process", async () => {
  const exit = await run({ initial: exitAfterArrival, secondary: arrived.concat(wait32(NEVER)) })
  expect(exit).toMatchObject({ kind: "exited", code: MAIN_EXIT })
})

test("proc_exit in a thread ends the whole process with its status", async () => {
  const exit = await run({
    initial: spawnThread.concat(wait32(NEVER)),
    secondary: i32(THREAD_EXIT).concat(call(PROC_EXIT)),
  })
  expect(exit).toMatchObject({ kind: "exited", code: THREAD_EXIT })
})

test("a trap in a thread ends the whole process as a trap in its main thread does", async () => {
  const trapped = await spawn({
    initial: spawnThread.concat(wait32(NEVER)),
    secondary: [UNREACHABLE],
  })
  await runtime?.dispose()
  const mainTrapped = await spawn({ initial: [UNREACHABLE] })
  expect(trapped.exit).toEqual(mainTrapped.exit)
  // Each wrote its trap diagnostic before the process's filesystem was revoked.
  const stderr = (result: typeof trapped) => new TextDecoder().decode(result.stderr.bytes)
  expect(stderr(mainTrapped)).toContain("RuntimeError")
  expect(stderr(trapped)).toContain("RuntimeError")
})

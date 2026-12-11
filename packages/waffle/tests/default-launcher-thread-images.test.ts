import { afterEach, expect, test } from "bun:test"
import { createRuntime, type Runtime } from "../index.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { call, guestModule, i32, i64, notify, store, wait32 } from "./threads-guest-module.js"

// Threaded Preview 1 programs on the default launcher: every thread is an image of its process,
// launched through the same Worker entry as the main image and mapping the same shared memory.

/** Where the guests below meet in shared memory. */
const FLAG = 64
/** A word nothing writes: a wait on it parks until the process ends. */
const NEVER = 68
const START_ARG = 7
const MAIN_EXIT = 5
const THREAD_EXIT = 9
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

async function spawn(input: Parameters<typeof guestModule>[0]) {
  const source = guestModule({ imports: IMPORTS, ...input })
  runtime = createRuntime()
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "threaded",
      programs: [{ path: "/bin/threaded", source: async () => source }],
    }),
  ])
  const result = await runtime.spawn("/bin/threaded", []).result
  // Every image stopped and passed the images fence before the backing retires.
  const owner = runtime
  const retired = () =>
    owner.sharedMemory
      .snapshot()
      .sharedGuests.every((backing) => backing.phase === "awaiting-collection")
  await eventually(retired, true)
  return result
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

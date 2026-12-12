import { afterEach, beforeEach, expect, test } from "bun:test"
import { PAGE_BYTES } from "../memory/reservations.js"

import {
  ParkLaneWord,
  parkLaneStopAck,
  PermitState,
  WAIT32_BYTES,
  WAIT64_BYTES,
} from "../core/control/park-lane.js"
import { RuntimeSignalMode } from "../core/control/signal-restart.js"
import { EAGAIN, EINVAL } from "../core/control/errno.js"
import { RunState } from "../proc/directory/admission.js"
import { hasWaitStopEvent, selectOutcome } from "../proc/outcome.js"
import { JOB_STOP_ACK_FUTEX } from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import { WORD_ATTACH_GENERATION, WORD_REQUEST_INCARNATION } from "../vfs/transport/lane-layout.js"
import { Gate, LaunchObserver } from "./fixtures/launch-observer.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import {
  DONE,
  GO,
  MAIN_READY,
  NEVER,
  READY,
  SIGINFO,
  WORD64,
  awaitWord,
  keep,
  loaded,
  set,
  spawnThread,
  threaded,
  answer,
} from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

let launch: LaunchObserver
beforeEach(() => {
  launch = new LaunchObserver()
})
afterEach(() => launch.dispose())
useGlobalWorkerRestore(afterEach)

const ENTERED = 128
const STARTED = 132
const FINISHED = 136
const EXIT_CODE = 27
const word = (address: number) => launch.images.word(address)
const started = () => word(STARTED)
const didEnter = () => word(ENTERED)
const startSection = (body: string) =>
  threaded(
    [set(MAIN_READY), spawnThread(), awaitWord(DONE)].join("\n"),
    set(ENTERED),
    "",
    `(func $init (if ${loaded(MAIN_READY)} (then ${set(STARTED)} ${body} ${set(FINISHED)}))) (start $init)`,
  )

test(
  "a job stop before admission keeps the start section behind the permit until continue",
  async () => {
    const command = await launch.start(await startSection(""), Gate.ADMISSION)
    expect(launch.held()).toBe(true)
    const connection = launch.sibling!.filesystem
    const ctrl = new Int32Array(connection.sab)
    await eventually(() => Atomics.load(ctrl, WORD_ATTACH_GENERATION), connection.attachGeneration!)
    await siblingParked()
    // The filesystem is ready, but the pending sibling cannot adopt the main image's slots.
    expect(Atomics.load(ctrl, WORD_REQUEST_INCARNATION)).toBe(0)
    await command.signal(Signal.SIGSTOP)
    launch.release()
    // A second signal traverses the same owner channel after the admission request.
    await command.signal(Signal.SIGSTOP)
    expect(launch.permit).toBe(PermitState.PENDING)
    expect(started()).toBe(0)
    await command.signal(Signal.SIGCONT)
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
    expect([started(), word(FINISHED), didEnter()]).toEqual([1, 1, 1])
  },
  TEST_CAP_MS,
)

/** Observe the actual park with a harmless wake. The held gate prevents forward progress. */
function siblingParked() {
  const lane = new Int32Array(launch.sibling!.parkLane!)
  return eventually(() => Atomics.notify(lane, ParkLaneWord.PARK, 1), 1)
}

async function heldAttachment(source: Uint8Array<ArrayBuffer>) {
  const command = await launch.start(source, Gate.ATTACH)
  expect(launch.held()).toBe(true)
  await eventually(() => launch.permit, PermitState.GRANTED)
  await siblingParked()
  return command
}

function expectNoEntry() {
  expect([started(), word(FINISHED), didEnter(), launch.images.started.size]).toEqual([0, 0, 0, 0])
}

function expectRetired() {
  expect(launch.images.pendingBootstrap).toBe(false)
  expect(launch.images.finished.size).toBe(2)
  for (const image of launch.images.images) expect(launch.images.stopped.has(image)).toBe(true)
  for (const backing of launch.program.backings()) {
    expect(backing.fence).toBe("passed")
    expect(backing.aliases).toMatchObject({ reserved: 0, retained: 0, transferred: 0 })
  }
}

test(
  "a granted sibling acknowledges a stop while its filesystem attachment is held",
  async () => {
    const command = await heldAttachment(await startSection(""))
    await command.signal(Signal.SIGSTOP)
    try {
      // The owner stores STOPPED before publishing the wait event.
      await eventually(() => hasWaitStopEvent(launch.signals.outcome), true)
      expect(launch.state).toBe(RunState.STOPPED)
      const ack = (buffer: SharedArrayBuffer) => Atomics.load(parkLaneStopAck(buffer), 0)
      const token = ack(launch.main!.parkLane!)
      expect(token).toBeGreaterThan(0)
      expect(ack(launch.sibling!.parkLane!)).toBe(token)
      expect(launch.held()).toBe(true)
      expectNoEntry()
      await command.signal(Signal.SIGCONT)
      await eventually(() => ack(launch.sibling!.parkLane!), 0)
      await siblingParked()
      expectNoEntry()
    } finally {
      launch.release()
    }
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
    expect([started(), word(FINISHED), didEnter()]).toEqual([1, 1, 1])
    expectRetired()
  },
  TEST_CAP_MS,
)

test(
  "a kill wakes a stopped sibling before its filesystem attachment arrives",
  async () => {
    const command = await heldAttachment(await startSection(""))
    await command.signal(Signal.SIGSTOP)
    await eventually(() => launch.state, RunState.STOPPED)
    const killed = command.kill()
    try {
      await eventually(() => launch.images.returned.size, 1)
      expect(launch.held()).toBe(true)
      expectNoEntry()
    } finally {
      launch.release()
    }
    await killed
    expect((await launch.program.settled(command)).exit).toMatchObject({
      kind: "signaled",
      code: Signal.SIGKILL,
    })
    expectNoEntry()
    expectRetired()
  },
  TEST_CAP_MS,
)

test.each([
  { reason: "a superseded attachment", release: () => launch.supersedeAttachment() },
  { reason: "a stale creator", release: () => launch.invalidateCreator() },
])(
  "$reason refuses only that sibling before guest entry",
  async ({ release }) => {
    const source = await threaded(
      [set(MAIN_READY), keep(0, "(call $thread_spawn (i32.const 0))"), set(READY)].join("\n"),
      set(ENTERED),
      "",
      `(func $init (if ${loaded(MAIN_READY)} (then ${set(STARTED)}))) (start $init)`,
    )
    const command = await heldAttachment(source)
    release()
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
    expect([word(answer(0)), word(READY)]).toEqual([-EAGAIN, 1])
    expectNoEntry()
    expectRetired()
  },
  TEST_CAP_MS,
)

test.each([Gate.BOOTSTRAP, Gate.READY])(
  "exit at %s prevents the next guest effect",
  async (gate) => {
    const command = await launch.start(await startSection(""), gate)
    await eventually(() => launch.held(), true)
    await eventually(() => launch.permit, PermitState.GRANTED)
    const expected = gate === Gate.READY ? 1 : 0
    expect([started(), word(FINISHED), didEnter()]).toEqual([expected, expected, 0])
    // Select the terminal outcome synchronously while the message is still held. The
    // following kill drives normal teardown even if the image never entered user code.
    const winner = { kind: "signaled", code: Signal.SIGKILL } as const
    expect(selectOutcome(launch.signals.outcome, winner)).toMatchObject(winner)
    const killed = command.kill()
    launch.release()
    expect((await killed).exit).toMatchObject({ kind: "signaled", code: Signal.SIGKILL })
    await launch.program.settled(command)
    expect([started(), word(FINISHED), didEnter()]).toEqual([expected, expected, 0])
  },
  TEST_CAP_MS,
)

test(
  "a sibling proc_exit inside its start section ends the process without a ready report",
  async () => {
    const command = await launch.start(
      await startSection(`(call $proc_exit (i32.const ${EXIT_CODE}))`),
    )
    expect((await launch.program.settled(command)).exit).toMatchObject({
      kind: "exited",
      code: EXIT_CODE,
    })
    expect([started(), word(FINISHED), didEnter()]).toEqual([1, 0, 0])
    expect(launch.images.started.size).toBe(0)
  },
  TEST_CAP_MS,
)

test(
  "a job stop during a sibling's start section includes the blocked spawn caller",
  async () => {
    const command = await launch.start(await startSection(awaitWord(GO)))
    const ack = (lane: SharedArrayBuffer) => Atomics.load(parkLaneStopAck(lane), 0)
    await eventually(() => launch.waitOf(launch.sibling!)?.address, GO)
    expect([started(), word(FINISHED), didEnter()]).toEqual([1, 0, 0])
    await command.signal(Signal.SIGSTOP)
    // Wake the started image out of the futex. It must acknowledge this stop without
    // returning from its start section or posting the start report main is waiting for.
    launch.images.signal(GO)
    await eventually(() => ack(launch.sibling!.parkLane!) > 0, true)
    expect(launch.images.started.size).toBe(0)
    expect([word(FINISHED), didEnter()]).toEqual([0, 0])
    const quorum = () =>
      JSON.stringify({
        main: ack(launch.main!.parkLane!) !== 0,
        thread: ack(launch.sibling!.parkLane!) !== 0,
        state: launch.state,
        reported: hasWaitStopEvent(launch.signals.outcome),
      })
    try {
      await eventually(
        quorum,
        JSON.stringify({ main: true, thread: true, state: RunState.STOPPED, reported: true }),
      )
    } finally {
      await command.signal(Signal.SIGCONT)
      expect((await launch.program.settled(command)).exit).toMatchObject({
        kind: "exited",
        code: 0,
      })
    }
    expect([word(FINISHED), didEnter()]).toEqual([1, 1])
  },
  TEST_CAP_MS,
)

test.each([WAIT32_BYTES, WAIT64_BYTES])(
  "stop and continue preserve a %i-byte wait until terminal revoke",
  async (width) => {
    const source = await threaded(
      [spawnThread(), awaitWord(NEVER)].join("\n"),
      `(drop (memory.atomic.wait${width * 8} (i32.const ${WORD64}) (i${width * 8}.const 0) (i64.const -1)))`,
    )
    const command = await launch.start(source)
    const registration = () => launch.waitOf(launch.sibling!)
    await eventually(() => registration()?.width, width)
    await eventually(() => launch.waitOf(launch.main!)?.address, NEVER)
    // Registration is published before the wait becomes eligible for the stop quorum.
    for (const lane of launch.images.parkLanes.values())
      await eventually(() => Atomics.load(parkLaneStopAck(lane), 0), JOB_STOP_ACK_FUTEX)
    const before = registration()
    expect(before?.address).toBe(WORD64)
    await command.signal(Signal.SIGSTOP)
    await eventually(() => launch.state, RunState.STOPPED)
    await command.signal(Signal.SIGCONT)
    await eventually(() => launch.state, RunState.RUNNING)
    expect(registration()).toEqual(before)
    expect(word(DONE)).toBe(0)
    await command.kill()
    expect((await launch.program.settled(command)).exit).toMatchObject({
      kind: "signaled",
      code: Signal.SIGKILL,
    })
    expect(launch.images.finished.size).toBe(2)
    expect(word(DONE)).toBe(0)
  },
  TEST_CAP_MS,
)

test(
  "a sibling discards its raise and cannot claim a caught signal pending unblocked for main",
  async () => {
    const usr = Signal.SIGUSR1
    const signal = (mode: number) => `(call $signal (i32.const ${usr}) (i32.const ${mode}))`
    const claim = `(call $claim_signal (i32.const ${SIGINFO}))`
    const command = await launch.start(
      await threaded(
        [
          keep(0, signal(RuntimeSignalMode.HANDLE)),
          spawnThread(),
          awaitWord(READY),
          keep(2, claim),
          set(MAIN_READY),
          awaitWord(DONE),
          keep(4, claim),
          keep(5, claim),
        ].join("\n"),
        [keep(1, signal(RuntimeSignalMode.RAISE)), set(READY), awaitWord(GO), keep(3, claim)].join(
          "\n",
        ),
      ),
    )
    await eventually(() => word(MAIN_READY), 1)
    await command.signal(usr)
    launch.images.signal(GO)
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
    expect(Array.from({ length: 6 }, (_, i) => word(answer(i)))).toEqual([0, 0, 0, -EINVAL, usr, 0])
  },
  TEST_CAP_MS,
)

test(
  "a returning thread drops only its alias, then main exit fences the one declared maximum",
  async () => {
    const command = await launch.start(
      await threaded([spawnThread(), awaitWord(NEVER)].join("\n"), awaitWord(GO)),
    )
    await eventually(() => launch.waitOf(launch.sibling!)?.address, GO)
    const backings = () => launch.program.backings()
    const active = backings().filter(({ aliases }) => aliases.transferred === 2)
    expect(active).toHaveLength(1)
    const id = active[0]!.id
    const current = () => backings().find((backing) => backing.id === id)
    const maximum = 512 * PAGE_BYTES
    expect(current()).toMatchObject({
      chargedBytes: maximum,
      initialPages: 2,
      actualMaximumPages: 512,
      fence: "pending",
    })
    launch.images.signal(GO)
    await eventually(() => current()?.aliases.transferred, 1)
    expect(current()).toMatchObject({
      chargedBytes: maximum,
      aliases: { reserved: 0, retained: 0 },
      fence: "pending",
    })
    launch.images.signal(NEVER)
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
    expect(current()).toMatchObject({
      chargedBytes: maximum,
      aliases: { transferred: 0, retained: 0 },
      fence: "passed",
      phase: "awaiting-collection",
    })
  },
  TEST_CAP_MS,
)

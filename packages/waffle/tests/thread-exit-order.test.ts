import { afterEach, beforeEach, expect, test } from "bun:test"
import { SlotKind } from "../core/slot-kind.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { F_SETLK, F_OFD_GETLK, F_WRLCK, LOCK_CONFLICT_PID } from "../core/wasi/lock-commands.js"
import { ArbiterState, readArbiter } from "../proc/directory/arbiter.js"
import { selectOutcome } from "../proc/outcome.js"
import { Signal } from "../proc/types.js"
import {
  pinSharedSlot,
  readSharedSlot,
  SlotAccess,
  unpinSharedSlot,
} from "../vfs/kernel/slot-table.js"
import { PIN_DESC_NONE, WORD_PIN_DESC_ID } from "../vfs/transport/lane-layout.js"
import { LaunchObserver } from "./fixtures/launch-observer.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import {
  GO,
  WORD64,
  MAIN_READY,
  NEVER,
  READY,
  MAIN_FD,
  PIPE,
  MAIN_IOV,
  MAIN_COUNT,
  PATHS,
  answer,
  awaitWord,
  bytes,
  iovec,
  keep,
  loaded,
  openCreating,
  set,
  spawnThread,
  threaded,
} from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

let launch: LaunchObserver
beforeEach(() => {
  launch = new LaunchObserver()
})
afterEach(() => launch.dispose())
useGlobalWorkerRestore(afterEach)

const WRITE_END = PIPE + 4
const DUP_EXACT = 2
const EXIT_CODE = 31
const word = (address: number) => launch.images.word(address)
const pipe = keep(0, `(call $pipe (i32.const ${PIPE}))`)
const exit = `(call $proc_exit (i32.const ${EXIT_CODE}))`
const change = {
  CLOSE: "close",
  DUP: "dup2",
} as const

// Hold the pin in the real sibling's lane while it sleeps. The test stands in for a direct
// operation between pin and unpin. The guest in main performs the actual close or replacement.
for (const op of [change.CLOSE, change.DUP]) {
  test.each([
    ["process exit", true],
    ["explicit unpin", false],
  ] as const)(
    `T-I8: ${op} commits with a live sibling pin held until %s`,
    async (_label, exitFirst) => {
      const close = `(call $fd_close ${loaded(WRITE_END)})`
      const dup = `(call $dup ${loaded(PIPE)} ${loaded(WRITE_END)} (i32.const ${DUP_EXACT}))`
      const source = await threaded(
        [
          spawnThread(),
          pipe,
          set(READY),
          awaitWord(GO),
          keep(1, op === change.CLOSE ? close : dup),
          set(MAIN_READY),
          awaitWord(NEVER),
          exit,
        ].join("\n"),
        awaitWord(WORD64),
        {
          imports: '(import "runtime_proc" "fd_dup" (func $dup (param i32 i32 i32) (result i32)))',
        },
      )
      const command = await launch.start(source)
      await eventually(() => word(READY), 1)
      await eventually(() => launch.waitOf(launch.sibling!)?.address, WORD64)
      await eventually(() => launch.pipes.length, 1)
      const ring = launch.pipes[0]!
      const fd = word(WRITE_END)
      const sibling = launch.sibling!.filesystem
      const slots = new Int32Array(sibling.slotTable)
      const lane = new Int32Array(sibling.sab)
      expect(word(answer(0))).toBe(0)
      expect(ring.eof()).toBe(false)
      const pin = pinSharedSlot(slots, fd, lane, WORD_PIN_DESC_ID, SlotKind.PIPE, SlotAccess.WRITE)
      expect(pin).toBeDefined()
      try {
        launch.images.signal(GO)
        await eventually(() => word(MAIN_READY), 1)
        expect(word(answer(1))).toBe(op === change.CLOSE ? 0 : fd)
        expect(readSharedSlot(slots, fd)?.descId).toBe(
          op === change.CLOSE ? undefined : readSharedSlot(slots, word(PIPE))!.descId,
        )
        expect(Atomics.load(lane, WORD_PIN_DESC_ID)).toBe(pin!.descId)
        expect(ring.eof()).toBe(false)
        if (!exitFirst) {
          unpinSharedSlot(lane, WORD_PIN_DESC_ID)
          await eventually(() => ring.eof(), true)
        }
        launch.images.signal(NEVER)
        expect((await launch.program.settled(command)).exit).toMatchObject({
          kind: "exited",
          code: EXIT_CODE,
        })
        await eventually(() => Atomics.load(lane, WORD_PIN_DESC_ID), PIN_DESC_NONE)
        await eventually(() => ring.closed, true)
      } finally {
        if (Atomics.load(lane, WORD_PIN_DESC_ID) === pin!.descId)
          unpinSharedSlot(lane, WORD_PIN_DESC_ID)
      }
    },
    TEST_CAP_MS,
  )
}

const CONFLICT = 3120
const PAYLOAD = 4096
const CAPACITY = 65536
const lock = (cmd: number) =>
  `(call $lock ${loaded(MAIN_FD)} (i32.const ${cmd}) (i32.const ${F_WRLCK}) (i32.const 0) (i64.const 0) (i64.const 0) (i32.const ${CONFLICT}))`
const write = `(call $fd_write ${loaded(WRITE_END)} (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))`

// The first write fills the ring. The second cannot return until something reads or the
// process ends. A second ticket on the full ring proves main entered that write.
test.each([
  ["proc_exit", false],
  ["SIGKILL", true],
] as const)(
  "T-I9: %s wins while main holds a lock during a blocked write",
  async (_label, killFirst) => {
    const source = await threaded(
      [
        bytes(PATHS, "f"),
        keep(1, openCreating(PATHS, 1, RIGHT_FD_READ | RIGHT_FD_WRITE, MAIN_FD)),
        keep(2, lock(F_SETLK)),
        pipe,
        spawnThread(),
        iovec(MAIN_IOV, PAYLOAD, CAPACITY),
        keep(3, write),
        iovec(MAIN_IOV, PAYLOAD, 1),
        keep(5, write),
        set(MAIN_READY),
      ].join("\n"),
      [awaitWord(GO), keep(4, lock(F_OFD_GETLK)), set(READY), awaitWord(NEVER), exit].join("\n"),
      {
        imports:
          '(import "runtime_fs" "fd_lock" (func $lock (param i32 i32 i32 i32 i64 i64 i32) (result i32)))',
      },
    )
    const command = await launch.start(source)
    await eventually(() => launch.pipes.length, 1)
    const ring = launch.pipes[0]!
    await eventually(() => Atomics.load(ring.sequence, 0) >= 2n, true)
    expect(ring.queued()).toBe(CAPACITY)
    launch.images.signal(GO)
    await eventually(() => word(READY), 1)
    expect(Array.from({ length: 5 }, (_, i) => word(answer(i)))).toEqual([0, 0, 0, 0, 0])
    expect(word(CONFLICT)).toBe(F_WRLCK)
    expect(word(CONFLICT + LOCK_CONFLICT_PID)).toBeGreaterThan(0)
    expect(readArbiter(launch.signals.arbiter).kind).toBe(ArbiterState.RUNNING)
    if (killFirst) {
      // signal(SIGKILL) returns before delivery. Select first so the test controls the winner.
      const kill = { kind: "signaled", code: Signal.SIGKILL } as const
      expect(selectOutcome(launch.signals.outcome, kill)).toMatchObject(kill)
      await command.signal(Signal.SIGKILL)
    }
    launch.images.signal(NEVER)
    const result = await launch.program.settled(command)
    expect(result.exit).toMatchObject(
      killFirst ? { kind: "signaled", code: Signal.SIGKILL } : { kind: "exited", code: EXIT_CODE },
    )
    expect(word(MAIN_READY)).toBe(0)
    expect(ring.eof()).toBe(true)
  },
  TEST_CAP_MS,
)

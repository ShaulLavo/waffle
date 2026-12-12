import { afterEach, expect, test } from "bun:test"
import { EBADF, EINVAL, ENOTCAPABLE, EPIPE } from "../core/control/errno.js"
import { RuntimeSignalMode } from "../core/control/signal-restart.js"
import {
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
} from "../core/rights.js"
import { WASI_AT_FDCWD } from "../core/wasi/constants.js"
import { O_CREAT } from "../core/wasi/preview1-flags.js"
import { SignalMaskHow } from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import { eventually } from "./fixtures/relay-lanes.js"
import {
  GO,
  DONE,
  READY,
  MAIN_READY,
  NEVER,
  WORD64,
  PATHS,
  BUFFER,
  READ_BUFFER,
  MAIN_IOV,
  THREAD_IOV,
  MAIN_COUNT,
  THREAD_COUNT,
  MAIN_FD,
  THREAD_FD,
  SECOND_FD,
  PIPE,
  SIGSET,
  MAIN_MASK,
  THREAD_MASK,
  MAIN_PENDING,
  THREAD_PENDING,
  SIGINFO,
  THREAD_FDSTAT,
  NARROWED_FDSTAT,
  MAIN_FDSTAT,
  MAIN_FILESTAT,
  THREAD_FILESTAT,
  MAIN_CWD,
  THREAD_CWD,
  MAIN_CWD_LENGTH,
  THREAD_CWD_LENGTH,
  ROOT_FD,
  FILESTAT_SIZE,
  answer,
  keep,
  bytes,
  iovec,
  set,
  awaitWord,
  spawnThread,
  loaded,
  openCreating,
  pathSize,
  settle,
  threaded,
  SiblingGuests,
} from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

const CWD_CAPACITY = 32
/** Descriptors and errnos of the simultaneous opens. */
const OPENED = 2560
const OPEN_ERRNOS = 2688

const FDSTAT_INHERITING = 16
const OPENS_PER_IMAGE = 8
const RACING_WRITES = 400
const MAIN_EXIT = 5
const TIMED_OUT = 2
const ONE_MS_NS = 1_000_000
const OPEN_RIGHTS = RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_GET
const sigbit = (signal: number) => 1n << BigInt(signal - 1)

const guests = new SiblingGuests()
afterEach(() => guests.dispose())
useGlobalWorkerRestore(afterEach)
const { start, run, word, textAt, answers } = guests

/** Open `OPENS_PER_IMAGE` files named from `first`, keeping each descriptor and errno. */
function openFrom(first: number): string {
  const index = `(i32.add (local.get $i) (i32.const ${first}))`
  return `(local.set $i (i32.const 0))
    (block $opened (loop $open
      (br_if $opened (i32.eq (local.get $i) (i32.const ${OPENS_PER_IMAGE})))
      (i32.store (i32.add (i32.const ${OPEN_ERRNOS}) (i32.shl ${index} (i32.const 2)))
        (call $path_open (i32.const ${ROOT_FD}) (i32.const 0)
          (i32.add (i32.const ${PATHS}) (i32.shl ${index} (i32.const 1))) (i32.const 2)
          (i32.const ${O_CREAT}) (i64.const ${OPEN_RIGHTS}) (i64.const 0) (i32.const 0)
          (i32.add (i32.const ${OPENED}) (i32.shl ${index} (i32.const 2)))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $open)))`
}

test("opens racing in two threads get distinct descriptors", async () => {
  const names = Array.from({ length: OPENS_PER_IMAGE * 2 }, (_, index) =>
    String.fromCharCode("a".charCodeAt(0) + index),
  )
  const exit = await run(
    [bytes(PATHS, names.map((name) => `${name}0`).join("")), spawnThread(), set(GO), openFrom(0)]
      .concat(awaitWord(DONE))
      .join("\n"),
    [awaitWord(GO), openFrom(OPENS_PER_IMAGE)].join("\n"),
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  const opens = Array.from({ length: OPENS_PER_IMAGE * 2 }, (_, index) => index * 4)
  expect(opens.map((offset) => word(OPEN_ERRNOS + offset))).toEqual(opens.map(() => 0))
  const fds = opens.map((offset) => word(OPENED + offset))
  expect(new Set(fds).size).toBe(fds.length)
  for (const fd of fds) expect(fd).toBeGreaterThan(ROOT_FD)
})

test("a descriptor main opened is written and closed by its thread, and main sees the close", async () => {
  const exit = await run(
    [
      bytes(PATHS, "f"),
      bytes(BUFFER, "xy"),
      keep(0, openCreating(PATHS, 1, OPEN_RIGHTS, MAIN_FD)),
      // Main uses the descriptor first, so its image already holds the binding.
      keep(1, `(call $fd_filestat_get ${loaded(MAIN_FD)} (i32.const ${MAIN_FILESTAT}))`),
      spawnThread(loaded(MAIN_FD)),
      awaitWord(DONE),
      iovec(MAIN_IOV, BUFFER, 2),
      keep(4, `(call $fd_filestat_get ${loaded(MAIN_FD)} (i32.const ${MAIN_FILESTAT}))`),
      keep(
        5,
        `(call $fd_write ${loaded(MAIN_FD)} (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))`,
      ),
      keep(6, pathSize(PATHS, 1, MAIN_FILESTAT)),
    ].join("\n"),
    [
      iovec(THREAD_IOV, BUFFER, 2),
      keep(
        2,
        `(call $fd_write (local.get $arg) (i32.const ${THREAD_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT}))`,
      ),
      keep(3, "(call $fd_close (local.get $arg))"),
    ].join("\n"),
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  expect(answers(7)).toEqual([0, 0, 0, 0, EBADF, EBADF, 0])
  expect(word(THREAD_COUNT)).toBe(2)
  expect(word(MAIN_FILESTAT + FILESTAT_SIZE)).toBe(2)
})

test("a thread's cached preopen follows main's narrowing: fdstat and path_open", async () => {
  const exit = await run(
    [
      bytes(PATHS, "n"),
      spawnThread(),
      awaitWord(READY),
      keep(1, `(call $fd_fdstat_get (i32.const ${ROOT_FD}) (i32.const ${MAIN_FDSTAT}))`),
      keep(
        2,
        `(call $fd_fdstat_set_rights (i32.const ${ROOT_FD})
          (i64.load (i32.const ${MAIN_FDSTAT + 8}))
          (i64.and (i64.load (i32.const ${MAIN_FDSTAT + FDSTAT_INHERITING})) (i64.const ${~RIGHT_FD_WRITE})))`,
      ),
      set(GO),
      awaitWord(DONE),
    ].join("\n"),
    [
      keep(0, `(call $fd_fdstat_get (i32.const ${ROOT_FD}) (i32.const ${THREAD_FDSTAT}))`),
      set(READY),
      awaitWord(GO),
      keep(3, `(call $fd_fdstat_get (i32.const ${ROOT_FD}) (i32.const ${NARROWED_FDSTAT}))`),
      keep(4, openCreating(PATHS, 1, RIGHT_FD_WRITE, THREAD_FD)),
    ].join("\n"),
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  expect(answers(5)).toEqual([0, 0, 0, 0, ENOTCAPABLE])
  const writeBit = Number(RIGHT_FD_WRITE)
  expect(word(THREAD_FDSTAT + FDSTAT_INHERITING) & writeBit).toBe(writeBit)
  expect(word(NARROWED_FDSTAT + FDSTAT_INHERITING) & writeBit).toBe(0)
})

test("a thread's cached pipe end loses fd_filestat_get when main keeps only read and poll", async () => {
  const exit = await run(
    [
      keep(0, `(call $pipe (i32.const ${PIPE}))`),
      spawnThread(),
      awaitWord(READY),
      keep(
        2,
        `(call $fd_fdstat_set_rights ${loaded(PIPE)} (i64.const ${RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE}) (i64.const 0))`,
      ),
      set(GO),
      awaitWord(DONE),
    ].join("\n"),
    [
      keep(1, `(call $fd_filestat_get ${loaded(PIPE)} (i32.const ${THREAD_FILESTAT}))`),
      set(READY),
      awaitWord(GO),
      keep(3, `(call $fd_filestat_get ${loaded(PIPE)} (i32.const ${THREAD_FILESTAT}))`),
    ].join("\n"),
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  expect(answers(4)).toEqual([0, 0, 0, ENOTCAPABLE])
})

/** The thread writes `RACING_WRITES` times to the descriptor main passed it, counting answers. */
const racingWrites = [
  iovec(THREAD_IOV, BUFFER, 2),
  "(local.set $i (i32.const 0))",
  `(block $written (loop $write
    (br_if $written (i32.eq (local.get $i) (i32.const ${RACING_WRITES})))
    (local.set $r (call $fd_write (local.get $arg) (i32.const ${THREAD_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT})))
    (if (i32.eqz (local.get $r))
      (then
        ;; A write that lands after one failed with EBADF: the descriptor came back.
        (if (i32.load (i32.const ${answer(2)})) (then (i32.store (i32.const ${answer(4)}) (i32.const 1))))
        (i32.store (i32.const ${answer(1)}) (i32.add (i32.load (i32.const ${answer(1)})) (i32.const 1)))))
    (if (i32.eq (local.get $r) (i32.const ${EBADF}))
      (then (i32.store (i32.const ${answer(2)}) (i32.add (i32.load (i32.const ${answer(2)})) (i32.const 1)))))
    (if (i32.and (i32.ne (local.get $r) (i32.const 0)) (i32.ne (local.get $r) (i32.const ${EBADF})))
      (then (i32.store (i32.const ${answer(3)}) (local.get $r))))
    (if (i32.eqz (local.get $i)) (then ${set(READY)}))
    (local.set $i (i32.add (local.get $i) (i32.const 1)))
    (br $write)))`,
].join("\n")

test("a close in main racing its thread's writes ends them with EBADF, never a later success", async () => {
  const exit = await run(
    [
      bytes(PATHS, "r"),
      bytes(BUFFER, "xy"),
      keep(5, openCreating(PATHS, 1, OPEN_RIGHTS, MAIN_FD)),
      spawnThread(loaded(MAIN_FD)),
      awaitWord(READY),
      keep(0, `(call $fd_close ${loaded(MAIN_FD)})`),
      awaitWord(DONE),
      keep(6, pathSize(PATHS, 1, MAIN_FILESTAT)),
    ].join("\n"),
    racingWrites,
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  const [closed, written, failed, other, revived, opened, sized] = answers(7)
  expect({ closed, other, revived, opened, sized }).toEqual({
    closed: 0,
    other: 0,
    revived: 0,
    opened: 0,
    sized: 0,
  })
  expect(written).toBeGreaterThan(0)
  expect(written! + failed!).toBe(RACING_WRITES)
  // Every write that succeeded reached the file, and none that failed did.
  expect(word(MAIN_FILESTAT + FILESTAT_SIZE)).toBe(written! * 2)
})

test("a renumber in main racing its thread's writes moves them to the new file, losing none", async () => {
  const exit = await run(
    [
      bytes(PATHS, "rs"),
      bytes(BUFFER, "xy"),
      keep(5, openCreating(PATHS, 1, OPEN_RIGHTS, MAIN_FD)),
      keep(6, openCreating(PATHS + 1, 1, OPEN_RIGHTS, SECOND_FD)),
      spawnThread(loaded(MAIN_FD)),
      awaitWord(READY),
      keep(0, `(call $fd_renumber ${loaded(SECOND_FD)} ${loaded(MAIN_FD)})`),
      awaitWord(DONE),
      keep(7, pathSize(PATHS, 1, MAIN_FILESTAT)),
      keep(8, pathSize(PATHS + 1, 1, THREAD_FILESTAT)),
    ].join("\n"),
    racingWrites,
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  expect(answers(9)).toEqual([0, RACING_WRITES, 0, 0, 0, 0, 0, 0, 0])
  const sizes = word(MAIN_FILESTAT + FILESTAT_SIZE) + word(THREAD_FILESTAT + FILESTAT_SIZE)
  expect(sizes).toBe(RACING_WRITES * 2)
})

/** Where the nested thread reports, and the words its creator waits on. */
const NESTED_DONE = 84
const FIRST_AFTER_NESTED = 1872
const NESTED_START = 1880
const NESTED_EMPTY = 1888
const NESTED_SIGSET = 1896
const NESTED_ARG = 1

const readMask = (address: number) =>
  BigInt(word(address) >>> 0) | (BigInt(word(address + 4) >>> 0) << 32n)
const storeMask = (address: number, mask: bigint) =>
  `(i64.store (i32.const ${address}) (i64.const ${mask}))`
const queryMask = (out: number) =>
  `(drop (call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 0) (i32.const ${out})))`
const changeMask = (slot: number, how: number, setAddress = SIGSET) =>
  keep(slot, `(call $signal_mask (i32.const ${how}) (i32.const ${setAddress}) (i32.const 0))`)

test("a thread starts with its creator's mask, a nested thread with its creator's, and each changes only its own", async () => {
  const pipe = sigbit(Signal.SIGPIPE)
  const usr1 = sigbit(Signal.SIGUSR1)
  const nested = [
    queryMask(NESTED_START),
    storeMask(NESTED_SIGSET, 0n),
    changeMask(3, SignalMaskHow.SETMASK, NESTED_SIGSET),
    queryMask(NESTED_EMPTY),
    // Only main claims or waits for a catchable signal, whatever the thread's own mask.
    keep(4, `(call $claim_signal (i32.const ${SIGINFO}))`),
    keep(5, `(call $sigsuspend (i32.const ${NESTED_SIGSET}) (i32.const 8))`),
    set(NESTED_DONE),
    "(return)",
  ].join("\n")
  const exit = await run(
    [
      storeMask(SIGSET, pipe),
      changeMask(0, SignalMaskHow.SETMASK),
      spawnThread(),
      awaitWord(DONE),
      queryMask(MAIN_MASK),
    ].join("\n"),
    [
      `(if (i32.eq (local.get $arg) (i32.const ${NESTED_ARG})) (then ${nested}))`,
      queryMask(THREAD_MASK),
      storeMask(SIGSET, usr1),
      changeMask(1, SignalMaskHow.BLOCK),
      keep(2, `(i32.gt_s (call $thread_spawn (i32.const ${NESTED_ARG})) (i32.const 0))`),
      awaitWord(NESTED_DONE),
      queryMask(FIRST_AFTER_NESTED),
    ].join("\n"),
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  expect(answers(6)).toEqual([0, 0, 1, 0, -EINVAL, -EINVAL])
  expect(readMask(THREAD_MASK)).toBe(pipe)
  expect(readMask(NESTED_START)).toBe(pipe | usr1)
  expect(readMask(NESTED_EMPTY)).toBe(0n)
  expect(readMask(FIRST_AFTER_NESTED)).toBe(pipe | usr1)
  expect(readMask(MAIN_MASK)).toBe(pipe)
})

test("a thread whose own mask is empty still never claims a signal pending for main", async () => {
  const command = await start(
    await threaded(
      [
        `(i64.store (i32.const ${SIGSET}) (i64.const ${sigbit(Signal.SIGUSR1)}))`,
        keep(
          0,
          `(call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const ${SIGSET}) (i32.const 0))`,
        ),
        spawnThread(),
        awaitWord(READY),
        set(MAIN_READY),
        awaitWord(GO),
        awaitWord(DONE),
        keep(3, `(call $signal_pending (i32.const ${MAIN_PENDING}))`),
        // Unblocked, the pending SIGUSR1 takes its default action and ends the process.
        keep(
          4,
          `(call $signal_mask (i32.const ${SignalMaskHow.UNBLOCK}) (i32.const ${SIGSET}) (i32.const 0))`,
        ),
      ].join("\n"),
      [
        storeMask(NESTED_SIGSET, 0n),
        changeMask(5, SignalMaskHow.SETMASK, NESTED_SIGSET),
        queryMask(THREAD_MASK),
        set(READY),
        awaitWord(GO),
        keep(1, `(call $claim_signal (i32.const ${SIGINFO}))`),
        keep(2, `(call $signal_pending (i32.const ${THREAD_PENDING}))`),
      ].join("\n"),
    ),
  )
  await eventually(() => guests.workers.memories.size === 1 && word(MAIN_READY), 1)
  await command.signal(Signal.SIGUSR1)
  guests.workers.signal(GO)
  const { exit } = await guests.program.settled(command)
  expect(exit).toMatchObject({ kind: "signaled", code: Signal.SIGUSR1 })
  expect(answers(6)).toEqual([0, -EINVAL, 0, 0, word(answer(4)), 0])
  expect(readMask(THREAD_MASK)).toBe(0n)
  // signal_pending reports the process's blocked pending signals, as before.
  for (const pending of [MAIN_PENDING, THREAD_PENDING])
    expect(BigInt(word(pending) >>> 0) & sigbit(Signal.SIGUSR1)).toBe(sigbit(Signal.SIGUSR1))
})

test("a signal pending for main is never claimed by its running thread", async () => {
  const command = await start(
    await threaded(
      [
        `(i64.store (i32.const ${SIGSET}) (i64.const ${sigbit(Signal.SIGUSR1)}))`,
        keep(
          0,
          `(call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const ${SIGSET}) (i32.const 0))`,
        ),
        spawnThread(),
        awaitWord(READY),
        set(MAIN_READY),
        awaitWord(GO),
        awaitWord(DONE),
        keep(3, `(call $signal_pending (i32.const ${MAIN_PENDING}))`),
        // Unblocked, the pending SIGUSR1 takes its default action and ends the process.
        keep(
          4,
          `(call $signal_mask (i32.const ${SignalMaskHow.UNBLOCK}) (i32.const ${SIGSET}) (i32.const 0))`,
        ),
      ].join("\n"),
      [
        set(READY),
        awaitWord(GO),
        keep(1, `(call $claim_signal (i32.const ${SIGINFO}))`),
        keep(2, `(call $signal_pending (i32.const ${THREAD_PENDING}))`),
      ].join("\n"),
    ),
  )
  await eventually(() => guests.workers.memories.size === 1 && word(MAIN_READY), 1)
  await command.signal(Signal.SIGUSR1)
  guests.workers.signal(GO)
  const { exit } = await guests.program.settled(command)
  expect(exit).toMatchObject({ kind: "signaled", code: Signal.SIGUSR1 })
  expect(answers(4)).toEqual([0, -EINVAL, word(answer(2)), 0])
  expect(BigInt(word(MAIN_PENDING) >>> 0) & sigbit(Signal.SIGUSR1)).toBe(sigbit(Signal.SIGUSR1))
})

test("a catchable signal a thread raises is discarded", async () => {
  const exit = await run(
    [spawnThread(), awaitWord(DONE), `(call $proc_exit (i32.const ${MAIN_EXIT}))`].join("\n"),
    [
      keep(
        0,
        `(call $signal (i32.const ${Signal.SIGUSR1}) (i32.const ${RuntimeSignalMode.RAISE}))`,
      ),
      keep(
        1,
        `(call $signal (i32.const ${Signal.SIGTERM}) (i32.const ${RuntimeSignalMode.RAISE}))`,
      ),
    ].join("\n"),
  )
  expect(exit).toMatchObject({ kind: "exited", code: MAIN_EXIT })
  expect(answers(2)).toEqual([0, 0])
})

test("a job-control signal a thread raises acts on its process: main has it pending", async () => {
  const stop = sigbit(Signal.SIGTSTP)
  const exit = await run(
    [
      // Blocked, the stop stays pending in main whether or not its process group is orphaned.
      `(i64.store (i32.const ${SIGSET}) (i64.const ${stop}))`,
      keep(
        0,
        `(call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const ${SIGSET}) (i32.const 0))`,
      ),
      spawnThread(),
      awaitWord(DONE),
      keep(2, `(call $signal_pending (i32.const ${MAIN_PENDING}))`),
      `(call $proc_exit (i32.const ${MAIN_EXIT}))`,
    ].join("\n"),
    keep(1, `(call $signal (i32.const ${Signal.SIGTSTP}) (i32.const ${RuntimeSignalMode.RAISE}))`),
  )
  expect(exit).toMatchObject({ kind: "exited", code: MAIN_EXIT })
  expect(answers(3)).toEqual([0, 0, 0])
  expect(BigInt(word(MAIN_PENDING) >>> 0) & stop).toBe(stop)
})

test.each([
  ["default", RuntimeSignalMode.DEFAULT],
  ["ignored", RuntimeSignalMode.IGNORE],
])(
  "a thread's write to a pipe with no reader fails EPIPE under %s SIGPIPE, and nothing ends",
  async (_disposition, mode) => {
    const exit = await run(
      [
        keep(0, `(call $signal (i32.const ${Signal.SIGPIPE}) (i32.const ${mode}))`),
        keep(1, `(call $pipe (i32.const ${PIPE}))`),
        keep(2, `(call $fd_close ${loaded(PIPE)})`),
        bytes(BUFFER, "x"),
        spawnThread(),
        awaitWord(DONE),
        `(call $proc_exit (i32.const ${MAIN_EXIT}))`,
      ].join("\n"),
      [
        iovec(THREAD_IOV, BUFFER, 1),
        keep(
          3,
          `(call $fd_write ${loaded(PIPE + 4)} (i32.const ${THREAD_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT}))`,
        ),
      ].join("\n"),
    )
    expect(exit).toMatchObject({ kind: "exited", code: MAIN_EXIT })
    expect(word(answer(0))).toBeGreaterThanOrEqual(0)
    expect(answers(4).slice(1)).toEqual([0, 0, EPIPE])
  },
)

test("a thread whose own mask leaves SIGPIPE unblocked still gets EPIPE without SIGPIPE", async () => {
  const exit = await run(
    [
      keep(0, `(call $pipe (i32.const ${PIPE}))`),
      keep(1, `(call $fd_close ${loaded(PIPE)})`),
      bytes(BUFFER, "x"),
      storeMask(SIGSET, sigbit(Signal.SIGPIPE)),
      changeMask(2, SignalMaskHow.BLOCK),
      spawnThread(),
      awaitWord(DONE),
      `(call $proc_exit (i32.const ${MAIN_EXIT}))`,
    ].join("\n"),
    [
      storeMask(NESTED_SIGSET, 0n),
      changeMask(3, SignalMaskHow.SETMASK, NESTED_SIGSET),
      iovec(THREAD_IOV, BUFFER, 1),
      keep(
        4,
        `(call $fd_write ${loaded(PIPE + 4)} (i32.const ${THREAD_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT}))`,
      ),
    ].join("\n"),
  )
  expect(exit).toMatchObject({ kind: "exited", code: MAIN_EXIT })
  expect(answers(5)).toEqual([0, 0, 0, 0, EPIPE])
})

test("a thread parked reading a pipe wakes when main writes to it", async () => {
  const exit = await run(
    [
      keep(0, `(call $pipe (i32.const ${PIPE}))`),
      bytes(BUFFER, "z"),
      iovec(MAIN_IOV, BUFFER, 1),
      spawnThread(),
      awaitWord(READY),
      settle,
      keep(
        1,
        `(call $fd_write ${loaded(PIPE + 4)} (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))`,
      ),
      awaitWord(DONE),
    ].join("\n"),
    [
      iovec(THREAD_IOV, READ_BUFFER, 1),
      set(READY),
      keep(
        2,
        `(call $fd_read ${loaded(PIPE)} (i32.const ${THREAD_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT}))`,
      ),
    ].join("\n"),
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  expect(answers(3)).toEqual([0, 0, 0])
  expect(word(THREAD_COUNT)).toBe(1)
  expect(word(READ_BUFFER) & 0xff).toBe("z".charCodeAt(0))
})

test("a thread's timed wait times out, and its 64-bit wait wakes on main's notify", async () => {
  const exit = await run(
    [
      spawnThread(),
      awaitWord(READY),
      settle,
      `(i64.atomic.store (i32.const ${WORD64}) (i64.const 1))`,
      keep(2, `(memory.atomic.notify (i32.const ${WORD64}) (i32.const 1))`),
      awaitWord(DONE),
    ].join("\n"),
    [
      keep(0, `(memory.atomic.wait32 (i32.const ${NEVER}) (i32.const 0) (i64.const ${ONE_MS_NS}))`),
      set(READY),
      keep(1, `(memory.atomic.wait64 (i32.const ${WORD64}) (i64.const 0) (i64.const -1))`),
    ].join("\n"),
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  const [timed, woken, notified] = answers(3)
  expect(timed).toBe(TIMED_OUT)
  // Either main's notify found the thread parked (woken "ok", one waiter), or the thread saw the
  // stored value before it parked ("not-equal", no waiter): never a lost wake.
  expect([woken, notified]).toEqual(notified === 1 ? [0, 1] : [1, 0])
})

test("a thread resolves relative paths through its process's working directory, as the libc sends them", async () => {
  // Main's directory is renamed while it is the process's working directory; the thread's
  // relative open resolves through the directory, not its old name.
  const cwd = (slot: number, buffer: number, length: number) =>
    keep(
      slot,
      `(call $getcwd (i32.const ${buffer}) (i32.const ${CWD_CAPACITY}) (i32.const ${length}))`,
    )
  const exit = await run(
    [
      bytes(PATHS, "d"),
      bytes(PATHS + 8, "e"),
      bytes(PATHS + 16, "g"),
      bytes(PATHS + 24, ".."),
      bytes(PATHS + 32, "e/g"),
      keep(
        0,
        `(call $path_create_directory (i32.const ${ROOT_FD}) (i32.const ${PATHS}) (i32.const 1))`,
      ),
      keep(1, `(call $chdir (i32.const ${PATHS}) (i32.const 1))`),
      keep(
        2,
        `(call $path_rename (i32.const ${ROOT_FD}) (i32.const ${PATHS}) (i32.const 1) (i32.const ${ROOT_FD}) (i32.const ${PATHS + 8}) (i32.const 1))`,
      ),
      spawnThread(),
      awaitWord(DONE),
      keep(6, pathSize(PATHS + 32, 3, MAIN_FILESTAT)),
      cwd(7, MAIN_CWD, MAIN_CWD_LENGTH),
    ].join("\n"),
    [
      cwd(3, THREAD_CWD, THREAD_CWD_LENGTH),
      keep(4, openCreating(PATHS + 16, 1, OPEN_RIGHTS, THREAD_FD, WASI_AT_FDCWD)),
      keep(5, `(call $chdir (i32.const ${PATHS + 24}) (i32.const 2))`),
    ].join("\n"),
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  expect(answers(8)).toEqual([0, 0, 0, 0, 0, 0, 0, 0])
  expect(textAt(THREAD_CWD, word(THREAD_CWD_LENGTH))).toBe("/e")
  // The thread's chdir moved the whole process.
  expect(textAt(MAIN_CWD, word(MAIN_CWD_LENGTH))).toBe("/")
})

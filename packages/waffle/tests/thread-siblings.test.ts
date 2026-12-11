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
import { CATCHABLE_SIGNALS_MASK, SignalMaskHow } from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { compileWat } from "./fixtures/stop-runtime.js"
import { ThreadedProgram } from "./fixtures/threaded-program.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

// Two images of one threaded process share one descriptor numbering, one grant per descriptor
// and one process-wide signal state, and wake each other through memory and kernel waits. Each
// guest below runs main and one thread it spawns; both record what each call answered.

/** Handshake words: one side stores and wakes, the other waits for the value. */
const GO = 64
const DONE = 68
const READY = 72
const MAIN_READY = 76
/** A word nothing writes. */
const NEVER = 80
const WORD64 = 88
/** Path bytes, written by main before it spawns the thread. */
const PATHS = 1024
const BUFFER = 1280
const READ_BUFFER = 1296
/** One iovec per image, so their calls never share an argument. */
const MAIN_IOV = 1312
const THREAD_IOV = 1328
const MAIN_COUNT = 1344
const THREAD_COUNT = 1348
const MAIN_FD = 1352
const THREAD_FD = 1356
const SECOND_FD = 1360
const PIPE = 1368
const SIGSET = 1384
const MAIN_MASK = 1392
const THREAD_MASK = 1400
const MAIN_PENDING = 1408
const THREAD_PENDING = 1416
const SIGINFO = 1424
const THREAD_FDSTAT = 1472
const NARROWED_FDSTAT = 1504
const MAIN_FDSTAT = 1536
const MAIN_FILESTAT = 1600
const THREAD_FILESTAT = 1664
const MAIN_CWD = 1728
const THREAD_CWD = 1792
const MAIN_CWD_LENGTH = 1856
const THREAD_CWD_LENGTH = 1860
const CWD_CAPACITY = 32
/** Each `keep(slot, …)` stores one answer here. */
const ANSWERS = 2048
/** Descriptors and errnos of the simultaneous opens. */
const OPENED = 2560
const OPEN_ERRNOS = 2688

/** The preopened `/` every spawned guest starts with. */
const ROOT_FD = 3
const FDSTAT_INHERITING = 16
const FILESTAT_SIZE = 32
const OPENS_PER_IMAGE = 8
const RACING_WRITES = 400
const MAIN_EXIT = 5
const TIMED_OUT = 2
const ONE_MS_NS = 1_000_000
const SETTLE_NS = 20_000_000
const OPEN_RIGHTS = RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_GET
const sigbit = (signal: number) => 1n << BigInt(signal - 1)

const program = new ThreadedProgram()
let workers: ThreadImageWorkers | undefined
let restoreWorker: (() => void) | undefined
afterEach(async () => {
  await program.dispose()
  restoreWorker?.()
  restoreWorker = undefined
  workers = undefined
})
useGlobalWorkerRestore(afterEach)

const encoder = new TextEncoder()
const answer = (slot: number) => ANSWERS + slot * 4
/** Store the i32 `expression` evaluates to in answer `slot`. */
const keep = (slot: number, expression: string) =>
  `(i32.store (i32.const ${answer(slot)}) ${expression})`
const bytes = (address: number, value: string) =>
  Array.from(
    encoder.encode(value),
    (byte, index) => `(i32.store8 (i32.const ${address + index}) (i32.const ${byte}))`,
  ).join("\n")
const iovec = (iov: number, buffer: number, length: number) =>
  `(i32.store (i32.const ${iov}) (i32.const ${buffer})) (i32.store (i32.const ${iov + 4}) (i32.const ${length}))`
const set = (address: number) => `(call $set (i32.const ${address}))`
const awaitWord = (address: number) => `(call $await (i32.const ${address}))`
const spawnThread = (argument = "(i32.const 0)") => `(drop (call $thread_spawn ${argument}))`
const loaded = (address: number) => `(i32.load (i32.const ${address}))`
const openCreating = (path: number, length: number, rights: bigint, out: number, at = ROOT_FD) =>
  `(call $path_open (i32.const ${at}) (i32.const 0) (i32.const ${path}) (i32.const ${length})
    (i32.const ${O_CREAT}) (i64.const ${rights}) (i64.const 0) (i32.const 0) (i32.const ${out}))`
const pathSize = (path: number, length: number, out: number) =>
  `(call $path_filestat_get (i32.const ${ROOT_FD}) (i32.const 0) (i32.const ${path}) (i32.const ${length}) (i32.const ${out}))`
/** Sleep in a timed memory wait, so the other image reaches its next wait first. */
const settle = `(drop (memory.atomic.wait32 (i32.const ${NEVER}) (i32.const 0) (i64.const ${SETTLE_NS})))`

/** A threaded command: `main` runs as `_start` then exits 0; `thread` runs, then sets DONE. */
function threaded(main: string, thread: string): Promise<Uint8Array<ArrayBuffer>> {
  return compileWat(
    "thread-siblings",
    `(module
      (import "wasi" "thread-spawn" (func $thread_spawn (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
      (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "path_filestat_get" (func $path_filestat_get (param i32 i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_renumber" (func $fd_renumber (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_fdstat_get" (func $fd_fdstat_get (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_fdstat_set_rights" (func $fd_fdstat_set_rights (param i32 i64 i64) (result i32)))
      (import "wasi_snapshot_preview1" "fd_filestat_get" (func $fd_filestat_get (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "path_create_directory" (func $path_create_directory (param i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "path_rename" (func $path_rename (param i32 i32 i32 i32 i32 i32) (result i32)))
      (import "runtime_fs" "chdir" (func $chdir (param i32 i32) (result i32)))
      (import "runtime_fs" "getcwd" (func $getcwd (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
      (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
      (import "runtime_proc" "signal_mask" (func $signal_mask (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "signal_pending" (func $signal_pending (param i32) (result i32)))
      (import "runtime_proc" "claim_signal" (func $claim_signal (param i32) (result i32)))
      (import "runtime_proc" "sigsuspend" (func $sigsuspend (param i32 i32) (result i32)))
      (import "env" "memory" (memory 2 512 shared))
      (func $set (param $address i32)
        (i32.atomic.store (local.get $address) (i32.const 1))
        (drop (memory.atomic.notify (local.get $address) (i32.const 8))))
      (func $await (param $address i32)
        (block $done (loop $again
          (br_if $done (i32.atomic.load (local.get $address)))
          (drop (memory.atomic.wait32 (local.get $address) (i32.const 0) (i64.const -1)))
          (br $again))))
      (func (export "_start") (local $i i32)
        ${main}
        (call $proc_exit (i32.const 0)))
      (func (export "wasi_thread_start") (param $tid i32) (param $arg i32) (local $i i32) (local $r i32)
        ${thread}
        ${set(DONE)}))`,
  )
}

/** Start `source`, watching its image Workers so the test can read the process's memory. */
async function start(source: Uint8Array<ArrayBuffer>) {
  workers = new ThreadImageWorkers()
  restoreWorker = workers.install()
  return program.start(source, { filesystem: { storage: "memory" } })
}

async function run(main: string, thread: string) {
  return (await program.settled(await start(await threaded(main, thread)))).exit
}

const word = (address: number) => workers!.word(address)
const decoder = new TextDecoder()
/** The `length` bytes at `address` of the process's memory, as text. */
const textAt = (address: number, length: number) =>
  decoder.decode(new Uint8Array(workers!.memory.buffer, address, length).slice())
const answers = (count: number) => Array.from({ length: count }, (_, slot) => word(answer(slot)))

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

test("a thread's mask blocks every catchable signal, cannot unblock one, and claims none", async () => {
  const unblocked = sigbit(Signal.SIGUSR1)
  const exit = await run(
    [spawnThread(), awaitWord(DONE)]
      .concat(
        keep(
          5,
          `(call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 0) (i32.const ${MAIN_MASK}))`,
        ),
      )
      .join("\n"),
    [
      keep(
        0,
        `(call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 0) (i32.const ${THREAD_MASK}))`,
      ),
      `(i64.store (i32.const ${SIGSET}) (i64.const ${unblocked}))`,
      keep(
        1,
        `(call $signal_mask (i32.const ${SignalMaskHow.UNBLOCK}) (i32.const ${SIGSET}) (i32.const 0))`,
      ),
      keep(
        2,
        `(call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const ${SIGSET}) (i32.const 0))`,
      ),
      keep(3, `(call $claim_signal (i32.const ${SIGINFO}))`),
      keep(4, `(call $sigsuspend (i32.const ${SIGSET}) (i32.const 8))`),
    ].join("\n"),
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  expect(answers(6)).toEqual([0, -EINVAL, 0, -EINVAL, -EINVAL, 0])
  const mask = (address: number) =>
    BigInt(word(address) >>> 0) | (BigInt(word(address + 4) >>> 0) << 32n)
  expect(mask(THREAD_MASK)).toBe(CATCHABLE_SIGNALS_MASK)
  expect(mask(MAIN_MASK)).toBe(0n)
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
  await eventually(() => workers!.memories.size === 1 && word(MAIN_READY), 1)
  await command.signal(Signal.SIGUSR1)
  workers!.signal(GO)
  const { exit } = await program.settled(command)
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

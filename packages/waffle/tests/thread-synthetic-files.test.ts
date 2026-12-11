import { afterEach, expect, test } from "bun:test"
import { EINVAL, ENOTCAPABLE } from "../core/control/errno.js"
import {
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
  RIGHT_FD_TELL,
} from "../core/rights.js"
import {
  SyntheticDirectory,
  SyntheticFile,
  syntheticFileInode,
  syntheticFileText,
} from "../core/synthetic-files.js"
import { VirtualWhence } from "../core/virtual-cursor.js"
import { FT_FILE } from "../core/wasi/constants.js"
import {
  GO,
  MAIN_READY,
  threaded,
  DONE,
  READY,
  PATHS,
  READ_BUFFER,
  THREAD_IOV,
  THREAD_COUNT,
  MAIN_FD,
  SECOND_FD,
  THREAD_FDSTAT,
  MAIN_FILESTAT,
  THREAD_FILESTAT,
  ROOT_FD,
  FILESTAT_SIZE,
  keep,
  bytes,
  iovec,
  set,
  awaitWord,
  spawnThread,
  loaded,
  SiblingGuests,
} from "./fixtures/sibling-guests.js"
import { PendingCursor } from "./fixtures/pending-cursor.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

// A thread reaches a synthetic `/etc` file main opened through the kernel's relay: it builds the
// file's text itself and moves the one offset the open description shares with main.

/** A synthetic `/etc` file opens read-only; seek and tell need their own rights. */
const SYNTHETIC_RIGHTS = RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET | RIGHT_FD_SEEK | RIGHT_FD_TELL
const HOSTS_PATH = `${SyntheticDirectory.NAME}/${SyntheticFile.HOSTS}`
const HOSTS = syntheticFileText(SyntheticFile.HOSTS, undefined)!
const END = HOSTS.length
/** The bytes of the file a thread reads, fewer than the read buffer holds. */
const HOSTS_PREFIX = 9
/** Preview 1 filestat field offsets and its whole size. */
const FILESTAT_INO = 8
const FILESTAT_FILETYPE = 16
const FILESTAT_BYTES = 64
const BYTE_MASK = 0xff
/** Where main's and the thread's step records start; each step owns its slots in both. */
const MAIN_STEPS = 4096
const THREAD_STEPS = 6144
/** The thread's steps after main moved the offset again. */
const LATER_STEPS = 8192
const STEP_ERRNOS = 0
const STEP_OUT = 64
const STEP_IOVECS = 320
const STEP_BUFFERS = 448
const STEP_BUFFER_BYTES = 16
/** A positioned write's length; the file refuses it before any byte moves. */
const PWRITE_BYTES = 4

const guests = new SiblingGuests()
afterEach(() => guests.dispose())
useGlobalWorkerRestore(afterEach)
const { run, word, textAt, answers } = guests

const StepKind = {
  SEEK: "seek",
  TELL: "tell",
  PREAD: "pread",
  PWRITE: "pwrite",
  READ: "read",
} as const
type Step =
  | { kind: typeof StepKind.SEEK; offset: number; whence: number }
  | { kind: typeof StepKind.TELL }
  | { kind: typeof StepKind.PREAD; offset: number; length: number }
  | { kind: typeof StepKind.PWRITE; offset: number }
  | { kind: typeof StepKind.READ; length: number }

const errnoAt = (base: number, index: number) => base + STEP_ERRNOS + index * 4
const outAt = (base: number, index: number) => base + STEP_OUT + index * 16
const iovAt = (base: number, index: number) => base + STEP_IOVECS + index * 8
const bufferAt = (base: number, index: number) => base + STEP_BUFFERS + index * STEP_BUFFER_BYTES

function stepCall(fd: string, step: Step, base: number, index: number): string {
  const out = `(i32.const ${outAt(base, index)})`
  const iov = `(i32.const ${iovAt(base, index)}) (i32.const 1)`
  switch (step.kind) {
    case StepKind.SEEK:
      return `(call $fd_seek ${fd} (i64.const ${step.offset}) (i32.const ${step.whence}) ${out})`
    case StepKind.TELL:
      return `(call $fd_tell ${fd} ${out})`
    case StepKind.PREAD:
      return `(call $fd_pread ${fd} ${iov} (i64.const ${step.offset}) ${out})`
    case StepKind.PWRITE:
      return `(call $fd_pwrite ${fd} ${iov} (i64.const ${step.offset}) ${out})`
    case StepKind.READ:
      return `(call $fd_read ${fd} ${iov} ${out})`
  }
}

function stepLength(step: Step): number {
  if (step.kind === StepKind.PREAD || step.kind === StepKind.READ) return step.length
  return PWRITE_BYTES
}

/** Run `steps` on `fd`, keeping each errno and output in the records at `base`. */
const runSteps = (fd: string, steps: readonly Step[], base: number) =>
  steps
    .map((step, index) =>
      [
        iovec(iovAt(base, index), bufferAt(base, index), stepLength(step)),
        `(i32.store (i32.const ${errnoAt(base, index)}) ${stepCall(fd, step, base, index)})`,
      ].join("\n"),
    )
    .join("\n")

/** Each step's errno, then its offset or its byte count and the bytes it read. */
const outcomes = (steps: readonly Step[], base: number) =>
  steps.map((step, index) => {
    const errno = word(errnoAt(base, index))
    const value = word(outAt(base, index))
    if (step.kind === StepKind.SEEK || step.kind === StepKind.TELL) return { errno, offset: value }
    return { errno, count: value, text: textAt(bufferAt(base, index), value) }
  })

const openHosts = (out: number) =>
  `(call $path_open (i32.const ${ROOT_FD}) (i32.const 0) (i32.const ${PATHS})
    (i32.const ${HOSTS_PATH.length}) (i32.const 0) (i64.const ${SYNTHETIC_RIGHTS})
    (i64.const 0) (i32.const 0) (i32.const ${out}))`

const steps: readonly Step[] = [
  { kind: StepKind.SEEK, offset: 10, whence: VirtualWhence.SET },
  { kind: StepKind.TELL },
  { kind: StepKind.SEEK, offset: 3, whence: VirtualWhence.CUR },
  { kind: StepKind.PREAD, offset: 0, length: 9 },
  { kind: StepKind.TELL },
  { kind: StepKind.READ, length: 6 },
  { kind: StepKind.PREAD, offset: END - 4, length: 16 },
  { kind: StepKind.PREAD, offset: END + 5, length: 4 },
  { kind: StepKind.PWRITE, offset: 0 },
  { kind: StepKind.SEEK, offset: -10, whence: VirtualWhence.SET },
  { kind: StepKind.SEEK, offset: -10, whence: VirtualWhence.END },
  { kind: StepKind.READ, length: 9 },
  { kind: StepKind.TELL },
]
const expected = [
  { errno: 0, offset: 10 },
  { errno: 0, offset: 10 },
  { errno: 0, offset: 13 },
  { errno: 0, count: 9, text: HOSTS.slice(0, 9) },
  { errno: 0, offset: 13 },
  { errno: 0, count: 6, text: HOSTS.slice(13, 19) },
  { errno: 0, count: 4, text: HOSTS.slice(END - 4) },
  { errno: 0, count: 0, text: "" },
  // A read-only description lacks the write right a positioned write needs.
  { errno: ENOTCAPABLE, count: 0, text: "" },
  // A failed seek leaves the offset, and its output, untouched.
  { errno: EINVAL, offset: 0 },
  { errno: 0, offset: END - 10 },
  { errno: 0, count: 9, text: HOSTS.slice(END - 10, END - 1) },
  { errno: 0, offset: END - 1 },
]

test("a thread stats a synthetic /etc file main opened as main does: a regular file of its text", async () => {
  const exit = await run(
    [
      bytes(PATHS, HOSTS_PATH),
      keep(
        0,
        `(call $path_open (i32.const ${ROOT_FD}) (i32.const 0) (i32.const ${PATHS})
          (i32.const ${HOSTS_PATH.length}) (i32.const 0) (i64.const ${SYNTHETIC_RIGHTS})
          (i64.const 0) (i32.const 0) (i32.const ${MAIN_FD}))`,
      ),
      keep(1, `(call $fd_filestat_get ${loaded(MAIN_FD)} (i32.const ${MAIN_FILESTAT}))`),
      spawnThread(loaded(MAIN_FD)),
      awaitWord(DONE),
    ].join("\n"),
    [
      keep(2, `(call $fd_filestat_get (local.get $arg) (i32.const ${THREAD_FILESTAT}))`),
      keep(3, `(call $fd_fdstat_get (local.get $arg) (i32.const ${THREAD_FDSTAT}))`),
      iovec(THREAD_IOV, READ_BUFFER, HOSTS_PREFIX),
      keep(
        4,
        `(call $fd_read (local.get $arg) (i32.const ${THREAD_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT}))`,
      ),
    ].join("\n"),
  )
  const text = syntheticFileText(SyntheticFile.HOSTS, undefined)!
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  expect(answers(5)).toEqual([0, 0, 0, 0, 0])
  expect(textAt(READ_BUFFER, word(THREAD_COUNT))).toBe(text.slice(0, HOSTS_PREFIX))
  expect(word(THREAD_FILESTAT + FILESTAT_INO)).toBe(syntheticFileInode(SyntheticFile.HOSTS))
  expect(word(THREAD_FILESTAT + FILESTAT_FILETYPE) & BYTE_MASK).toBe(FT_FILE)
  expect(word(THREAD_FILESTAT + FILESTAT_SIZE)).toBe(text.length)
  expect(word(THREAD_FDSTAT) & BYTE_MASK).toBe(FT_FILE)
  const stat = (at: number) =>
    Array.from({ length: FILESTAT_BYTES / 4 }, (_, i) => word(at + i * 4))
  expect(stat(THREAD_FILESTAT)).toEqual(stat(MAIN_FILESTAT))
})

test("a thread seeks, tells, preads and pwrites a synthetic /etc file main opened as main does", async () => {
  const exit = await run(
    [
      bytes(PATHS, HOSTS_PATH),
      // One description for the thread, one for main's own steps.
      keep(0, openHosts(MAIN_FD)),
      keep(1, openHosts(SECOND_FD)),
      // Main uses the thread's descriptor first, so only main's image holds its binding.
      keep(2, `(call $fd_tell ${loaded(MAIN_FD)} (i32.const ${THREAD_FILESTAT}))`),
      runSteps(loaded(SECOND_FD), steps, MAIN_STEPS),
      spawnThread(loaded(MAIN_FD)),
      awaitWord(DONE),
      // Main reads the offset the thread's steps left on the shared description.
      keep(3, `(call $fd_tell ${loaded(MAIN_FD)} (i32.const ${MAIN_FILESTAT}))`),
    ].join("\n"),
    runSteps("(local.get $arg)", steps, THREAD_STEPS),
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  expect(answers(4)).toEqual([0, 0, 0, 0])
  expect(outcomes(steps, MAIN_STEPS)).toEqual(expected)
  expect(outcomes(steps, THREAD_STEPS)).toEqual(expected)
  expect(word(MAIN_FILESTAT)).toBe(END - 1)
})

test("a thread and main move one offset on a synthetic /etc file", async () => {
  const before: readonly Step[] = [{ kind: StepKind.TELL }, { kind: StepKind.READ, length: 4 }]
  const after: readonly Step[] = [
    { kind: StepKind.TELL },
    { kind: StepKind.SEEK, offset: 2, whence: VirtualWhence.CUR },
  ]
  const exit = await run(
    [
      bytes(PATHS, HOSTS_PATH),
      keep(0, openHosts(MAIN_FD)),
      // Main moves the offset before the thread's first call and between its calls.
      keep(
        1,
        `(call $fd_seek ${loaded(MAIN_FD)} (i64.const 6) (i32.const ${VirtualWhence.SET}) (i32.const ${MAIN_FILESTAT}))`,
      ),
      spawnThread(loaded(MAIN_FD)),
      awaitWord(READY),
      keep(
        2,
        `(call $fd_seek ${loaded(MAIN_FD)} (i64.const 5) (i32.const ${VirtualWhence.CUR}) (i32.const ${MAIN_FILESTAT + 8}))`,
      ),
      set(GO),
      awaitWord(DONE),
      keep(3, `(call $fd_tell ${loaded(MAIN_FD)} (i32.const ${MAIN_FILESTAT + 16}))`),
    ].join("\n"),
    [
      runSteps("(local.get $arg)", before, THREAD_STEPS),
      set(READY),
      awaitWord(GO),
      runSteps("(local.get $arg)", after, LATER_STEPS),
    ].join("\n"),
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  expect(answers(4)).toEqual([0, 0, 0, 0])
  expect(outcomes(before, THREAD_STEPS)).toEqual([
    { errno: 0, offset: 6 },
    { errno: 0, count: 4, text: HOSTS.slice(6, 10) },
  ])
  expect(outcomes(after, LATER_STEPS)).toEqual([
    { errno: 0, offset: 15 },
    { errno: 0, offset: 17 },
  ])
  expect([MAIN_FILESTAT, MAIN_FILESTAT + 8, MAIN_FILESTAT + 16].map(word)).toEqual([6, 15, 17])
})

test(
  "main reads a synthetic file after its opener returns with a queued cursor",
  async () => {
    const pending = new PendingCursor()
    try {
      const source = await threaded(
        [
          bytes(PATHS, HOSTS_PATH),
          awaitWord(READY),
          spawnThread(),
          awaitWord(MAIN_READY),
          iovec(THREAD_IOV, READ_BUFFER, HOSTS_PREFIX),
          keep(
            1,
            `(call $fd_read ${loaded(MAIN_FD)} (i32.const ${THREAD_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT}))`,
          ),
        ].join("\n"),
        [keep(0, openHosts(MAIN_FD)), awaitWord(GO)].join("\n"),
      )
      const command = await guests.start(source)
      guests.workers.interceptAttachments = pending.intercept
      await eventually(() => guests.workers.memories.size, 1)
      guests.workers.signal(READY)
      await pending.releaseOnStop(guests.workers, GO)
      guests.workers.signal(MAIN_READY)
      expect((await guests.program.settled(command)).exit).toMatchObject({
        kind: "exited",
        code: 0,
      })
      expect(answers(2)).toEqual([0, 0])
      expect(textAt(READ_BUFFER, word(THREAD_COUNT))).toBe(HOSTS.slice(0, HOSTS_PREFIX))
    } finally {
      pending.close()
    }
  },
  TEST_CAP_MS,
)

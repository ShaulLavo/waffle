import { afterEach, expect, test } from "bun:test"
import { EBADF } from "../core/control/errno.js"
import {
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
  RIGHT_FD_TELL,
  RIGHT_FD_WRITE,
  RIGHT_PATH_CREATE_DIRECTORY,
  RIGHT_PATH_CREATE_FILE,
  RIGHT_PATH_OPEN,
  RIGHT_POLL_FD_READWRITE,
} from "../core/rights.js"
import { O_CREAT, O_DIRECTORY, O_EXCL } from "../core/wasi/preview1-flags.js"
import {
  BUFFER,
  DONE,
  GO,
  MAIN_FD,
  MAIN_FDSTAT,
  PATHS,
  READY,
  READ_BUFFER,
  ROOT_FD,
  SECOND_FD,
  SiblingGuests,
  THREAD_COUNT,
  THREAD_FDSTAT,
  THREAD_FD,
  THREAD_IOV,
  WORD64,
  answer,
  awaitWord,
  bytes,
  iovec,
  keep,
  loaded,
  set,
  spawnThread,
} from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

// Main renumbers a fresh descriptor onto the number its thread keeps using. Each renumber
// replaces the slot at that number, so the thread's call names the old slot or the new one, as
// Linux's fdget binds a call to whichever description the number held when the call began. A
// call that resolved the number before a renumber and reached the kernel after it must run on
// the new slot, never fail EBADF: the number was open the whole time.
//
// A replaced call runs again at most `REPLACED_CALL_ATTEMPTS` times; past that it answers EBADF.
// Main renumbers again only once the thread finished a call since main last looked, so one call
// loses to at most two renumbers (three attempts) however slowly the host runs it. A fixed pause
// between renumbers is not enough: on a loaded host one request outlasts many pauses, and every
// rerun can lose again.

const RENUMBERS = 120
const CREATES = 200
/** How often main, waiting for the thread's next call, looks again whether the thread is done. */
const PROGRESS_RECHECK_NS = 1_000_000
/** Answer slots. */
const MAIN_FAILED = 0
const SUCCEEDED = 1
const BAD_DESCRIPTOR = 2
const OTHER_ERRNO = 3
const ANSWERS_KEPT = 4
const OPEN_BEFORE = 5
const OPEN_AFTER = 6
/** One `poll_oneoff` subscription (48 bytes) and its event (32 bytes). */
const SUBSCRIPTION = 2304
const EVENT = 2368
const SUBSCRIPTION_FD_READ = 1
const SUBSCRIPTION_TAG = 8
const SUBSCRIPTION_FD = 16
const EVENT_ERROR = 8
/** The name each create makes, written from its index. */
const THREAD_NAME = 2432
const LETTERS = 26
const LETTER_A = "a".charCodeAt(0)
/** The thread's finished calls, and the count main last renumbered after. */
const CALLS = 2448
const SEEN = 2452
const SEEK_SET = 0
/** Descriptors the open count probes: every one the test opens is below this. */
const PROBED_FDS = 64

const FILE_RIGHTS =
  RIGHT_FD_READ |
  RIGHT_FD_WRITE |
  RIGHT_FD_SEEK |
  RIGHT_FD_TELL |
  RIGHT_FD_FILESTAT_GET |
  RIGHT_POLL_FD_READWRITE
const DIRECTORY_RIGHTS = RIGHT_PATH_OPEN | RIGHT_PATH_CREATE_DIRECTORY | RIGHT_PATH_CREATE_FILE

const guests = new SiblingGuests()
afterEach(() => guests.dispose())
useGlobalWorkerRestore(afterEach)

/** Open `/` + the one-byte name at `path`, storing the descriptor at `out`. */
const openAt = (path: number, oflags: number, rights: bigint, out: number) =>
  `(call $path_open (i32.const ${ROOT_FD}) (i32.const 0) (i32.const ${path}) (i32.const 1)
    (i32.const ${oflags}) (i64.const ${rights}) (i64.const 0) (i32.const 0) (i32.const ${out}))`

const countFailure = (expression: string) =>
  `(if ${expression} (then (i32.store (i32.const ${answer(MAIN_FAILED)}) (i32.add ${loaded(answer(MAIN_FAILED))} (i32.const 1)))))`

/** Main waits until the thread finished a call since main's last renumber, or is done. */
const awaitProgress = `(block $moved (loop $progress
    (br_if $moved (i32.ne (i32.atomic.load (i32.const ${CALLS})) ${loaded(SEEN)}))
    (br_if $moved (i32.atomic.load (i32.const ${DONE})))
    (drop (memory.atomic.wait32 (i32.const ${CALLS}) ${loaded(SEEN)} (i64.const ${PROGRESS_RECHECK_NS})))
    (br $progress)))
  (i32.store (i32.const ${SEEN}) (i32.atomic.load (i32.const ${CALLS})))`

/** The thread counts a finished call and wakes main. */
const progressed = `(drop (i32.atomic.rmw.add (i32.const ${CALLS}) (i32.const 1)))
  (drop (memory.atomic.notify (i32.const ${CALLS}) (i32.const 1)))`

/** After the thread's next call, open the target again and renumber it onto the thread's number. */
const renumberOnce = (oflags: number, rights: bigint) =>
  [
    awaitProgress,
    countFailure(openAt(PATHS, oflags, rights, SECOND_FD)),
    countFailure(`(call $fd_renumber ${loaded(SECOND_FD)} ${loaded(MAIN_FD)})`),
  ].join("\n")

/** Bump answer `slot`. */
const bump = (slot: number) =>
  `(i32.store (i32.const ${answer(slot)}) (i32.add ${loaded(answer(slot))} (i32.const 1)))`

/** Tally the errno in `$r`: success, EBADF, or the last other errno. */
const tally = `(if (i32.eqz (local.get $r)) (then ${bump(SUCCEEDED)}))
  (if (i32.eq (local.get $r) (i32.const ${EBADF})) (then ${bump(BAD_DESCRIPTOR)}))
  (if (i32.and (i32.ne (local.get $r) (i32.const 0)) (i32.ne (local.get $r) (i32.const ${EBADF})))
    (then (i32.store (i32.const ${answer(OTHER_ERRNO)}) (local.get $r))))`

interface Family {
  readonly name: string
  readonly oflags: number
  readonly rights: bigint
  /** Thread setup before its loop. */
  readonly prelude: string
  /** Sets `$r` to the errno of one call on descriptor `$arg`. */
  readonly call: string
}

const FAMILIES: readonly Family[] = [
  {
    name: "fd_write",
    oflags: O_CREAT,
    rights: FILE_RIGHTS,
    prelude: iovec(THREAD_IOV, BUFFER, 2),
    call: `(local.set $r (call $fd_write (local.get $arg) (i32.const ${THREAD_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT})))`,
  },
  {
    name: "fd_read",
    oflags: O_CREAT,
    rights: FILE_RIGHTS,
    prelude: iovec(THREAD_IOV, READ_BUFFER, 2),
    call: `(local.set $r (call $fd_read (local.get $arg) (i32.const ${THREAD_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT})))`,
  },
  {
    name: "fd_seek",
    oflags: O_CREAT,
    rights: FILE_RIGHTS,
    prelude: "",
    call: `(local.set $r (call $fd_seek (local.get $arg) (i64.const 0) (i32.const ${SEEK_SET}) (i32.const ${WORD64})))`,
  },
  {
    name: "fd_fdstat_get",
    oflags: O_CREAT,
    rights: FILE_RIGHTS,
    prelude: "",
    call: `(local.set $r (call $fd_fdstat_get (local.get $arg) (i32.const ${THREAD_FDSTAT})))`,
  },
  {
    // A stat the guest's stat cache can answer makes no request; an open always does.
    name: "path_open beneath a directory descriptor",
    oflags: O_DIRECTORY,
    rights: DIRECTORY_RIGHTS,
    prelude: bytes(THREAD_NAME, "."),
    call: `(local.set $r (call $path_open (local.get $arg) (i32.const 0) (i32.const ${THREAD_NAME}) (i32.const 1)
        (i32.const ${O_DIRECTORY}) (i64.const 0) (i64.const 0) (i32.const 0) (i32.const ${THREAD_FD})))
      (if (i32.eqz (local.get $r)) (then (drop (call $fd_close ${loaded(THREAD_FD)}))))`,
  },
  {
    name: "poll_oneoff",
    oflags: O_CREAT,
    rights: FILE_RIGHTS,
    prelude: `(i32.store8 (i32.const ${SUBSCRIPTION + SUBSCRIPTION_TAG}) (i32.const ${SUBSCRIPTION_FD_READ}))
      (i32.store (i32.const ${SUBSCRIPTION + SUBSCRIPTION_FD}) (local.get $arg))`,
    call: `(local.set $r (call $poll_oneoff (i32.const ${SUBSCRIPTION}) (i32.const ${EVENT}) (i32.const 1) (i32.const ${THREAD_COUNT})))
      (if (i32.eqz (local.get $r)) (then (local.set $r (i32.load16_u (i32.const ${EVENT + EVENT_ERROR})))))`,
  },
]

/** Count in answer `slot` the descriptors below `PROBED_FDS` that are open. */
const countOpen = (slot: number) => `(local.set $i (i32.const 0))
  (block $probed (loop $probe
    (br_if $probed (i32.eq (local.get $i) (i32.const ${PROBED_FDS})))
    (if (i32.eqz (call $fd_fdstat_get (local.get $i) (i32.const ${MAIN_FDSTAT}))) (then ${bump(slot)}))
    (local.set $i (i32.add (local.get $i) (i32.const 1)))
    (br $probe)))`

/**
 * Main opens the target, starts the thread, and runs `rounds` of renumbers while it calls, then
 * waits for it. It counts its open descriptors before the thread starts and after it ends.
 */
function renumberingMain(family: Pick<Family, "oflags" | "rights">, rounds: string): string {
  return [
    bytes(PATHS, family.oflags === O_DIRECTORY ? "d" : "f"),
    bytes(BUFFER, "xy"),
    family.oflags === O_DIRECTORY
      ? `(drop (call $path_create_directory (i32.const ${ROOT_FD}) (i32.const ${PATHS}) (i32.const 1)))`
      : "",
    keep(ANSWERS_KEPT, openAt(PATHS, family.oflags, family.rights, MAIN_FD)),
    countOpen(OPEN_BEFORE),
    spawnThread(loaded(MAIN_FD)),
    awaitWord(READY),
    rounds,
    awaitWord(DONE),
    countOpen(OPEN_AFTER),
  ].join("\n")
}

for (const family of FAMILIES) {
  test(`${family.name} racing renumbers onto its descriptor never fails EBADF`, async () => {
    const exit = await guests.run(
      renumberingMain(
        family,
        `(local.set $i (i32.const 0))
        (block $renumbered (loop $renumber
          (br_if $renumbered (i32.eq (local.get $i) (i32.const ${RENUMBERS})))
          ${renumberOnce(family.oflags, family.rights)}
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $renumber)))
        ${set(GO)}`,
      ),
      [
        family.prelude,
        `(local.set $i (i32.const 0))
        (block $stopped (loop $call
          ${family.call}
          ${tally}
          ${progressed}
          (if (i32.eqz (local.get $i)) (then ${set(READY)}))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br_if $stopped (i32.atomic.load (i32.const ${GO})))
          (br $call)))`,
      ].join("\n"),
    )
    expect(exit).toMatchObject({ kind: "exited", code: 0 })
    const [mainFailed, succeeded, badDescriptor, other, opened] = guests.answers(5)
    expect({ mainFailed, badDescriptor, other, opened }).toEqual({
      mainFailed: 0,
      badDescriptor: 0,
      other: 0,
      opened: 0,
    })
    expect(succeeded).toBeGreaterThan(0)
    expect(guests.word(answer(OPEN_AFTER))).toBe(guests.word(answer(OPEN_BEFORE)))
  })
}

/** A letter for `index`, a WAT expression below `LETTERS`. */
const letter = (index: string) => `(i32.add (i32.const ${LETTER_A}) ${index})`

/**
 * Main renumbers onto its directory descriptor until the thread is done; the thread creates
 * `CREATES` new two-letter names beneath it, `create` setting `$r` for the name at `THREAD_NAME`.
 */
function creatingRace(create: string): Promise<unknown> {
  const directory = { oflags: O_DIRECTORY, rights: DIRECTORY_RIGHTS }
  return guests.run(
    renumberingMain(
      directory,
      `(block $renumbered (loop $renumber
        (br_if $renumbered (i32.atomic.load (i32.const ${DONE})))
        ${renumberOnce(directory.oflags, directory.rights)}
        (br $renumber)))`,
    ),
    `(local.set $i (i32.const 0))
    (block $made (loop $create
      (br_if $made (i32.eq (local.get $i) (i32.const ${CREATES})))
      (i32.store8 (i32.const ${THREAD_NAME}) ${letter(`(i32.div_u (local.get $i) (i32.const ${LETTERS}))`)})
      (i32.store8 (i32.const ${THREAD_NAME + 1}) ${letter(`(i32.rem_u (local.get $i) (i32.const ${LETTERS}))`)})
      ${create}
      ${tally}
      ${progressed}
      (if (i32.eqz (local.get $i)) (then ${set(READY)}))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $create)))`,
  )
}

test("a mkdir racing renumbers of its directory runs once: none fails EBADF or EEXIST", async () => {
  const exit = await creatingRace(
    `(local.set $r (call $path_create_directory (local.get $arg) (i32.const ${THREAD_NAME}) (i32.const 2)))`,
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  const [mainFailed, succeeded, badDescriptor, other, opened] = guests.answers(5)
  // Every name is new, so an EEXIST could only come from running a mkdir that already happened.
  expect({ mainFailed, succeeded, badDescriptor, other, opened }).toEqual({
    mainFailed: 0,
    succeeded: CREATES,
    badDescriptor: 0,
    other: 0,
    opened: 0,
  })
  expect(guests.word(answer(OPEN_AFTER))).toBe(guests.word(answer(OPEN_BEFORE)))
})

test("an exclusive create racing renumbers of its directory never runs again once it created", async () => {
  const exit = await creatingRace(
    `(local.set $r (call $path_open (local.get $arg) (i32.const 0) (i32.const ${THREAD_NAME}) (i32.const 2)
      (i32.const ${O_CREAT | O_EXCL}) (i64.const 0) (i64.const 0) (i32.const 0) (i32.const ${THREAD_FD})))
    (if (i32.eqz (local.get $r)) (then (drop (call $fd_close ${loaded(THREAD_FD)}))))`,
  )
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  const [mainFailed, succeeded, badDescriptor, other, opened] = guests.answers(5)
  // A replacement after the file was created refuses the open's later requests: the call fails
  // EBADF rather than create again, which would answer EEXIST for a name that was new, and keeps
  // no descriptor for the file it made.
  expect({ mainFailed, other, opened }).toEqual({ mainFailed: 0, other: 0, opened: 0 })
  expect(succeeded! + badDescriptor!).toBe(CREATES)
  expect(guests.word(answer(OPEN_AFTER))).toBe(guests.word(answer(OPEN_BEFORE)))
})

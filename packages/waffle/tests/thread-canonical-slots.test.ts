import { afterEach, expect, test } from "bun:test"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { WaitIdOptions, WaitIdType } from "../proc/types.js"
import {
  NET_DOMAIN_UNIX,
  NET_TYPE_STREAM,
  NET_MSG_DONTWAIT,
} from "../browser/net/socket-lane-layout.js"
import { EBADF, ENOTCAPABLE } from "../core/control/errno.js"
import {
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_FD_SEEK,
  RIGHT_FD_TELL,
  RIGHT_POLL_FD_READWRITE,
} from "../core/rights.js"
import { TtyIoctl } from "../proc/tty/table.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import {
  GO,
  answer,
  ROOT_FD,
  MAIN_FDSTAT,
  DONE,
  READY,
  MAIN_READY,
  PATHS,
  BUFFER,
  READ_BUFFER,
  MAIN_IOV,
  THREAD_IOV,
  MAIN_COUNT,
  THREAD_COUNT,
  MAIN_FD,
  SECOND_FD,
  PIPE,
  keep,
  bytes,
  iovec,
  set,
  awaitWord,
  spawnThread,
  loaded,
  openCreating,
  threaded,
  SiblingGuests,
} from "./fixtures/sibling-guests.js"

const guests = new SiblingGuests()
afterEach(() => guests.dispose())
useGlobalWorkerRestore(afterEach)
const { word, answers, textAt } = guests
const WRITE_END = PIPE + 4
const DUP_EXACT = 2
const dupImport = '(import "runtime_proc" "fd_dup" (func $dup (param i32 i32 i32) (result i32)))'
const replace = (source: number, target: number) =>
  `(call $dup ${loaded(source)} ${loaded(target)} (i32.const ${DUP_EXACT}))`

async function run(main: string[], sibling: string[], imports = "") {
  const command = await guests.start(
    await threaded(main.join("\n"), sibling.join("\n"), { imports }),
  )
  expect((await guests.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
}

test("I2: removing write from a warm pipe grant blocks the next write and leaves no extra byte", async () => {
  const write = `(call $fd_write ${loaded(WRITE_END)} (i32.const ${THREAD_IOV}) (i32.const 1) (i32.const ${THREAD_COUNT}))`
  await run(
    [
      keep(0, `(call $pipe (i32.const ${PIPE}))`),
      bytes(BUFFER, "ab"),
      spawnThread(),
      awaitWord(READY),
      keep(
        2,
        `(call $fd_fdstat_set_rights ${loaded(WRITE_END)} (i64.const ${RIGHT_POLL_FD_READWRITE}) (i64.const 0))`,
      ),
      set(GO),
      awaitWord(DONE),
      keep(4, `(call $fd_close ${loaded(WRITE_END)})`),
      iovec(MAIN_IOV, READ_BUFFER, 2),
      keep(
        5,
        `(call $fd_read ${loaded(PIPE)} (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))`,
      ),
    ],
    [
      iovec(THREAD_IOV, BUFFER, 1),
      keep(1, write),
      set(READY),
      awaitWord(GO),
      iovec(THREAD_IOV, BUFFER + 1, 1),
      keep(3, write),
    ],
  )
  expect(answers(6)).toEqual([0, 0, 0, ENOTCAPABLE, 0, 0])
  expect(word(MAIN_COUNT)).toBe(1)
  expect(textAt(READ_BUFFER, 1)).toBe("a")
})

// Main replaces the slot only after the sibling used it. It closes that same number only
// after the sibling used the replacement. The original and replacement are the same kind.
const REPLACED = 3000
const CLOSED = 3004
const ORIGINAL = 3016
const REPLACEMENT = 3024
const AFTER_DUP = 3032

function changes() {
  return [
    spawnThread(),
    awaitWord(READY),
    keep(3, replace(SECOND_FD, MAIN_FD)),
    set(REPLACED),
    awaitWord(MAIN_READY),
    keep(5, `(call $fd_close ${loaded(MAIN_FD)})`),
    set(CLOSED),
    awaitWord(DONE),
  ]
}

function acrossChanges(before: string, after: string) {
  return [
    keep(2, before),
    set(READY),
    awaitWord(REPLACED),
    keep(4, after),
    set(MAIN_READY),
    awaitWord(CLOSED),
    keep(6, after),
  ]
}

test("I3: a sibling's TIOCGPTN follows dup2 to the other master and fails after close", async () => {
  const open = (address: number) => `(call $openpt (i32.const 0) (i32.const ${address}))`
  const number = (fd: number, out: number) =>
    `(call $ioctl ${loaded(fd)} (i32.const ${TtyIoctl.TIOCGPTN}) (i32.const ${out}))`
  await run(
    [
      keep(0, open(MAIN_FD)),
      keep(1, open(SECOND_FD)),
      keep(7, number(SECOND_FD, REPLACEMENT)),
    ].concat(changes()),
    acrossChanges(number(MAIN_FD, ORIGINAL), number(MAIN_FD, AFTER_DUP)),
    `${dupImport}
    (import "runtime_proc" "tty_openpt" (func $openpt (param i32 i32) (result i32)))
    (import "runtime_proc" "tty_ioctl" (func $ioctl (param i32 i32 i32) (result i32)))`,
  )
  expect(answers(8)).toEqual([0, 0, 0, word(MAIN_FD), 0, 0, -EBADF, 0])
  expect(word(ORIGINAL)).not.toBe(word(REPLACEMENT))
  expect(word(AFTER_DUP)).toBe(word(REPLACEMENT))
})

test("I3: a sibling's send follows dup2 to the other socket peer and fails after close", async () => {
  const pair = (address: number) =>
    `(call $pair (i32.const ${NET_DOMAIN_UNIX}) (i32.const ${NET_TYPE_STREAM}) (i32.const 0) (i32.const ${address}))`
  const send = (ptr: number) =>
    `(call $send ${loaded(MAIN_FD)} (i32.const ${ptr}) (i32.const 1) (i32.const 0) (i32.const ${THREAD_COUNT}))`
  const receive = (pair: number, out: number) =>
    `(call $recv ${loaded(pair + 4)} (i32.const ${out}) (i32.const 1) (i32.const ${NET_MSG_DONTWAIT}) (i32.const ${MAIN_COUNT}))`
  await run(
    [
      keep(0, pair(ORIGINAL)),
      keep(1, pair(REPLACEMENT)),
      bytes(BUFFER, "xy"),
      `(i32.store (i32.const ${MAIN_FD}) ${loaded(ORIGINAL)})`,
      `(i32.store (i32.const ${SECOND_FD}) ${loaded(REPLACEMENT)})`,
    ].concat(
      changes(),
      keep(7, receive(ORIGINAL, READ_BUFFER)),
      keep(8, receive(REPLACEMENT, READ_BUFFER + 1)),
    ),
    acrossChanges(send(BUFFER), send(BUFFER + 1)),
    `${dupImport}
    (import "runtime_net" "socketpair" (func $pair (param i32 i32 i32 i32) (result i32)))
    (import "runtime_net" "send" (func $send (param i32 i32 i32 i32 i32) (result i32)))
    (import "runtime_net" "recv" (func $recv (param i32 i32 i32 i32 i32) (result i32)))`,
  )
  expect(answers(9)).toEqual([0, 0, 0, word(MAIN_FD), 0, 0, EBADF, 0, 0])
  expect(textAt(READ_BUFFER, 2)).toBe("xy")
})

const PAYLOAD = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
const SOURCE = 3200
const FIRST = 3300
const SECOND = 3400
const CURSOR = 3504
const fileRights = RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_FD_SEEK | RIGHT_FD_TELL

// Both images make the same number of one-byte reads. Trap on a short read, including EOF.
function readHalf(iov: number, count: number, destination: number) {
  return `(local.set $i (i32.const 0))
    (loop $read
      (i32.store (i32.const ${iov}) (i32.add (i32.const ${destination}) (local.get $i)))
      (if (call $fd_read ${loaded(MAIN_FD)} (i32.const ${iov}) (i32.const 1) (i32.const ${count})) (then unreachable))
      (if (i32.ne ${loaded(count)} (i32.const 1)) (then unreachable))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $read (i32.lt_u (local.get $i) (i32.const ${PAYLOAD.length / 2}))))`
}

test("I4: sibling reads consume each file position once and pread leaves their cursor alone", async () => {
  const tell = `(call $fd_tell ${loaded(MAIN_FD)} (i32.const ${CURSOR}))`
  await run(
    [
      bytes(PATHS, "f"),
      bytes(SOURCE, PAYLOAD),
      keep(0, openCreating(PATHS, 1, fileRights, MAIN_FD)),
      iovec(MAIN_IOV, SOURCE, PAYLOAD.length),
      keep(
        1,
        `(call $fd_write ${loaded(MAIN_FD)} (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))`,
      ),
      keep(
        2,
        `(call $fd_seek ${loaded(MAIN_FD)} (i64.const 0) (i32.const 0) (i32.const ${CURSOR}))`,
      ),
      iovec(MAIN_IOV, FIRST, 1),
      spawnThread(),
      awaitWord(READY),
      set(GO),
      readHalf(MAIN_IOV, MAIN_COUNT, FIRST),
      awaitWord(DONE),
      keep(4, tell),
    ],
    [
      iovec(THREAD_IOV, READ_BUFFER, 1),
      set(READY),
      awaitWord(GO),
      readHalf(THREAD_IOV, THREAD_COUNT, SECOND),
      iovec(THREAD_IOV, READ_BUFFER, 1),
      keep(
        3,
        `(call $fd_pread ${loaded(MAIN_FD)} (i32.const ${THREAD_IOV}) (i32.const 1) (i64.const 2) (i32.const ${THREAD_COUNT}))`,
      ),
    ],
  )
  expect(answers(5)).toEqual([0, 0, 0, 0, 0])
  const read = (start: number) => textAt(start, PAYLOAD.length / 2)
  for (const at of [FIRST, SECOND]) {
    const positions = read(at)
    expect(positions).toBe(Array.from(positions).sort().join(""))
  }
  expect(
    Array.from(read(FIRST) + read(SECOND))
      .sort()
      .join(""),
  ).toBe(PAYLOAD)
  expect(textAt(READ_BUFFER, 1)).toBe(PAYLOAD.charAt(2))
  expect(word(CURSOR)).toBe(PAYLOAD.length)
})

const REMAPPED_DIR = 9
const REMAPPED_FILE = 8
const REQUEST = 4000
const STATUS = 5000
const CHILD_STATUS = STATUS + 8
const CHILD = "/bin/check-grants"
const INHERITING = 16
const CHECKED = 42

test("T-I1 and I2: a sibling's spawn remaps a narrowed directory and a read-only file", async () => {
  const source = await compileWat(
    "check-grants",
    `(module
    (import "wasi_snapshot_preview1" "fd_fdstat_get" (func $stat (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1)
    (func (export "_start")
      (if (call $stat (i32.const ${REMAPPED_DIR}) (i32.const 0)) (then unreachable))
      (if (i64.ne (i64.load (i32.const ${INHERITING})) (i64.const ${RIGHT_FD_READ})) (then unreachable))
      ${iovec(MAIN_IOV, BUFFER, 1)}
      (if (i32.ne (call $write (i32.const ${REMAPPED_FILE}) (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))
        (i32.const ${ENOTCAPABLE})) (then unreachable))
      (call $exit (i32.const ${CHECKED}))))`,
  )
  const request = JSON.stringify({
    executable: CHILD,
    argv: [CHILD],
    env: {},
    cwd: "/",
    job: -1,
    fds: [
      { parent: ROOT_FD, child: REMAPPED_DIR },
      { parent: ROOT_FD + 1, child: REMAPPED_FILE },
    ],
  })
  const main = [
    bytes(PATHS, "r"),
    bytes(REQUEST, request),
    spawnThread(),
    keep(0, openCreating(PATHS, 1, RIGHT_FD_READ, MAIN_FD)),
    keep(1, `(call $fd_fdstat_get (i32.const ${ROOT_FD}) (i32.const ${MAIN_FDSTAT}))`),
    keep(
      2,
      `(call $fd_fdstat_set_rights (i32.const ${ROOT_FD}) (i64.load (i32.const ${MAIN_FDSTAT + 8})) (i64.const ${RIGHT_FD_READ}))`,
    ),
    set(GO),
    awaitWord(DONE),
    keep(
      4,
      `(call $waitid (i32.const ${WaitIdType.P_PID}) ${loaded(answer(3))} (i32.const ${WaitIdOptions.WEXITED}) (i32.const ${STATUS}))`,
    ),
  ]
  const sibling = [
    awaitWord(GO),
    keep(3, `(call $spawn (i32.const ${REQUEST}) (i32.const ${request.length}))`),
  ]
  const parent = await threaded(main.join("\n"), sibling.join("\n"), {
    imports: '(import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))',
  })
  const command = await guests.start(parent, [{ path: CHILD, source: async () => source }])
  expect((await guests.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
  expect(word(MAIN_FD)).toBe(ROOT_FD + 1)
  expect(answers(3)).toEqual([0, 0, 0])
  expect(word(answer(3))).toBeGreaterThan(0)
  expect(word(answer(4))).toBe(0)
  expect(word(STATUS)).toBe(word(answer(3)))
  expect(word(CHILD_STATUS)).toBe(CHECKED)
})

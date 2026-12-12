import { afterEach, expect, test } from "bun:test"
import type { PackageProgram } from "../programs/index.js"
import { EBADF, ENOTSUP } from "../core/control/errno.js"
import { O_CLOEXEC, O_CREAT } from "../core/wasi/constants.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_FD_SEEK } from "../core/rights.js"
import {
  GO,
  DONE,
  PATHS,
  READ_BUFFER,
  MAIN_IOV,
  BUFFER,
  ROOT_FD,
  threaded,
  MAIN_COUNT,
  MAIN_FD,
  PIPE,
  keep,
  bytes,
  iovec,
  set,
  awaitWord,
  spawnThread,
  loaded,
  openCreating,
  SiblingGuests,
} from "./fixtures/sibling-guests.js"
import { CHILD_STATUS, spawnAndWait } from "./fixtures/sibling-spawn.js"
import { TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

// A thread that spawns a process hands it a descriptor only main bound: the thread's own image
// never used it, so the kernel resolves the parent descriptor from the process's one table, and
// the page records the relayed pipe end the child's lane adopts.

/** The spawn or exec request's JSON, written by main once it knows the descriptor. */
const REQUEST = 3072
const CHILD = "/bin/child"
/** Stands for the parent descriptor's one decimal digit until main stores it. */
const PLACEHOLDER = "#"
const DIGIT_ZERO = "0".charCodeAt(0)
const LARGEST_DIGIT = 9
const MAIN_EXIT = 5
const OUTPUT = "ok"
/** The `runtime_proc` call that starts the child, by its import name. */
const Start = { SPAWN: "spawn", EXEC: "exec" } as const
type Start = (typeof Start)[keyof typeof Start]

const guests = new SiblingGuests()
afterEach(() => guests.dispose())
useGlobalWorkerRestore(afterEach)
const { run, word, textAt, answers } = guests

/** Writes "ok" to its descriptor 1 and exits with that write's errno. */
const child = (): Promise<PackageProgram> =>
  compileWat(
    "thread-spawn-child",
    `(module
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
      (memory (export "memory") 1)
      (data (i32.const 16) "${OUTPUT}")
      (func (export "_start")
        (i32.store (i32.const 0) (i32.const 16))
        (i32.store (i32.const 4) (i32.const ${OUTPUT.length}))
        (call $proc_exit (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))))`,
  ).then((source) => ({ path: CHILD, source: async () => source }))

/** A request mapping the child's descriptor 1 to the parent descriptor main stores later. */
function request(operation: Start): string {
  return JSON.stringify({
    executable: CHILD,
    argv: [CHILD],
    env: {},
    cwd: "/",
    ...(operation === Start.SPAWN ? { job: -1 } : {}),
    fds: [{ child: 1, parent: PLACEHOLDER }],
  }).replace(`"${PLACEHOLDER}"`, PLACEHOLDER)
}

/** Write `json` to REQUEST with the descriptor at `fd` in place of its placeholder. */
const writeRequest = (json: string, fd: number) =>
  [
    bytes(REQUEST, json),
    `(i32.store8 (i32.const ${REQUEST + json.indexOf(PLACEHOLDER)})
      (i32.add (i32.const ${DIGIT_ZERO}) ${loaded(fd)}))`,
  ].join("\n")

const call = (operation: Start, json: string) =>
  `(call $${operation} (i32.const ${REQUEST}) (i32.const ${json.length}))`

test("a thread spawns a child with a pipe end only main bound, and main reads its output", async () => {
  const json = request(Start.SPAWN)
  const exit = await run(
    [
      // The thread starts before the pipe exists, so its image never sees the binding.
      spawnThread(),
      keep(0, `(call $pipe (i32.const ${PIPE}))`),
      writeRequest(json, PIPE + 4),
      set(GO),
      awaitWord(DONE),
      keep(2, `(call $fd_close ${loaded(PIPE + 4)})`),
      iovec(MAIN_IOV, READ_BUFFER, OUTPUT.length),
      keep(
        3,
        `(call $fd_read ${loaded(PIPE)} (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))`,
      ),
    ].join("\n"),
    [awaitWord(GO), keep(1, `(i32.gt_s ${call(Start.SPAWN, json)} (i32.const 0))`)].join("\n"),
    [await child()],
  )
  expect(word(PIPE + 4)).toBeLessThanOrEqual(LARGEST_DIGIT)
  expect(exit).toMatchObject({ kind: "exited", code: 0 })
  expect(answers(4)).toEqual([0, 1, 0, 0])
  expect(word(MAIN_COUNT)).toBe(OUTPUT.length)
  expect(textAt(READ_BUFFER, OUTPUT.length)).toBe(OUTPUT)
})

test("a thread's exec of its threaded process is refused, and the process runs on", async () => {
  const json = request(Start.EXEC)
  const exit = await run(
    [
      bytes(PATHS, "o"),
      spawnThread(),
      keep(0, openCreating(PATHS, 1, RIGHT_FD_READ | RIGHT_FD_WRITE, MAIN_FD)),
      writeRequest(json, MAIN_FD),
      set(GO),
      awaitWord(DONE),
      `(call $proc_exit (i32.const ${MAIN_EXIT}))`,
    ].join("\n"),
    [awaitWord(GO), keep(1, call(Start.EXEC, json))].join("\n"),
    [await child()],
  )
  // Exec first ends the other threads, which a threaded process cannot do yet.
  expect(exit).toMatchObject({ kind: "exited", code: MAIN_EXIT })
  expect(answers(2)).toEqual([0, -ENOTSUP])
  expect(await guests.program.runtime.filesystem.readText("/o")).toBe("")
})

const INHERITED = ROOT_FD + 1
const DUP_EXACT = 2
const DUPLICATED_STDERR = 9
const PIPE_KIND = 1

/** Read the first byte at the shared offset, then write it to a captured destination. */
function readAndEcho(output: number) {
  return compileWat(
    "read-and-echo",
    `(module
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (import "runtime_proc" "fd_kind" (func $kind (param i32) (result i32)))
    (memory (export "memory") 1)
    (func (export "_start")
      (if (i32.ne (call $kind (i32.const ${output})) (i32.const ${PIPE_KIND})) (then unreachable))
      ${iovec(MAIN_IOV, BUFFER, 1)}
      (if (call $read (i32.const ${INHERITED}) (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT})) (then unreachable))
      (call $exit (call $write (i32.const ${output}) (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT})))))`,
  )
}

async function exactSpawn(output: number) {
  const source = await threaded(
    [
      bytes(PATHS, "inherited"),
      keep(
        0,
        openCreating(
          PATHS,
          "inherited".length,
          RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_FD_SEEK,
          MAIN_FD,
        ),
      ),
      bytes(BUFFER, "xy"),
      iovec(MAIN_IOV, BUFFER, 2),
      keep(
        1,
        `(call $fd_pwrite ${loaded(MAIN_FD)} (i32.const ${MAIN_IOV}) (i32.const 1) (i64.const 0) (i32.const ${MAIN_COUNT}))`,
      ),
      output === DUPLICATED_STDERR
        ? keep(2, `(call $fd_dup (i32.const 2) (i32.const ${output}) (i32.const ${DUP_EXACT}))`)
        : "",
      spawnThread(),
      awaitWord(DONE),
      iovec(MAIN_IOV, READ_BUFFER, 1),
      keep(
        5,
        `(call $fd_read ${loaded(MAIN_FD)} (i32.const ${MAIN_IOV}) (i32.const 1) (i32.const ${MAIN_COUNT}))`,
      ),
    ].join("\n"),
    spawnAndWait(CHILD, 3, true),
    '(import "runtime_proc" "fd_dup" (func $fd_dup (param i32 i32 i32) (result i32)))',
  )
  const command = await guests.start(source, [{ path: CHILD, source: () => readAndEcho(output) }])
  const result = await guests.program.settled(command)
  expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
  expect(word(MAIN_FD)).toBe(INHERITED)
  const [opened, written, duplicated, pid, waited, read] = answers(6)
  expect([opened, written, waited, read]).toEqual([0, 0, 0, 0])
  if (output === DUPLICATED_STDERR) expect(duplicated).toBe(output)
  expect(pid).toBeGreaterThan(0)
  expect(word(CHILD_STATUS)).toBe(0)
  expect(textAt(READ_BUFFER, word(MAIN_COUNT))).toBe("y")
  return [result.stdout, result.stderr].map(({ bytes }) => new TextDecoder().decode(bytes))
}

test(
  "a sibling's exact spawn preserves default stdio and the file offset shared with main",
  async () => {
    expect(await exactSpawn(1)).toEqual(["x", ""])
  },
  TEST_CAP_MS,
)

test(
  "a sibling's exact spawn keeps a duplicated stderr as a pipe to the original destination",
  async () => {
    expect(await exactSpawn(DUPLICATED_STDERR)).toEqual(["", "x"])
  },
  TEST_CAP_MS,
)

test(
  "exact spawn omits a sibling's marked open and inherits its unmarked neighbor",
  async () => {
    const check = await compileWat(
      "check-inheritance",
      `(module
      (import "wasi_snapshot_preview1" "fd_fdstat_get" (func $stat (param i32 i32) (result i32)))
      (memory (export "memory") 1)
      (func (export "_start")
        (if (i32.ne (call $stat (i32.const ${INHERITED}) (i32.const 0)) (i32.const ${EBADF})) (then unreachable))
        (if (call $stat (i32.const ${INHERITED + 1}) (i32.const 0)) (then unreachable))))`,
    )
    const parent = await threaded(
      [
        bytes(PATHS, "f"),
        spawnThread(),
        awaitWord(GO),
        spawnAndWait(CHILD, 2, true),
        set(DONE),
      ].join("\n"),
      [
        keep(
          0,
          `(call $mode (i32.const ${ROOT_FD}) (i32.const 0) (i32.const ${PATHS}) (i32.const 1)
        (i32.const ${O_CREAT | O_CLOEXEC}) (i64.const ${RIGHT_FD_READ}) (i64.const 0)
        (i32.const 0) (i32.const ${0o600}) (i32.const ${MAIN_FD}))`,
        ),
        keep(1, openCreating(PATHS, 1, RIGHT_FD_READ, MAIN_FD + 4)),
        set(GO),
        awaitWord(DONE),
      ].join("\n"),
      '(import "runtime_fs" "path_open_mode" (func $mode (param i32 i32 i32 i32 i32 i64 i64 i32 i32 i32) (result i32)))',
    )
    const command = await guests.start(parent, [{ path: CHILD, source: async () => check }])
    const result = await guests.program.settled(command)
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect([word(MAIN_FD), word(MAIN_FD + 4)]).toEqual([INHERITED, INHERITED + 1])
    const [marked, plain, pid, waited] = answers(4)
    expect([marked, plain, waited]).toEqual([0, 0, 0])
    expect(pid).toBeGreaterThan(0)
    expect(word(CHILD_STATUS)).toBe(0)
  },
  TEST_CAP_MS,
)

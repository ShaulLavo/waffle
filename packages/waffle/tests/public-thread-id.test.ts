import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { execFileSync } from "node:child_process"
import type { RuntimeWorkerRequest } from "../browser/worker/contracts.js"
import { readStartProgress } from "../browser/worker/memory.js"
import { EAGAIN, EINVAL, ENOSYS, ESRCH } from "../core/control/errno.js"
import { MAIN_IMAGE, ParkLaneWord, PermitState } from "../core/control/park-lane.js"
import { RunState } from "../proc/directory/admission.js"
import { PID_MAX } from "../proc/identity.js"
import { Signal } from "../proc/types.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { Gate, LaunchObserver } from "./fixtures/launch-observer.js"
import { eventually, HANG_CAP_MS, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import {
  GO,
  MAIN_READY,
  READY,
  answer,
  bytes,
  awaitWord,
  keep,
  loaded,
  set,
  threaded,
} from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

let launch: LaunchObserver
beforeEach(() => {
  launch = new LaunchObserver()
})
afterEach(() => launch.dispose())
useGlobalWorkerRestore(afterEach)

const imports = `
  (import "runtime_proc" "thread_id" (func $task (result i32)))
  (import "runtime_proc" "process_id" (func $group (result i32)))
  (import "runtime_proc" "getpid" (func $row (result i32)))`
const start = `
  (global $initial (mut i32) (i32.const 0))
  (func $init (global.set $initial (call $task)))
  (start $init)`
const read = (slot: number) => launch.images.word(answer(slot))
const record = (slot: number) =>
  [
    keep(slot, "(global.get $initial)"),
    keep(slot + 1, "(call $task)"),
    keep(slot + 2, "(call $group)"),
    keep(slot + 3, "(call $row)"),
  ].join("\n")
const values = (slot: number) => Array.from({ length: 4 }, (_, i) => read(slot + i))
const LEADER = 0
const CHILD = 4
const NESTED = 8
const SPAWN = 12
const CHILD_ARG = 13
const NESTED_SPAWN = 14
const NESTED_ARG = 15
const RETURN = 128
const NESTED_READY = 132

const spawn = keep(SPAWN, "(call $thread_spawn (i32.const 0))")
const main = `${record(LEADER)} ${spawn} ${set(MAIN_READY)} ${awaitWord(RETURN)}`

async function tasks(pid: number) {
  const dir = await launch.program.runtime.filesystem.lookup(`/proc/${pid}/task`)
  if (dir?.kind !== "dir") throw new Error("missing task list")
  const ids = Array.from(dir.children.keys(), Number)
  ids.sort((a, b) => a - b)
  return ids
}

function taskFacts(pid: number, tid: number, status: string) {
  return {
    leader: pid === tid,
    group: status.includes(`\nTgid:\t${pid}\n`),
    member: status.includes(`\nPid:\t${tid}\n`),
  }
}

// Read each native task's status while that task is still running.
function linuxTasks() {
  const probe = `
import json, os, threading
from concurrent.futures import ThreadPoolExecutor
def task():
    pid, tid = os.getpid(), threading.get_native_id()
    with open(f"/proc/{pid}/task/{tid}/status") as f:
        return pid, tid, f.read()
with ThreadPoolExecutor(1) as pool:
    print(json.dumps([task(), pool.submit(task).result()]))
`
  const result = execFileSync("python3", ["-c", probe], { encoding: "utf8", timeout: HANG_CAP_MS })
  const rows: [number, number, string][] = JSON.parse(result)
  return rows.map(([pid, tid, status]) => taskFacts(pid, tid, status))
}

test(
  "start and entry see the public tasks even when local ids name other tasks",
  async () => {
    const source = await threaded(
      main,
      `(if (local.get $arg) (then
        ${record(NESTED)} ${keep(NESTED_ARG, "(local.get $tid)")} ${set(NESTED_READY)})
      (else
        ${record(CHILD)} ${keep(CHILD_ARG, "(local.get $tid)")}
        ${keep(NESTED_SPAWN, "(call $thread_spawn (i32.const 1))")} ${set(READY)}))
      ${awaitWord(GO)}`,
      imports,
      start,
    )
    const command = await launch.start(source, Gate.ADMISSION)
    const pid = launch.main!.runtimeProcess!.pid
    expect(values(LEADER)).toEqual([pid, pid, pid, pid])
    // The sibling parks for its permit before installing bindings or reading its task ID.
    const lane = new Int32Array(launch.sibling!.parkLane!)
    await eventually(() => Atomics.notify(lane, ParkLaneWord.PARK, 1), 1)
    const sample = new BigInt64Array(launch.sibling!.memoryObservation!)
    expect(readStartProgress(Atomics.load(sample, 0))?.step).toBe("runtime-loaded")
    expect(launch.permit).toBe(PermitState.PENDING)
    expect(Atomics.load(lane, ParkLaneWord.SECONDARY_TASK)).toBe(MAIN_IMAGE)
    launch.release()
    await eventually(() => launch.images.word(NESTED_READY), 1)
    await eventually(() => launch.images.word(MAIN_READY), 1)
    await eventually(() => launch.images.word(READY), 1)
    const child = read(CHILD)
    const nested = read(NESTED)
    expect(values(CHILD)).toEqual([child, child, pid, pid])
    expect(values(NESTED)).toEqual([nested, nested, pid, pid])
    expect([read(SPAWN), read(CHILD_ARG)]).toEqual([pid, pid])
    expect([read(NESTED_SPAWN), read(NESTED_ARG)]).toEqual([child, child])
    expect(await tasks(pid)).toEqual([pid, child, nested])
    const fs = launch.program.runtime.filesystem
    const status = async (tid: number) =>
      taskFacts(pid, tid, (await fs.readText(`/proc/${pid}/task/${tid}/status`))!)
    const actual = [await status(pid), await status(child)]
    expect(actual).toEqual([
      { leader: true, group: true, member: true },
      { leader: false, group: true, member: true },
    ])
    if (process.platform === "linux") expect(actual).toEqual(linuxTasks())
    expect(await status(nested)).toEqual(actual[1]!)
    launch.images.signal(GO)
    for (const local of [read(SPAWN), read(NESTED_SPAWN)])
      await eventually(() => launch.images.retired(local), true)
    expect(await tasks(pid)).toEqual([pid])
    launch.images.signal(RETURN)
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
  },
  TEST_CAP_MS,
)

test(
  "a secondary keeps the granted ID through a stop and a later park tag change",
  async () => {
    const source = await threaded(
      `${spawn} ${awaitWord(READY)}`,
      `${record(CHILD)} ${set(READY)}`,
      imports,
      start,
    )
    const command = await launch.start(source, Gate.READY)
    await eventually(() => launch.held(), true)
    const words = new Int32Array(launch.sibling!.parkLane!)
    const id = Atomics.load(words, ParkLaneWord.SECONDARY_TASK)
    const pid = launch.main!.runtimeProcess!.pid
    expect(id).toBeGreaterThan(pid)
    expect(launch.permit).toBe(PermitState.GRANTED)
    await command.signal(Signal.SIGSTOP)
    Atomics.store(words, ParkLaneWord.SECONDARY_TASK, MAIN_IMAGE)
    launch.release()
    await eventually(() => launch.state, RunState.STOPPED)
    expect(launch.images.word(READY)).toBe(0)
    await command.signal(Signal.SIGCONT)
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
    expect(values(CHILD)).toEqual([id, id, pid, pid])
  },
  TEST_CAP_MS,
)

function tag(id: number) {
  return {
    reason: `invalid task ID ${id}`,
    change: (req: RuntimeWorkerRequest) =>
      Atomics.store(new Int32Array(req.parkLane!), ParkLaneWord.SECONDARY_TASK, id),
    diagnostic: "invalid secondary task ID",
  }
}

test.each([
  tag(MAIN_IMAGE),
  tag(-1),
  tag(PID_MAX),
  {
    reason: "revoked permit and missing tag",
    change: (req: RuntimeWorkerRequest) => {
      const words = new Int32Array(req.parkLane!)
      Atomics.store(words, ParkLaneWord.SECONDARY_TASK, MAIN_IMAGE)
      Atomics.store(words, ParkLaneWord.PERMIT, PermitState.REVOKED)
    },
    diagnostic: "owner refused",
  },
  {
    reason: "missing owner",
    change: (req: RuntimeWorkerRequest) => {
      req.processOwner = undefined
    },
    diagnostic: "owner start permit",
  },
  {
    reason: "missing park lane",
    change: (req: RuntimeWorkerRequest) => {
      req.parkLane = undefined
    },
    diagnostic: "park lane",
  },
])(
  "a secondary with $reason never runs its start section",
  async ({ change, diagnostic }) => {
    const source = await threaded(
      `${set(MAIN_READY)} ${spawn}`,
      set(READY),
      "",
      `(func $init (if ${loaded(MAIN_READY)} (then ${set(GO)}))) (start $init)`,
    )
    const command = await launch.start(source, Gate.BOOTSTRAP)
    await eventually(() => launch.permit, PermitState.GRANTED)
    change(launch.sibling!)
    const errors = spyOn(console, "error").mockImplementation(() => {})
    try {
      launch.release()
      expect((await launch.program.settled(command)).exit).toMatchObject({
        kind: "exited",
        code: 0,
      })
      expect(read(SPAWN)).toBe(-EAGAIN)
      expect([launch.images.word(GO), launch.images.word(READY)]).toEqual([0, 0])
      expect(launch.images.started.size).toBe(0)
      expect(errors.mock.calls.flat().map(String).join(" ")).toContain(diagnostic)
    } finally {
      errors.mockRestore()
    }
  },
  TEST_CAP_MS,
)

test(
  "a typed row and its shared secondary have their own tasks in the caller's group",
  async () => {
    const path = "/bin/member"
    const request = JSON.stringify({
      executable: path,
      argv: [path],
      env: {},
      cwd: "/",
      job: -1,
      fds: [],
      processKind: "thread",
    })
    // A typed member has a separate job. waitid selects only child processes.
    const parent = await compileWat(
      "typed-parent",
      `(module
    (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
    (import "runtime_proc" "job_of" (func $job (param i32) (result i32)))
    (import "runtime_proc" "wait_job" (func $wait (param i32 i32 i32) (result i32)))
    (memory (export "memory") 1)
    (func (export "_start") (local $member i32)
      ${bytes(0, request)}
      (local.set $member (call $spawn (i32.const 0) (i32.const ${request.length})))
      (if (i32.le_s (local.get $member) (i32.const 0)) (then unreachable))
      (if (call $wait (call $job (local.get $member)) (i32.const 0) (i32.const 0))
        (then unreachable))
      (if (i32.or (i32.load (i32.const 0)) (i32.load (i32.const 4))) (then unreachable))))`,
    )
    const member = await threaded(
      main,
      `${record(CHILD)} ${set(READY)} ${awaitWord(GO)}`,
      imports,
      start,
    )
    launch.images.install()
    const command = await launch.program.start(parent, { filesystem: { storage: "memory" } }, [
      { path, source: async () => member },
    ])
    await eventually(() => launch.images.memories.size, 1)
    await eventually(() => launch.images.word(MAIN_READY), 1)
    await eventually(() => launch.images.word(READY), 1)
    const row = read(LEADER)
    const group = read(LEADER + 2)
    const child = read(CHILD)
    expect(row).not.toBe(group)
    expect(values(LEADER)).toEqual([row, row, group, row])
    expect(values(CHILD)).toEqual([child, child, group, row])
    expect(await tasks(group)).toEqual([group, row, child])
    const fs = launch.program.runtime.filesystem
    expect(await fs.readText(`/proc/${group}/comm`)).toBe("threaded\n")
    expect(await fs.readText(`/proc/${row}/comm`)).toBe("member\n")
    expect(await fs.readText(`/proc/${row}/task/${child}/comm`)).toBe("member\n")
    launch.images.signal(GO)
    await eventually(() => launch.images.retired(read(SPAWN)), true)
    expect(await tasks(group)).toEqual([group, row])
    launch.images.signal(RETURN)
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
  },
  TEST_CAP_MS,
)

test(
  "a borrowed child sees its reserved PID and fork_restore hands the parent its task back",
  async () => {
    const source = await compileWat(
      "fork-task",
      `(module
    ${imports}
    (import "runtime_proc" "fork_begin" (func $begin (result i32)))
    (import "runtime_proc" "fork_exit" (func $exit (param i32) (result i32)))
    (import "runtime_proc" "fork_restore" (func $restore (result i32)))
    (import "runtime_proc" "fork_reserve" (func $reserve (result i32)))
    (import "runtime_proc" "fork_resume" (func $resume (result i32)))
    (memory (export "memory") 1)
    (func (export "_start") (local $parent i32) (local $child i32)
      (local.set $parent (call $task))
      (if (i32.ne (call $reserve) (i32.const ${-ENOSYS})) (then unreachable))
      (if (i32.ne (call $resume) (i32.const ${-ENOSYS})) (then unreachable))
      (if (call $begin) (then unreachable))
      (local.set $child (call $task))
      (if (i32.eq (local.get $child) (local.get $parent)) (then unreachable))
      (if (i32.ne (local.get $child) (call $group)) (then unreachable))
      (if (i32.ne (local.get $child) (call $row)) (then unreachable))
      (if (i32.ne (call $exit (i32.const 0)) (i32.const 1)) (then unreachable))
      (if (i32.ne (local.get $child) (call $restore)) (then unreachable))
      (if (i32.ne (local.get $parent) (call $task)) (then unreachable))))`,
    )
    const command = await launch.program.start(source, { filesystem: { storage: "memory" } })
    expect((await command.result).exit).toMatchObject({ kind: "exited", code: 0 })
  },
  TEST_CAP_MS,
)

const peerImports = `${imports}
  (import "runtime_proc" "thread_id_of" (func $peer (param i32) (result i32)))`
// Each image asks for local thread 2 in its start section. Only a granted local 2 answers.
const peerStart = `
  (global $initial (mut i32) (i32.const 0))
  (global $early (mut i32) (i32.const 0))
  (func $init
    (global.set $initial (call $task))
    (global.set $early (call $peer (i32.const 2))))
  (start $init)`
/** libc's private lock value for its initial pthread, normalized before the call. */
const LIBC_MAIN_SENTINEL = 0x3fffffff
const peer = (slot: number, selector: number | string) =>
  keep(slot, `(call $peer ${typeof selector === "number" ? `(i32.const ${selector})` : selector})`)

test(
  "thread_id_of resolves local selectors in the caller's own set from start, entry and main",
  async () => {
    const LOOKUPS = 20
    const AFTER = 32
    const THREAD = 40
    const DONE_AFTER = 136
    const main = [
      keep(LOOKUPS, "(global.get $early)"),
      peer(LOOKUPS + 1, 1),
      peer(LOOKUPS + 2, 0),
      peer(LOOKUPS + 3, LIBC_MAIN_SENTINEL),
      peer(LOOKUPS + 4, -1),
      spawn,
      // The creator asks before the child's C code can run.
      peer(LOOKUPS + 5, 2),
      peer(LOOKUPS + 6, 3),
      set(MAIN_READY),
      awaitWord(RETURN),
      peer(AFTER, 2),
      peer(AFTER + 1, 1),
      set(DONE_AFTER),
    ].join("\n")
    const thread = [
      keep(THREAD, "(global.get $early)"),
      keep(THREAD + 1, "(call $task)"),
      peer(THREAD + 2, 1),
      peer(THREAD + 3, "(local.get $tid)"),
      keep(THREAD + 4, "(local.get $tid)"),
      set(READY),
      awaitWord(GO),
    ].join("\n")
    const source = await threaded(main, thread, peerImports, peerStart)
    const command = await launch.start(source)
    const pid = launch.main!.runtimeProcess!.pid
    await eventually(() => launch.images.word(MAIN_READY), 1)
    await eventually(() => launch.images.word(READY), 1)
    const child = read(THREAD + 1)
    expect(child).toBeGreaterThan(pid)
    expect(read(SPAWN)).toBe(2)
    expect(Array.from({ length: 7 }, (_, i) => read(LOOKUPS + i))).toEqual([
      -ESRCH,
      pid,
      -EINVAL,
      -EINVAL,
      -EINVAL,
      child,
      -ESRCH,
    ])
    expect(Array.from({ length: 5 }, (_, i) => read(THREAD + i))).toEqual([
      child,
      child,
      pid,
      child,
      2,
    ])
    expect(await tasks(pid)).toEqual([pid, child])
    launch.images.signal(GO)
    await eventually(() => launch.images.retired(2), true)
    launch.images.signal(RETURN)
    await eventually(() => launch.images.word(DONE_AFTER), 1)
    expect([read(AFTER), read(AFTER + 1)]).toEqual([-ESRCH, pid])
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
  },
  TEST_CAP_MS,
)

test(
  "a typed row resolves its own local numbers to its execution row and its secondary",
  async () => {
    const path = "/bin/member"
    const request = JSON.stringify({
      executable: path,
      argv: [path],
      env: {},
      cwd: "/",
      job: -1,
      fds: [],
      processKind: "thread",
    })
    const parent = await compileWat(
      "typed-parent",
      `(module
    (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
    (import "runtime_proc" "job_of" (func $job (param i32) (result i32)))
    (import "runtime_proc" "wait_job" (func $wait (param i32 i32 i32) (result i32)))
    (import "runtime_proc" "thread_id_of" (func $peer (param i32) (result i32)))
    (memory (export "memory") 1)
    (func (export "_start") (local $member i32)
      ${bytes(0, request)}
      ;; The leader has no secondary, so its local 2 names nothing even though the member does.
      (if (i32.ne (call $peer (i32.const 2)) (i32.const ${-ESRCH})) (then unreachable))
      (local.set $member (call $spawn (i32.const 0) (i32.const ${request.length})))
      (if (i32.le_s (local.get $member) (i32.const 0)) (then unreachable))
      (if (call $wait (call $job (local.get $member)) (i32.const 0) (i32.const 0))
        (then unreachable))
      (if (i32.ne (call $peer (i32.const 2)) (i32.const ${-ESRCH})) (then unreachable))))`,
    )
    const LOOKUPS = 20
    const member = await threaded(
      [
        keep(LOOKUPS, "(call $task)"),
        keep(LOOKUPS + 1, "(call $group)"),
        spawn,
        peer(LOOKUPS + 2, 1),
        peer(LOOKUPS + 3, 2),
        set(MAIN_READY),
        awaitWord(RETURN),
      ].join("\n"),
      `${keep(LOOKUPS + 4, "(call $task)")} ${peer(LOOKUPS + 5, 1)} ${set(READY)} ${awaitWord(GO)}`,
      peerImports,
      peerStart,
    )
    launch.images.install()
    const command = await launch.program.start(parent, { filesystem: { storage: "memory" } }, [
      { path, source: async () => member },
    ])
    await eventually(() => launch.images.memories.size, 1)
    await eventually(() => launch.images.word(MAIN_READY), 1)
    await eventually(() => launch.images.word(READY), 1)
    const row = read(LOOKUPS)
    const group = read(LOOKUPS + 1)
    const child = read(LOOKUPS + 4)
    expect(row).not.toBe(group)
    expect([read(LOOKUPS + 2), read(LOOKUPS + 3), read(LOOKUPS + 5)]).toEqual([row, child, row])
    expect(await tasks(group)).toEqual([group, row, child])
    launch.images.signal(GO)
    await eventually(() => launch.images.retired(2), true)
    launch.images.signal(RETURN)
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
  },
  TEST_CAP_MS,
)

test(
  "a borrowed fork child cannot resolve the parent's threads",
  async () => {
    const source = await compileWat(
      "fork-peer",
      `(module
    ${peerImports}
    (import "runtime_proc" "fork_begin" (func $begin (result i32)))
    (import "runtime_proc" "fork_exit" (func $exit (param i32) (result i32)))
    (import "runtime_proc" "fork_restore" (func $restore (result i32)))
    (memory (export "memory") 1)
    (func (export "_start") (local $parent i32)
      (local.set $parent (call $task))
      (if (i32.ne (call $peer (i32.const 1)) (local.get $parent)) (then unreachable))
      (if (call $begin) (then unreachable))
      (if (i32.ne (call $peer (i32.const 1)) (i32.const ${-ENOSYS})) (then unreachable))
      (if (i32.ne (call $peer (i32.const 0)) (i32.const ${-ENOSYS})) (then unreachable))
      (if (i32.ne (call $exit (i32.const 0)) (i32.const 1)) (then unreachable))
      (drop (call $restore))
      (if (i32.ne (call $peer (i32.const 1)) (local.get $parent)) (then unreachable))))`,
    )
    const command = await launch.program.start(source, { filesystem: { storage: "memory" } })
    expect((await command.result).exit).toMatchObject({ kind: "exited", code: 0 })
  },
  TEST_CAP_MS,
)

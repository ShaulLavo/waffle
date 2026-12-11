import { afterEach, expect, test } from "bun:test"
import linux from "./fixtures/linux-proc-pid-stat.json"
import { RunState } from "../proc/directory/admission.js"
import { encodeBytePath } from "../vfs/bytes.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { requestedImage } from "../vfs/kernel/image-record.js"
import { FsContextTable } from "../vfs/kernel/process-table.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { ROOT_CALLER, type CallerContext } from "../vfs/types.js"
import { kernelText, mapProcRows, procfsKernelHost } from "./helpers/procfs-kernel.js"

// `/proc/<pid>/stat`, `statm` and `comm` follow Linux's `fs/proc/array.c` byte for byte. The
// sample in `fixtures/linux-proc-pid-stat.json` is a real Linux process's files, with the
// capture recorded beside them.

const ROOT = 1
const CHILD = 11
const FIRST = 11
/** The child's process group and session, distinct from each other and from its pid and ppid. */
const PGRP = 21
const SESSION = 31
/** The child's start: 12.345 s after the kernel started, 1234 ticks at Linux's `USER_HZ`. */
const STARTED_MS = 12_345
const STARTED_TICKS = 1234
const CALLER: CallerContext = { uid: 1000, gid: 1000, groups: [], contextKey: ROOT, umask: 0o022 }
const cleanup: (() => unknown)[] = []

afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

/** A kernel whose `/proc` shows one child, named as Linux's sample is, started at `STARTED_MS`. */
async function kernel(executable = "/bin/x y)z") {
  const { call, table, engine } = await procfsKernelHost(cleanup)
  table.createProcess({
    context: ROOT,
    task: { taskPid: ROOT },
    caller: CALLER,
    image: requestedImage("/bin/sh", ["sh"]),
  })
  table.createProcess({
    context: FIRST,
    caller: { ...CALLER, contextKey: FIRST },
    image: requestedImage(executable, ["prog", "30"]),
    started: STARTED_MS,
  })
  const rows = await mapProcRows(call, ROOT)
  const child = rows.add(CHILD, FIRST)
  rows.setMembership(child, PGRP, SESSION)
  const text = kernelText(call)
  const open = async (path: string) => {
    const file = await engine.openPath(encodeBytePath(path), { access: "read" }, ROOT_CALLER)
    cleanup.push(() => file.close())
    return file
  }
  return { call, table, rows, child, text, open }
}

/** A `stat` line split as procps reads it: the name runs to the last `)`. */
function statFields(line: string): { pid: string; comm: string; rest: string[] } {
  const open = line.indexOf(" (")
  const close = line.lastIndexOf(") ")
  return {
    pid: line.slice(0, open),
    comm: line.slice(open + 2, close),
    rest: line
      .slice(close + 2)
      .trimEnd()
      .split(" "),
  }
}

/** One-based `stat` field numbers from `proc(5)`, offset past pid and comm. */
const FIELD = {
  state: 3,
  ppid: 4,
  pgrp: 5,
  session: 6,
  ttyNr: 7,
  tpgid: 8,
  priority: 18,
  nice: 19,
  threads: 20,
  starttime: 22,
  rsslim: 25,
  wchan: 35,
  exitSignal: 38,
}
const at = (rest: readonly string[], field: number) => rest[field - 3]

test("stat has Linux's 52 fields, with the name between parentheses unescaped", async () => {
  const k = await kernel()
  const ours = statFields(await k.text(`/proc/${CHILD}/stat`))
  const sample = statFields(linux.stat)
  expect(ours.rest).toHaveLength(sample.rest.length)
  expect(2 + sample.rest.length).toBe(52)
  // A space and a `)` in the name stay raw, as Linux's `proc_task_name(.., false)` prints them.
  expect(ours.comm).toBe(sample.comm)
  expect(ours.pid).toBe(String(CHILD))
  // Every field after the name is a decimal integer, as in the sample.
  for (const field of ours.rest.slice(1)) expect(field).toMatch(/^-?\d+$/)
  // The fields Waffle fills the way Linux does for any ordinary task without a terminal match
  // the sample: no terminal, normal priority, one thread, no resident-set limit, SIGCHLD.
  const ordinary = [
    FIELD.ttyNr,
    FIELD.tpgid,
    FIELD.priority,
    FIELD.nice,
    FIELD.threads,
    FIELD.rsslim,
    FIELD.exitSignal,
  ]
  for (const field of ordinary) expect(at(ours.rest, field)).toBe(at(sample.rest, field))
  expect(at(ours.rest, FIELD.state)).toBe("R")
  expect(at(ours.rest, FIELD.ppid)).toBe(String(ROOT))
  expect(at(ours.rest, FIELD.pgrp)).toBe(String(PGRP))
  expect(at(ours.rest, FIELD.session)).toBe(String(SESSION))
  expect(at(ours.rest, FIELD.starttime)).toBe(String(STARTED_TICKS))
})

test("stat reports the owner's state, and a zombie keeps stat, statm and comm", async () => {
  const k = await kernel()
  const fields = async () => statFields(await k.text(`/proc/${CHILD}/stat`)).rest
  const state = async () => at(await fields(), FIELD.state)
  // `wchan` is 0 for a running task and 1 for any other, as in the sleeping sample.
  const wchan = async () => at(await fields(), FIELD.wchan)
  const sample = statFields(linux.stat).rest
  expect(await wchan()).toBe("0")
  k.rows.setRunState(k.child, RunState.SLEEPING)
  expect(await state()).toBe(at(sample, FIELD.state))
  expect(await wchan()).toBe(at(sample, FIELD.wchan))
  k.rows.setRunState(k.child, RunState.STOPPED)
  expect(await state()).toBe("T")
  expect(await wchan()).toBe("1")
  k.rows.exit(k.child)
  expect(await state()).toBe("Z")
  expect(await wchan()).toBe("1")
  expect(await k.text(`/proc/${CHILD}/statm`)).toBe("0 0 0 0 0 0 0\n")
  expect(await k.text(`/proc/${CHILD}/comm`)).toBe(linux.comm)
  // A zombie still starts when it started.
  const stat = statFields(await k.text(`/proc/${CHILD}/stat`))
  expect(at(stat.rest, FIELD.starttime)).toBe(String(STARTED_TICKS))
})

test("statm has Linux's seven fields, and comm is the name and a newline", async () => {
  const k = await kernel()
  const statm = await k.text(`/proc/${CHILD}/statm`)
  expect(statm.trimEnd().split(" ")).toHaveLength(linux.statm.trimEnd().split(" ").length)
  expect(statm).toBe("0 0 0 0 0 0 0\n")
  expect(await k.text(`/proc/${CHILD}/comm`)).toBe(linux.comm)
  // `/proc/self` reaches the same files.
  expect(await k.text("/proc/self/comm")).toBe("sh\n")
})

test("stat, statm and comm are seq_files: SEEK_END fails EINVAL, as Linux's seq_lseek does", async () => {
  const k = await kernel()
  for (const name of ["stat", "statm", "comm"]) {
    const file = await k.open(`/proc/${CHILD}/${name}`)
    expect(await file.stat()).toMatchObject({ kind: "file", size: 0n })
    await expect(file.seek(0n, "end")).rejects.toMatchObject({ errno: Errno.EINVAL })
  }
  expect((await (await k.open(`/proc/${CHILD}/comm`)).stat()).mode).toBe(0o644)
})

test("a process starts once: a fork child and a spawned task take the clock, an exec successor keeps it", async () => {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
  let now = 100
  const table = new FsContextTable(engine, { clock: { sinceBoot: () => now, bootEpochMs: 0 } })
  const parent = table.createProcess({ context: 1, task: { taskPid: 1 } })
  expect(parent.started).toBe(100)
  now = 200
  // `fork()`'s own path: the child gets a context of its own, stamped now.
  const fork = table.enterForkChild(1, parent.incarnation, 2, 2, 0)
  expect(table.getProcess(fork.childContext)?.started).toBe(200)
  now = 250
  // The fork child execs: the successor is the same process, so it keeps the fork's reading.
  await table.stageContext({
    parentContextKey: fork.childContextKey,
    childContext: 5,
    sameTask: true,
    includeCwd: false,
    port: 0,
  })
  expect(table.getProcess(5)?.started).toBe(200)
  now = 300
  // Without a task, the staged record is the source's exec successor: the same process.
  // Staging is synchronous; each spawn's settlement is awaited after its record is checked.
  const successor = table.spawnProcess(1, 3, [], 1)
  expect(table.getProcess(3)?.started).toBe(100)
  await successor
  const task = table.spawnProcess(1, 4, [], 1, { taskPid: 4 })
  expect(table.getProcess(4)?.started).toBe(300)
  await task
})

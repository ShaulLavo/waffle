import { afterEach, expect, test } from "bun:test"
import { returnDirectoryProcess } from "../proc/directory.js"
import { OwnerThreads } from "../proc/owner/threads.js"
import { PARK_LANE_BYTES } from "../core/control/park-lane.js"
import { encodeBytePath } from "../vfs/bytes.js"
import { Errno } from "../vfs/errno.js"
import { requestedImage } from "../vfs/kernel/image-record.js"
import { ProcfsSource } from "../vfs/kernel/procfs-source.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { kernelText, mapProcRows, procfsKernelHost } from "./helpers/procfs-kernel.js"

const ROOT = 1
const PID = 11
const TID = 15
const TASK = `/proc/${PID}/task`
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

async function group() {
  const { table, call, engine } = await procfsKernelHost(cleanup)
  const rows = await mapProcRows(call, ROOT)
  table.createProcess({ context: ROOT, task: { taskPid: ROOT } })
  table.createProcess({
    context: PID,
    task: { taskPid: PID },
    image: requestedImage("/bin/my app", ["app"]),
  })
  const leader = rows.add(PID, PID)
  const list = async (path: string) => {
    const result = await call({ type: "lookup", path })
    if (!result.ok) throw new Error(result.message)
    return Array.from((result.result as { children: Map<string, unknown> }).children.keys())
  }
  const absent = async (path: string) => {
    expect(await call({ type: "stat", path })).toMatchObject({ ok: false, errno: Errno.ENOENT })
  }
  return { rows, leader, table, engine, text: kernelText(call), list, absent }
}

test("task lists its leader and siblings, with the group's count and each task's pid", async () => {
  const { rows, leader, text, list, absent } = await group()
  rows.thread(rows.root, 12)
  rows.thread(leader, TID)
  expect(await list(TASK)).toEqual(["11", "15"])
  expect(await list(`${TASK}/15`)).toEqual(["comm", "stat", "status"])
  for (const path of ["/proc/11", `${TASK}/11`, `${TASK}/15`]) {
    const tid = path.endsWith("/15") ? TID : PID
    const status = await text(`${path}/status`)
    expect(status).toContain(`Tgid:\t11\nPid:\t${tid}\nPPid:\t1\n`)
    expect(status).toContain("Threads:\t2\n")
    expect(await text(`${path}/comm`)).toBe("my app\n")
    const stat = await text(`${path}/stat`)
    expect(stat).toStartWith(`${tid} (my app) R 1 `)
    expect(stat.split(") ")[1]!.split(" ")[17]).toBe("2")
  }
  for (const tail of ["12", "1", "015", "15/statm", "15/task", "16/status"])
    await absent(`${TASK}/${tail}`)
  await absent("/proc/15")
})

test("a published sibling climbs to its leader's task directory until exit", async () => {
  const { rows, leader, engine } = await group()
  const sibling = rows.thread(leader, TID)
  const path = encodeBytePath(`${TASK}/${TID}`)
  const cwd = await engine.retainDirectory(path)
  cleanup.push(() => engine.releaseRetainedDirectory(cwd))
  expect(await engine.reconstructRetainedDirPath(cwd)).toEqual(path)
  const parent = await engine.retainDirectory(encodeBytePath(".."), ROOT_CALLER, cwd)
  cleanup.push(() => engine.releaseRetainedDirectory(parent))
  expect(await engine.reconstructRetainedDirPath(parent)).toEqual(encodeBytePath(TASK))
  const driver = engine.wasiOpsHost().getMount(cwd.mountId)!.driver
  expect(await driver.getDirectoryParent(cwd.dirIno)).toEqual({
    parent: parent.dirIno,
    name: encodeBytePath(String(TID)),
  })
  rows.exit(sibling)
  await expect(driver.getDirectoryParent(cwd.dirIno)).rejects.toMatchObject({ errno: Errno.ENOENT })
})

test("an exited thread leaves task immediately and an open file never follows a reused slot", async () => {
  const { rows, leader, engine, list, absent } = await group()
  const thread = rows.thread(leader, TID)
  const path = `${TASK}/15/stat`
  const file = await engine.openPath(encodeBytePath(path), { access: "read" }, ROOT_CALLER)
  cleanup.push(() => file.close())
  rows.exit(thread)
  expect(await list(TASK)).toEqual(["11"])
  await absent(path)
  rows.reap(thread)
  returnDirectoryProcess(thread)
  const next = rows.thread(leader, 16)
  expect(next.slot).toBe(thread.slot)
  await expect(file.read(new Uint8Array(32))).rejects.toMatchObject({ errno: Errno.ESRCH })
  expect(await list(TASK)).toEqual(["11", "16"])
  rows.exit(leader)
  expect(await list(TASK)).toEqual(["11"])
  await absent(`${TASK}/16`)
})

test("a held task directory keeps its owner and two links after reap", async () => {
  const { rows, leader, table, engine, absent } = await group()
  const owner = { uid: 501, gid: 502 }
  table.setCaller(PID, { ...ROOT_CALLER, ...owner })
  const tasks = await engine.openPath(
    encodeBytePath(TASK),
    { access: "read", directory: true },
    ROOT_CALLER,
  )
  cleanup.push(() => tasks.close())
  rows.exit(leader)
  expect(await tasks.stat()).toMatchObject({ ...owner, nlink: 3n })
  rows.reap(leader)
  await absent(TASK)
  expect(await tasks.stat()).toMatchObject({ ...owner, nlink: 2n, size: 0n })
  const driver = engine.wasiOpsHost().getMount(tasks.mountId)!.driver
  await tasks.close()
  await expect(driver.getattr(ROOT_CALLER, tasks.inode)).rejects.toMatchObject({
    errno: Errno.ENOENT,
  })
})

test("a held task file retains its refreshed owner while the task directory loses a link", async () => {
  const { rows, leader, table, engine, absent } = await group()
  const thread = rows.thread(leader, TID)
  const path = `${TASK}/${TID}/status`
  const open = () => engine.openPath(encodeBytePath(path), { access: "read" }, ROOT_CALLER)
  const tasks = await engine.openPath(
    encodeBytePath(TASK),
    { access: "read", directory: true },
    ROOT_CALLER,
  )
  cleanup.push(() => tasks.close())
  expect((await tasks.stat()).nlink).toBe(4n)
  const first = await open()
  cleanup.push(() => first.close())
  table.setCaller(PID, { ...ROOT_CALLER, uid: 501, gid: 502 })
  expect(await first.stat()).toMatchObject({ uid: 501, gid: 502 })
  const owner = { uid: 503, gid: 504 }
  table.setCaller(PID, { ...ROOT_CALLER, ...owner })
  const last = await open()
  cleanup.push(() => last.close())
  expect(last.inode).toBe(first.inode)
  rows.exit(thread)
  await absent(path)
  expect((await tasks.stat()).nlink).toBe(3n)
  expect(await first.stat()).toMatchObject({ ...owner, mode: 0o444, size: 0n })
  await first.close()
  rows.reap(thread)
  returnDirectoryProcess(thread)
  table.setCaller(PID, { ...ROOT_CALLER, uid: 505, gid: 506 })
  expect(await last.stat()).toMatchObject({ ...owner, mode: 0o444, size: 0n })
  await expect(last.read(new Uint8Array(32))).rejects.toMatchObject({ errno: Errno.ESRCH })
  const driver = engine.wasiOpsHost().getMount(last.mountId)!.driver
  await last.close()
  await expect(driver.getattr(ROOT_CALLER, last.inode)).rejects.toMatchObject({
    errno: Errno.ENOENT,
  })
})

test("an exit and a creation during the context read invalidate the group capture", async () => {
  const { rows, leader, table } = await group()
  const source = new ProcfsSource(table)
  await source.setDirectory(ROOT, rows.directory)
  const first = rows.thread(leader, TID)
  const get = table.getProcess.bind(table)
  let reads = 0
  table.getProcess = (key) => {
    reads++
    if (reads === 2) rows.thread(leader, 17)
    if (reads === 1) {
      rows.exit(first)
      rows.reap(first)
      returnDirectoryProcess(first)
      rows.thread(leader, 16)
    }
    return get(key)
  }
  expect(source.getProcess(PID)?.tids).toEqual([PID, 16, 17])
  expect(reads).toBe(3)
})

test("continuous changes yield EAGAIN instead of holding up the filesystem", async () => {
  const { rows, leader, table } = await group()
  const source = new ProcfsSource(table)
  await source.setDirectory(ROOT, rows.directory)
  const get = table.getProcess.bind(table)
  let next = TID
  let member = rows.thread(leader, next++)
  table.getProcess = (key) => {
    rows.exit(member)
    rows.reap(member)
    returnDirectoryProcess(member)
    member = rows.thread(leader, next++)
    return get(key)
  }
  expect(() => source.getProcess(PID)).toThrow(expect.objectContaining({ errno: Errno.EAGAIN }))
  table.getProcess = get
  expect(source.getProcess(PID)?.tids).toEqual([PID, member.pid])
})

test("secondary images share a row but keep distinct task identities until retirement", async () => {
  const { leader, rows, table, list, text, absent } = await group()
  let next = 100
  const threads = new OwnerThreads({ allocateTaskId: () => next++, jobStopped: () => false })
  const image = (key: number) => ({ key, parkLane: new SharedArrayBuffer(PARK_LANE_BYTES) })
  threads.registerMain({ ...image(1), handle: leader, generation: 1 })
  const pending = threads.reserveThread(leader, 1)
  expect(await list(TASK)).toEqual(["11"])
  const first = threads.bindThread(pending, image(2))
  const sibling = threads.reserveThread(leader, 1)
  threads.bindThread(sibling, image(3))
  const typed = rows.thread(leader, TID)
  // A typed spawn has a separate context. Its first secondary can reuse the leader's
  // image-local thread number, but both images must appear once under distinct task ids.
  const context = table.createProcess({ context: 55, task: { taskPid: TID } })
  rows.bindContext(typed, context.context)
  threads.registerMain({ ...image(5), handle: typed, generation: 1 })
  const second = threads.bindThread(threads.reserveThread(typed, 1), image(6))
  expect(second.tid).toBe(first.tid)
  expect(await list(TASK)).toEqual(["100", "101", "102", "11", "15"])
  for (const tid of [PID, TID, 100, 101, 102]) {
    const status = await text(`${TASK}/${tid}/status`)
    expect(status).toContain(`Tgid:\t${PID}\nPid:\t${tid}\n`)
    expect(status).toContain("Threads:\t5\n")
  }
  threads.retire(2)
  await absent(`${TASK}/100`)
  threads.imageStopped(3)
  rows.exit(typed)
  await absent(`${TASK}/102`)
  threads.epochStopped(TID, 1)
  threads.bindThread(threads.reserveThread(leader, 1), image(4))
  threads.imageStopped(2)
  expect(await list(TASK)).toEqual(["103", "11"])
  threads.epochStopped(PID, 1)
  expect(await list(TASK)).toEqual(["11"])
})

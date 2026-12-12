import { afterEach, expect, test } from "bun:test"
import { returnDirectoryProcess } from "../proc/directory.js"
import { memoryPublisher } from "../proc/directory/memory-pages.js"
import { captureProcRow, procRowCurrent } from "../proc/directory/procfs-rows.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { procRows } from "./fixtures/proc-rows.js"
import { OwnerThreads } from "../proc/owner/threads.js"
import { PARK_LANE_BYTES } from "../core/control/park-lane.js"
import { encodeBytePath } from "../vfs/bytes.js"
import { Errno } from "../vfs/errno.js"
import { requestedImage } from "../vfs/kernel/image-record.js"
import { CanonicalOfd, OfdResourceKind } from "../vfs/kernel/ofd.js"
import { ProcfsSource } from "../vfs/kernel/procfs-source.js"
import { LANE_TOTAL_BYTES } from "../vfs/transport/lane-layout.js"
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
  const thread = (parent: typeof leader, tid: number) => {
    const handle = rows.thread(parent, tid)
    table.createProcess({
      context: tid,
      task: { taskPid: tid },
      image: requestedImage("/bin/member", ["member"]),
    })
    rows.bindContext(handle, tid)
    return handle
  }
  const list = async (path: string) => {
    const result = await call({ type: "lookup", path })
    if (!result.ok) throw new Error(result.message)
    return Array.from((result.result as { children: Map<string, unknown> }).children.keys())
  }
  const absent = async (path: string) => {
    expect(await call({ type: "stat", path })).toMatchObject({ ok: false, errno: Errno.ENOENT })
  }
  return {
    rows: { ...rows, thread },
    leader,
    table,
    engine,
    call,
    text: kernelText(call),
    list,
    absent,
  }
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
    const name = tid === TID ? "member" : "my app"
    expect(await text(`${path}/comm`)).toBe(`${name}\n`)
    const stat = await text(`${path}/stat`)
    expect(stat).toStartWith(`${tid} (${name}) R 1 `)
    expect(stat.split(") ")[1]!.split(" ")[17]).toBe("2")
  }
  for (const tail of ["12", "1", "015", "15/statm", "15/task", "16/status"])
    await absent(`${TASK}/${tail}`)
  expect(await list("/proc")).not.toContain("15")
  expect(await text("/proc/15/status")).toBe(await text(`${TASK}/15/status`))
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
  table.setCaller(TID, { ...ROOT_CALLER, uid: 501, gid: 502 })
  expect(await first.stat()).toMatchObject({ uid: 501, gid: 502 })
  const owner = { uid: 503, gid: 504 }
  table.setCaller(TID, { ...ROOT_CALLER, ...owner })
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
  table.setCaller(TID, { ...ROOT_CALLER, uid: 505, gid: 506 })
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
    if (key !== PID) return get(key)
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
    if (key !== PID) return get(key)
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

test("only the selected group needs filesystem attachment checks", () => {
  const rows = procRows(ROOT, ROOT)
  let next = 100
  const threads = new OwnerThreads({ allocateTaskId: () => next++, jobStopped: () => false })
  const image = (key: number) => ({ key, parkLane: new SharedArrayBuffer(PARK_LANE_BYTES) })
  const groups = [ROOT, PID, TID]
  for (const pid of groups) {
    const handle = pid === ROOT ? rows.root : rows.add(pid, pid)
    threads.registerMain({ ...image(pid), handle, generation: 1 })
    threads.bindThread(threads.reserveThread(handle, 1), image(next))
  }
  const checked: number[] = []
  const visible = (context: number) => {
    checked.push(context)
    return true
  }
  for (const id of [PID, 101]) {
    checked.length = 0
    const snapshot = captureProcRow(rows.directory, id, visible)!
    expect(snapshot.tids).toEqual([PID, 101])
    expect(checked).toEqual([PID])
    expect(procRowCurrent(rows.directory, snapshot, visible)).toBe(true)
    expect(checked).toEqual([PID, PID])
  }
  for (const pid of groups) threads.epochStopped(pid, 1)
})

test("secondary images share a row but keep distinct task identities until retirement", async () => {
  const { leader, rows, call, list, text, absent } = await group()
  let next = 100
  const threads = new OwnerThreads({ allocateTaskId: () => next++, jobStopped: () => false })
  const image = async (key: number, context: number, creator?: number) => {
    const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
    const { port1, port2 } = new MessageChannel()
    cleanup.push(() => port2.close())
    const result = await call({
      type: "attachLane",
      laneId: key,
      context,
      generation: 1,
      creator: creator === undefined ? undefined : { laneId: creator, generation: 1 },
      sab: new SharedArrayBuffer(LANE_TOTAL_BYTES),
      doorbellPort: port1,
      park: parkLane,
    })
    expect(result.ok).toBe(true)
    return { key, parkLane }
  }
  threads.registerMain({ ...(await image(1, PID)), handle: leader, generation: 1 })
  const pending = threads.reserveThread(leader, 1)
  expect(await list(TASK)).toEqual(["11"])
  const first = threads.bindThread(pending, await image(2, PID, 1))
  const sibling = threads.reserveThread(leader, 1)
  threads.bindThread(sibling, await image(3, PID, 1))
  const typed = rows.thread(leader, TID)
  // A typed spawn has a separate context. Its first secondary can reuse the leader's
  // image-local thread number, but both images must appear once under distinct task ids.
  threads.registerMain({ ...(await image(5, TID)), handle: typed, generation: 1 })
  const second = threads.bindThread(threads.reserveThread(typed, 1), await image(6, TID, 5))
  expect(second.tid).toBe(first.tid)
  expect(await list(TASK)).toEqual(["100", "101", "102", "11", "15"])
  for (const tid of [PID, TID, 100, 101, 102]) {
    const status = await text(`${TASK}/${tid}/status`)
    expect(status).toContain(`Tgid:\t${PID}\nPid:\t${tid}\n`)
    expect(status).toContain("Threads:\t5\n")
  }
  expect(await text("/proc/102/comm")).toBe("member\n")
  const pages = 6
  memoryPublisher({ ...leader, generation: 1 })!(pages)
  expect(memoryPublisher({ ...typed, generation: 1 })).toBeUndefined()
  // Secondaries share their host row's memory. The typed row has no procfs sample.
  for (const tid of [PID, 100, TID, 102]) {
    const count = tid === PID || tid === 100 ? pages : 0
    expect(await text(`/proc/${tid}/statm`)).toBe(`${count} ${count} 0 0 0 0 0\n`)
    const stat = await text(`${TASK}/${tid}/stat`)
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    expect(fields.slice(20, 22)).toEqual([String(count * PAGE_BYTES), String(count)])
  }
  await absent("/proc/0102")
  threads.retire(2)
  await absent("/proc/100/comm")
  await absent(`${TASK}/100`)
  threads.imageStopped(3)
  rows.exit(typed)
  await absent(`${TASK}/102`)
  threads.epochStopped(TID, 1)
  threads.bindThread(threads.reserveThread(leader, 1), await image(4, PID, 1))
  threads.imageStopped(2)
  expect(await list(TASK)).toEqual(["103", "11"])
  threads.epochStopped(PID, 1)
  expect(await list(TASK)).toEqual(["11"])
})

test("numeric aliases keep the original parent, even under another member's task list", async () => {
  const { rows, leader, engine, text, list, absent } = await group()
  const alias = rows.thread(leader, TID)
  rows.thread(leader, 16)
  const base = `/proc/${TID}`
  expect(await list(`${base}/task`)).toEqual(["11", "15", "16"])
  for (const path of [`${base}/fd/..`, `${base}/task/..`, `${base}/task/11/../..`]) {
    const dir = await engine.retainDirectory(encodeBytePath(path), ROOT_CALLER)
    cleanup.push(() => engine.releaseRetainedDirectory(dir))
    expect(await engine.reconstructRetainedDirPath(dir)).toEqual(encodeBytePath(base))
  }
  const retain = async (path: string) => {
    const dir = await engine.retainDirectory(encodeBytePath(path))
    cleanup.push(() => engine.releaseRetainedDirectory(dir))
    expect(await engine.reconstructRetainedDirPath(dir)).toEqual(encodeBytePath(path))
    return dir
  }
  const path = `${base}/task/16`
  const listDir = await retain(`${base}/task`)
  const nested = await retain(path)
  const canonical = await retain(`${TASK}/16`)
  expect(nested.dirIno).not.toBe(canonical.dirIno)
  const driver = engine.wasiOpsHost().getMount(nested.mountId)!.driver
  const page = await driver.readDirectory(ROOT_CALLER, listDir.dirIno, {}, 8)
  expect(page.entries.find((entry) => entry.ino === nested.dirIno)?.name).toEqual(
    encodeBytePath("16"),
  )
  const held = await engine.openPath(`${path}/comm`, { access: "read" }, ROOT_CALLER)
  cleanup.push(() => held.close())
  rows.exit(alias)
  await absent(path)
  await expect(engine.reconstructRetainedDirPath(nested)).rejects.toMatchObject({
    errno: Errno.ENOENT,
  })
  await expect(
    driver.lookup(ROOT_CALLER, nested.dirIno, encodeBytePath("stat")),
  ).rejects.toMatchObject({ errno: Errno.ENOENT })
  const bytes = new Uint8Array(7)
  expect(await held.read(bytes)).toBe(bytes.length)
  expect(new TextDecoder().decode(bytes)).toBe("member\n")
  expect(await text(`${TASK}/16/comm`)).toBe("member\n")
})

test("all 31 bits of each nested directory id survive lookup, readdir and parent walks", async () => {
  const { rows, leader, engine } = await group()
  const max = 0x7fff_ffff
  rows.thread(leader, max)
  const alias = `/proc/${max}`
  const open = async (path: string) => {
    const file = await engine.openPath(path, { access: "read" }, ROOT_CALLER)
    cleanup.push(() => file.close())
    return file
  }
  const list = await open(`${alias}/task`)
  const edge = await open(`${alias}/task/${max}`)
  const driver = engine.wasiOpsHost().getMount(edge.mountId)!.driver
  expect(edge.inode).toBe((3n << 62n) - 1n)
  const page = await driver.readDirectory(ROOT_CALLER, list.inode, {}, 4)
  expect(page.entries.map((entry) => entry.ino)).toContain(edge.inode)
  expect((await driver.getDirectoryParent(edge.inode))?.parent).toBe(list.inode)
  const paths = [
    "/proc",
    "/proc/sys/kernel/pid_max",
    alias,
    `${alias}/comm`,
    `${TASK}/${max}`,
    `${alias}/task/${PID}`,
  ]
  const inodes = new Set([list.inode, edge.inode])
  for (const path of paths) {
    const { inode } = await open(path)
    expect(inode >> 62n).toBeLessThan(3n)
    inodes.add(inode)
  }
  for (const tag of ["stat", "status", "comm"]) {
    const { inode } = await open(`${alias}/task/${max}/${tag}`)
    expect(inode >> 62n).toBe(3n)
    expect((await open(`${TASK}/${max}/${tag}`)).inode).toBe(inode)
    inodes.add(inode)
  }
  expect(inodes.size).toBe(11)
  await expect(driver.getattr(ROOT_CALLER, edge.inode + (1n << 64n))).rejects.toMatchObject({
    errno: Errno.ENOENT,
  })
})

test("a numeric member's image, uid and fd links come from its typed context", async () => {
  const { rows, leader, table, engine, text, absent } = await group()
  const typed = rows.thread(leader, TID)
  const caller = { ...ROOT_CALLER, contextKey: TID, uid: 501, gid: 502 }
  table.setCaller(TID, caller)
  table.publishImage(TID, ["result", "arg"], "/bin/result")
  const base = `/proc/${TID}`
  expect(await text(`${base}/cmdline`)).toBe("result\0arg\0")
  expect(await engine.readlinkPath(`${base}/exe`)).toEqual(encodeBytePath("/bin/result"))
  expect(await engine.readlinkPath("/proc/self", caller)).toEqual(encodeBytePath(String(PID)))
  const file = await engine.openPath("/result", { access: "write", create: true }, ROOT_CALLER)
  const ofd = new CanonicalOfd({ kind: OfdResourceKind.VFS, file }, { label: "/result" })
  const fd = table.requireProcess(TID).fds.install(ofd)
  const dir = await engine.openPath(`${base}/fd`, { access: "read" }, caller)
  cleanup.push(() => dir.close())
  await expect(
    engine.openPath(`${base}/fd`, { access: "read" }, { ...caller, uid: 502 }),
  ).rejects.toMatchObject({ errno: Errno.EACCES })
  const driver = engine.wasiOpsHost().getMount(dir.mountId)!.driver
  const link = (await driver.lookup(caller, dir.inode, encodeBytePath(String(fd))))!.inode
  const page = await driver.readDirectory(caller, dir.inode, {}, 8)
  expect(page.entries.map((entry) => entry.ino)).toEqual([link.ino])
  expect(link).toMatchObject({ uid: 501, gid: 502, mode: 0o300 })
  expect((await driver.readlink(caller, link.ino)).target).toEqual(encodeBytePath("/result"))
  rows.bindContext(typed, PID)
  await absent(base)
  await absent(`${TASK}/${TID}`)
  await expect(driver.readlink(caller, link.ino)).rejects.toMatchObject({ errno: Errno.EACCES })
})

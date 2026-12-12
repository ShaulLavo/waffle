import { afterEach, expect, test } from "bun:test"
import { controlStore } from "../core/control/cells.js"
import { ptsDeviceNumber } from "../core/filesystem.js"
import {
  directoryState,
  publishReservedDirectoryRow,
  reserveDirectoryForkRow,
  releaseReservedDirectoryRow,
  RowPublishKind,
} from "../proc/directory.js"
import { allocateTtyTable, TtyTableWriter } from "../proc/tty/table.js"
import { encodeBytePath } from "../vfs/bytes.js"
import { realpathAt } from "../vfs/engine-wasi-ops.js"
import { Errno } from "../vfs/errno.js"
import { ProcfsSource } from "../vfs/kernel/procfs-source.js"
import { ForkExitMode } from "../vfs/kernel/fork-exit-mode.js"
import { requestedImage } from "../vfs/kernel/image-record.js"
import { ROOT_CALLER, RootBinding, type CallerContext } from "../vfs/types.js"
import { mapProcRows, procfsKernelHost } from "./helpers/procfs-kernel.js"

const PARENT = 20
const CHILD = 21
const PARENT_CONTEXT = 40
const CHILD_CONTEXT = 41
const EXEC_CONTEXT = 42
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

async function shell() {
  const { call, engine, table } = await procfsKernelHost(cleanup)
  const rows = await mapProcRows(call, PARENT)
  const parent = table.createProcess({
    context: PARENT_CONTEXT,
    task: { taskPid: PARENT },
    image: requestedImage("/bin/sh", ["sh", "-c", "true"]),
  })
  rows.bindContext(rows.root, parent.context)
  return { call, engine, table, rows, parent }
}

function subshell({ engine, table, rows, parent }: Awaited<ReturnType<typeof shell>>) {
  const { slot } = reserveDirectoryForkRow(rows.directory, CHILD)
  const fork = table.enterForkChild(parent.context, parent.incarnation, CHILD_CONTEXT, CHILD, 0)
  const child = table.requireProcess(CHILD_CONTEXT)
  table.setCaller(CHILD_CONTEXT, { ...child.caller, uid: 123, gid: 456 })
  const cancel = async () => {
    if (!table.getProcess(CHILD_CONTEXT)) return
    await table.exitForkChild(fork.childContextKey, ForkExitMode.EXIT)
    releaseReservedDirectoryRow(rows.directory, slot, CHILD)
  }
  cleanup.push(cancel)
  const read = async (caller: CallerContext, path: string) => {
    const file = await engine.openPath(encodeBytePath(path), { access: "read" }, caller)
    cleanup.push(() => file.close())
    const bytes = new Uint8Array(1024)
    return new TextDecoder().decode(bytes.subarray(0, await file.read(bytes)))
  }
  return { rows, parent, child, read, cancel, slot, fork }
}

test("the running fork child follows self through its own pid with inherited membership", async () => {
  const { child, parent, read, rows } = subshell(await shell())
  rows.setMembership(rows.root, 5, 4)
  expect(await read(child.caller, "/proc/self/stat")).toStartWith("21 (sh) R 20 5 4 ")
  const status = await read(child.caller, `/proc/${CHILD}/status`)
  expect(status).toContain("Uid:\t123\t")
  expect(status).toContain("Gid:\t456\t")
  expect(await read(child.caller, `/proc/${PARENT}/status`)).toContain("Uid:\t0\t")
  expect(await read(parent.caller, "/proc/self/stat")).toStartWith("20 (sh) R 0 5 4 ")
})

test("no observer or cancelled child can resolve an unpublished pid", async () => {
  const { child, parent, read, cancel } = subshell(await shell())
  const path = `/proc/${CHILD}/comm`
  for (const observer of [parent.caller, ROOT_CALLER])
    await expect(read(observer, path)).rejects.toMatchObject({ errno: Errno.ENOENT })
  expect(await read(child.caller, path)).toBe("sh\n")
  await cancel()
  await expect(read(child.caller, path)).rejects.toMatchObject({ errno: Errno.ENOENT })
})

test("only the active child can walk up from its private task directory", async () => {
  const env = await shell()
  const { engine } = env
  const { child, parent, cancel } = subshell(env)
  const caller = child.caller
  const task = `/proc/${CHILD}/task/${CHILD}`
  const cwd = await engine.retainDirectory(encodeBytePath(`/proc/self/task/${CHILD}`), caller)
  cleanup.push(() => engine.releaseRetainedDirectory(cwd))
  const driver = engine.wasiOpsHost().getMount(cwd.mountId)!.driver
  const link = (observer?: CallerContext) => driver.getDirectoryParent(cwd.dirIno, observer)
  for (const observer of [parent.caller, ROOT_CALLER, undefined])
    await expect(link(observer)).rejects.toMatchObject({ errno: Errno.ENOENT })
  expect(await engine.reconstructRetainedDirPath(cwd, caller)).toEqual(encodeBytePath(task))
  const group = await engine.retainDirectory(encodeBytePath(".."), caller, cwd)
  cleanup.push(() => engine.releaseRetainedDirectory(group))
  expect(await link(caller)).toEqual({ parent: group.dirIno, name: encodeBytePath(String(CHILD)) })
  expect(await engine.reconstructRetainedDirPath(group, caller)).toEqual(
    encodeBytePath(`/proc/${CHILD}/task`),
  )
  const status = encodeBytePath("status")
  expect(await realpathAt(engine, status, { caller, cwd })).toEqual(
    encodeBytePath(`${task}/status`),
  )
  const confined = { caller, cwd, rooted: false }
  expect(await realpathAt(engine, status, confined)).toEqual(status)
  await expect(realpathAt(engine, encodeBytePath("../status"), confined)).rejects.toMatchObject({
    errno: Errno.EPERM,
  })
  await cancel()
  await expect(link(caller)).rejects.toMatchObject({ errno: Errno.ENOENT })
  await expect(engine.reconstructRetainedDirPath(cwd, caller)).rejects.toMatchObject({
    errno: Errno.ENOENT,
  })
})

test("a fork child keeps the terminal but starts with its own CPU history across exec", async () => {
  const env = await shell()
  const { call, table, rows, parent } = env
  const tty = allocateTtyTable()
  expect((await call({ type: "setTtyTable", context: PARENT_CONTEXT, buffer: tty })).ok).toBe(true)
  new TtyTableWriter(tty).publishForeground(0, PARENT, PARENT)
  const state = directoryState(rows.root)
  controlStore(state.controllingTty, 0, 1)
  controlStore(state.userTicks, 0, 37)
  controlStore(state.childTicks, 0, 17)

  const { child, read, slot, fork } = subshell(env)
  const times = async (caller: CallerContext) => {
    const line = await read(caller, "/proc/self/stat")
    const fields = line.slice(line.lastIndexOf(")") + 2).split(" ")
    expect(fields.slice(4, 6).map(Number)).toEqual([Number(ptsDeviceNumber(0)), PARENT])
    return fields.slice(11, 15).map(Number)
  }
  const history = [37, 0, 17, 0]
  expect(await times(parent.caller)).toEqual(history)
  expect(await times(child.caller)).toEqual([0, 0, 0, 0])
  expect(await times(parent.caller)).toEqual(history)

  await table.stageContext({
    parentContextKey: fork.childContextKey,
    childContext: EXEC_CONTEXT,
    sameTask: true,
    includeCwd: false,
    port: 0,
  })
  const published = publishReservedDirectoryRow(
    rows.root,
    slot,
    CHILD,
    { kind: RowPublishKind.EXEC, initializeSignals: () => ({ fatal: 0, stop: 0 }) },
    { contextKey: EXEC_CONTEXT, armWitness: false },
  )
  // The controller mirrors the inherited terminal on the published row.
  const successor = directoryState(published)
  controlStore(successor.controllingTty, 0, 1)
  await table.exitForkChild(fork.childContextKey, ForkExitMode.EXEC_COMMIT)
  table.publishProcess(EXEC_CONTEXT)
  const caller = table.requireProcess(EXEC_CONTEXT).caller
  expect(await times(caller)).toEqual([0, 0, 0, 0])
  controlStore(successor.userTicks, 0, 3)
  expect(await times(caller)).toEqual([3, 0, 0, 0])
  expect(await times(parent.caller)).toEqual(history)
})

test("a private task directory can be listed and opened as a root", async () => {
  const env = await shell()
  const { child } = subshell(env)
  const proc = await env.engine.openRoot("/proc", {}, child.caller)
  cleanup.push(() => proc.close())
  const names: string[] = []
  for await (const page of proc.readdir(`${CHILD}/task`)) {
    for (const entry of page) names.push(new TextDecoder().decode(entry.name))
  }
  expect(names).toEqual([String(CHILD)])
  const tasks = await env.engine.openRoot(
    "/proc/self/task",
    { binding: RootBinding.INODE },
    child.caller,
  )
  cleanup.push(() => tasks.close())
  expect((await tasks.stat(String(CHILD))).kind).toBe("directory")
})

test("retaining a private task directory uses the child that walked it", async () => {
  const env = await shell()
  const { child, cancel } = subshell(env)
  const dir = await env.engine.retainDirectory(encodeBytePath("/proc/self/task"), child.caller)
  cleanup.push(() => env.engine.releaseRetainedDirectory(dir))
  const driver = env.engine.wasiOpsHost().getMount(dir.mountId)!.driver
  await cancel()
  expect(await driver.getattr(ROOT_CALLER, dir.dirIno)).toMatchObject({
    uid: 123,
    gid: 456,
    nlink: 2n,
  })
})

test("a private fork child lists only its own task and validates the parent row", async () => {
  const env = await shell()
  const { engine, table } = env
  const { child, parent, rows, read } = subshell(env)
  const tasks = await engine.openPath(
    encodeBytePath("/proc/self/task"),
    { access: "read", directory: true },
    child.caller,
  )
  cleanup.push(() => tasks.close())
  const driver = engine.wasiOpsHost().getMount(tasks.mountId)!.driver
  const page = await driver.readDirectory(child.caller, tasks.inode, {}, 8)
  expect(page.entries.map((entry) => new TextDecoder().decode(entry.name))).toEqual([String(CHILD)])
  const status = await read(child.caller, `/proc/self/task/${CHILD}/status`)
  expect(status).toContain("Tgid:\t21\nPid:\t21\nPPid:\t20\n")
  expect(status).toContain("Threads:\t1\n")
  await expect(read(child.caller, `/proc/self/task/${PARENT}/stat`)).rejects.toMatchObject({
    errno: Errno.ENOENT,
  })
  await expect(read(parent.caller, `/proc/${CHILD}/task/${CHILD}/status`)).rejects.toMatchObject({
    errno: Errno.ENOENT,
  })
  const source = new ProcfsSource(table)
  cleanup.push(() => source.clear())
  await source.setDirectory(PARENT, rows.directory)
  const get = table.getProcess.bind(table)
  let reads = 0
  table.getProcess = (context) => {
    // The first child read resolves the active binding. The second reads its image.
    if (context === CHILD_CONTEXT && ++reads === 2) rows.setMembership(rows.root, 6, 4)
    return get(context)
  }
  expect(source.getProcess(CHILD, { caller: child.caller, task: true })).toMatchObject({
    pid: CHILD,
    ppid: PARENT,
    tids: [CHILD],
    pgid: 6,
    sid: 4,
  })
})

test("a private task file refreshes its caller's credentials and retains them after handback", async () => {
  const env = await shell()
  const { child, cancel } = subshell(env)
  const path = encodeBytePath(`/proc/self/task/${CHILD}/comm`)
  const file = await env.engine.openPath(path, { access: "read" }, child.caller)
  cleanup.push(() => file.close())
  const owner = { uid: 321, gid: 654 }
  env.table.setCaller(CHILD_CONTEXT, { ...child.caller, ...owner })
  expect(await file.stat()).toMatchObject(owner)
  await cancel()
  expect(await file.stat()).toMatchObject({ ...owner, size: 0n, mode: 0o644 })
})

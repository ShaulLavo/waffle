import { afterEach, expect, test } from "bun:test"
import { reserveDirectoryForkRow, releaseReservedDirectoryRow } from "../proc/directory.js"
import { encodeBytePath } from "../vfs/bytes.js"
import { Errno } from "../vfs/errno.js"
import { ProcfsSource } from "../vfs/kernel/procfs-source.js"
import { ForkExitMode } from "../vfs/kernel/fork-exit-mode.js"
import { requestedImage } from "../vfs/kernel/image-record.js"
import { ROOT_CALLER, type CallerContext } from "../vfs/types.js"
import { mapProcRows, procfsKernelHost } from "./helpers/procfs-kernel.js"

const PARENT = 20
const CHILD = 21
const PARENT_CONTEXT = 40
const CHILD_CONTEXT = 41
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

async function subshell() {
  const { call, engine, table } = await procfsKernelHost(cleanup)
  const rows = await mapProcRows(call, PARENT)
  const parent = table.createProcess({
    context: PARENT_CONTEXT,
    task: { taskPid: PARENT },
    image: requestedImage("/bin/sh", ["sh", "-c", "true"]),
  })
  rows.bindContext(rows.root, parent.context)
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
  return { rows, parent, child, read, cancel, engine, table }
}

test("the running fork child follows self through its own pid with inherited membership", async () => {
  const { child, parent, read, rows } = await subshell()
  rows.setMembership(rows.root, 5, 4)
  expect(await read(child.caller, "/proc/self/stat")).toStartWith("21 (sh) R 20 5 4 ")
  const status = await read(child.caller, `/proc/${CHILD}/status`)
  expect(status).toContain("Uid:\t123\t")
  expect(status).toContain("Gid:\t456\t")
  expect(await read(child.caller, `/proc/${PARENT}/status`)).toContain("Uid:\t0\t")
  expect(await read(parent.caller, "/proc/self/stat")).toStartWith("20 (sh) R 0 5 4 ")
})

test("no observer or cancelled child can resolve an unpublished pid", async () => {
  const { child, parent, read, cancel } = await subshell()
  const path = `/proc/${CHILD}/comm`
  for (const observer of [parent.caller, ROOT_CALLER])
    await expect(read(observer, path)).rejects.toMatchObject({ errno: Errno.ENOENT })
  expect(await read(child.caller, path)).toBe("sh\n")
  await cancel()
  await expect(read(child.caller, path)).rejects.toMatchObject({ errno: Errno.ENOENT })
})

test("a private fork child lists only its own task and validates the parent row", async () => {
  const { child, parent, rows, read, engine, table } = await subshell()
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

import { afterEach, expect, test } from "bun:test"
import { OpenAccess } from "../core/open-access.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { requestedImage } from "../vfs/kernel/image-record.js"
import { ForkExitMode } from "../vfs/kernel/fork-exit-mode.js"
import type { VfsOpenFile } from "../vfs/ofd.js"
import { ROOT_CALLER, type CallerContext } from "../vfs/types.js"
import { kernelText, mapProcRows, procfsKernelHost } from "./helpers/procfs-kernel.js"

const ROOT = 20
const CHILD = 21
const CONTEXT = 31
const encoder = new TextEncoder()
const empty = new Uint8Array()
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

async function fixture() {
  const { call, table, engine } = await procfsKernelHost(cleanup)
  const parent = table.createProcess({
    context: ROOT,
    task: { taskPid: ROOT },
    caller: { ...ROOT_CALLER, uid: 1000, gid: 1000 },
    image: requestedImage("/bin/parent", ["parent"]),
  })
  const rows = await mapProcRows(call, ROOT)
  const open = async (caller: CallerContext, path: string, truncate = false) => {
    const fd = await engine.openPath(path, { access: "readwrite", truncate }, caller)
    cleanup.push(() => fd.close())
    return fd
  }
  return { rows, table, engine, parent, open, text: kernelText(call) }
}

async function errorOf(operation: Promise<unknown>) {
  try {
    await operation
  } catch (error) {
    if (!(error instanceof VfsErrnoError)) throw error
    return Object.keys(Errno).find((key) => Errno[key as keyof typeof Errno] === error.errno)
  }
  throw new Error("unexpected success")
}

test("comm writes match Linux for a live, zombie and reaped child", async () => {
  const k = await fixture()
  const child = k.table.createProcess({
    context: CONTEXT,
    task: { taskPid: CHILD },
    caller: k.parent.caller,
    image: requestedImage("/bin/child", ["child", "arg"]),
  })
  k.table.publishImage(CONTEXT, ["child", "arg"], "/bin/child")
  const row = k.rows.add(CHILD, CONTEXT)
  const path = `/proc/${CHILD}/comm`
  const self = await k.open(child.caller, "/proc/self/comm", true)
  expect(await k.text(path)).toBe("child\n")
  const observer = await k.open(k.parent.caller, path)
  const deniedEmpty = () => errorOf(observer.write(empty))
  const emptyLive = `empty live ${await deniedEmpty()} self cleared\n`
  expect(await self.writeFramed(async () => undefined)).toBe(0)
  expect(await k.text(path)).toBe("child\n")
  expect(await self.write(empty)).toBe(0)
  expect(await k.text(path)).toBe("\n")
  expect(await k.text(`/proc/${CHILD}/status`)).toContain("Name:\t\n")
  expect(await k.text(`/proc/${CHILD}/stat`)).toContain("()")
  expect(await self.write(encoder.encode("short\0tail"))).toBe(10)
  await self.truncate(9n)
  expect(await k.text(path)).toBe("short\n")
  const denied = () => errorOf(observer.write(encoder.encode("other")))
  const live = `live ${await denied()} ${await k.text(path)}`
  const own = await k.open(child.caller, path)
  expect(await own.write(encoder.encode("0123456789abcdefghi"))).toBe(19)
  expect(await k.text(`/proc/${CHILD}/status`)).toContain("Name:\t0123456789abcde\n")
  expect(await k.text(`/proc/${CHILD}/stat`)).toContain("(0123456789abcde)")
  expect(await k.text(`/proc/${CHILD}/cmdline`)).toBe("child\0arg\0")
  expect(await k.engine.readlinkPath(`/proc/${CHILD}/exe`)).toEqual(encoder.encode("/bin/child"))
  k.rows.exit(row)
  expect(await deniedEmpty()).toBe("EINVAL")
  const zombie = `zombie ${await denied()} ${await k.text(path)}`
  k.rows.reap(row)
  await observer.truncate(0n)
  const emptyReaped = `empty reaped ${await deniedEmpty()}\n`
  const reaped = `reaped ${await denied()} ${await errorOf(k.open(k.parent.caller, path))}\n`
  const expected = await Bun.file(
    new URL("./fixtures/procfs-comm.expected", import.meta.url),
  ).text()
  expect(emptyLive + live + zombie + emptyReaped + reaped).toBe(expected)
})

const placedWrites = {
  positioned: (file: VfsOpenFile) => file.write(empty, { offset: 0n }),
  framed: (file: VfsOpenFile) => file.writeFramed(async () => empty, { offset: 0n }),
  append: (file: VfsOpenFile) => file.writeFramed(async () => empty, { append: true }),
}

test("empty placed writes still validate the procfs inode", async () => {
  const k = await fixture()
  const dir = await k.engine.openPath("/proc", { access: OpenAccess.SEARCH }, k.parent.caller)
  cleanup.push(() => dir.close())
  for (const write of Object.values(placedWrites)) {
    await expect(write(dir)).rejects.toMatchObject({ errno: Errno.EROFS })
  }
})

for (const [mode, write] of Object.entries(placedWrites)) {
  test(`empty ${mode} writes to comm leave the name intact`, async () => {
    const k = await fixture()
    const path = `/proc/${ROOT}/comm`
    expect(await write(await k.open(k.parent.caller, path))).toBe(0)
    expect(await k.text(path)).toBe("parent\n")
    const child = k.table.createProcess({
      context: CONTEXT,
      task: { taskPid: CHILD },
      caller: k.parent.caller,
    })
    k.rows.add(CHILD, CONTEXT)
    expect(await write(await k.open(child.caller, path))).toBe(0)
    expect(await k.text(path)).toBe("parent\n")
  })
}

test("a task comm follows live group membership and rejects writers outside the group", async () => {
  const k = await fixture()
  const tid = 55
  const member = k.rows.thread(k.rows.root, tid)
  const typed = k.table.createProcess({
    context: 44,
    task: { taskPid: tid },
    image: requestedImage("/bin/member", ["member"]),
    caller: k.parent.caller,
  })
  k.rows.bindContext(member, typed.context)
  const path = `/proc/${ROOT}/task/${tid}/comm`
  const own = await k.open(k.parent.caller, path)
  const foreign = k.table.createProcess({
    context: CONTEXT,
    task: { taskPid: CHILD },
    caller: k.parent.caller,
  })
  k.rows.add(CHILD, CONTEXT)
  const other = await k.open(foreign.caller, path)
  await expect(other.write(encoder.encode("other"))).rejects.toMatchObject({ errno: Errno.EINVAL })
  expect(await own.write(encoder.encode("renamed"))).toBe(7)
  expect(await k.text(`/proc/${ROOT}/comm`)).toBe("parent\n")
  expect(await k.text(path)).toBe("renamed\n")
  expect(await k.text(`/proc/${tid}/comm`)).toBe("renamed\n")
  const self = await k.open(typed.caller, "/proc/self/comm")
  expect(await self.write(encoder.encode("leader"))).toBe(6)
  expect(await k.text(`/proc/${ROOT}/comm`)).toBe("leader\n")
  expect(await k.text(path)).toBe("renamed\n")
  const frames = [encoder.encode("too late")]
  await expect(
    own.writeFramed(async () => {
      if (!frames.length) k.rows.exit(member)
      return frames.shift()
    }),
  ).rejects.toMatchObject({ errno: Errno.ESRCH })
  await expect(own.write(empty)).rejects.toMatchObject({ errno: Errno.ESRCH })
  await expect(own.write(encoder.encode("stale"))).rejects.toMatchObject({ errno: Errno.ESRCH })
  expect(await k.text(`/proc/${ROOT}/comm`)).toBe("leader\n")
})

test("a fork child's framed write changes just its own name once", async () => {
  const k = await fixture()
  const fork = k.table.enterForkChild(ROOT, k.parent.incarnation, CONTEXT, CHILD, 0)
  cleanup.push(() => k.table.exitForkChild(fork.childContextKey, ForkExitMode.EXIT))
  const child = k.table.requireProcess(fork.childContext)
  k.rows.add(CHILD, child.context)
  const own = await k.open(child.caller, "/proc/self/comm")
  const frames = [encoder.encode("first"), encoder.encode("-second-part"), encoder.encode("tail")]
  expect(await own.writeFramed(async () => frames.shift())).toBe(21)
  expect(await k.text(`/proc/${CHILD}/comm`)).toBe("first-second-pa\n")
  expect(await k.text(`/proc/${ROOT}/comm`)).toBe("parent\n")
})

test("a read-only bind of procfs refuses even the writer's own comm", async () => {
  const k = await fixture()
  const root = await k.engine.openRoot("/proc")
  cleanup.push(() => root.close())
  await k.engine.bindMount(root, "/readonly", { readOnly: true, createMountPoint: true })
  await expect(k.open(k.parent.caller, "/readonly/self/comm")).rejects.toMatchObject({
    errno: Errno.EROFS,
  })
})

test("a held typed control follows exec between calls but a framed write cannot cross it", async () => {
  const k = await fixture()
  const member = k.rows.thread(k.rows.root, CHILD)
  const create = (context: number, name: string) =>
    k.table.createProcess({
      context,
      task: { taskPid: CHILD },
      caller: k.parent.caller,
      image: requestedImage(name, [name]),
    })
  const old = create(45, "before")
  const next = create(46, "after")
  k.rows.bindContext(member, old.context)
  const file = await k.open(old.caller, `/proc/${CHILD}/comm`)
  const frames = [encoder.encode("lost")]
  const write = (writer: CallerContext) =>
    file.writeFramed(
      async () => {
        if (!frames.length) k.rows.bindContext(member, next.context)
        return frames.shift()
      },
      { writer },
    )
  await expect(write(k.parent.caller)).rejects.toMatchObject({ errno: Errno.ESRCH })
  expect(await k.text(`/proc/${CHILD}/comm`)).toBe("after\n")
  frames.push(encoder.encode("stale"))
  await expect(write(old.caller)).rejects.toMatchObject({ errno: Errno.ESRCH })
  frames.push(encoder.encode("fresh"))
  expect(await write(next.caller)).toBe(5)
  expect(await k.text(`/proc/${ROOT}/task/${CHILD}/comm`)).toBe("fresh\n")
  expect(await k.text(`/proc/${ROOT}/comm`)).toBe("parent\n")
})

test("a stale leader cannot rename its successor through an inherited control", async () => {
  const k = await fixture()
  const file = await k.open(k.parent.caller, "/proc/self/comm")
  const successor = k.table.createProcess({
    context: CONTEXT,
    task: { taskPid: ROOT },
    caller: k.parent.caller,
    image: requestedImage("/next", ["next"]),
  })
  k.rows.bindContext(k.rows.root, successor.context)
  await expect(file.write(empty)).rejects.toMatchObject({ errno: Errno.ESRCH })
  expect(await k.text(`/proc/${ROOT}/comm`)).toBe("next\n")
  const copy = await file.duplicate(successor.caller)
  cleanup.push(() => copy.close())
  expect(await copy.write(encoder.encode("after"))).toBe(5)
  expect(await k.text(`/proc/${ROOT}/comm`)).toBe("after\n")
})

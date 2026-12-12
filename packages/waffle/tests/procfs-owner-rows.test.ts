import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { directoryProcesses } from "../proc/directory.js"
import { Signal } from "../proc/types.js"
import {
  guestRequest,
  ownerVfsFixture,
  until,
  type OwnerVfsFixture,
  type OwnerVfsImage,
} from "./owner-spawn-vfs-fixture.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { Errno } from "../vfs/errno.js"
import { OfdResourceKind } from "../vfs/kernel/ofd-resource-kind.js"
import { VfsGuestClient } from "../vfs/transport/guest-client.js"
import { publishHostSpawn } from "../proc/owner/host-spawn.js"

// /proc, and `ps`, which reads it, must describe the same processes as the process owner's rows.
// The filesystem kernel names a context by its context key, never a pid; `/proc` lists the owner
// task id each context runs for, so a child's `/proc/<owner pid>/status` matches the owner's row.
setDefaultTimeout(30_000)
useGlobalWorkerRestore(afterEach)

const decoder = new TextDecoder()
const fixtures: OwnerVfsFixture[] = []
/** Attaches a test holds; a failed assertion must not leave one held for disposal to wait on. */
const heldAttaches: (() => void)[] = []
afterEach(async () => {
  for (const release of heldAttaches.splice(0)) release()
  for (const f of fixtures.splice(0)) await f.dispose()
})

/** `Pid` and `PPid` from `/proc/<pid>/status`, read through a guest lane. */
async function procStatus(image: OwnerVfsImage, pid: number) {
  const { bytes } = await image.lane.readFile(`/proc/${pid}/status`)
  const field = (name: string) =>
    Number(new RegExp(`^${name}:\\t(\\d+)$`, "m").exec(decoder.decode(bytes))?.[1])
  return { pid: field("Pid"), parent: field("PPid") }
}

/** The numeric names `/proc` lists. */
async function procPids(lane: VfsGuestClient): Promise<string[]> {
  const entries = await lane.readdir("/proc")
  return entries.map((entry) => decoder.decode(entry.name)).filter((name) => /^\d+$/.test(name))
}

/** The owner's logical pid and parent for every live process row. */
function ownerRows(f: OwnerVfsFixture) {
  return Array.from(directoryProcesses(f.root.directory), (row) => ({
    pid: row.processIdentity.pid,
    parent: row.processIdentity.parentPid,
  }))
}

test("/proc and the process owner agree on a child after its parent exits", async () => {
  const f = await ownerVfsFixture()
  fixtures.push(f)
  const parent = await f.source()
  const observer = await f.source()
  const child = await f.image(await publishHostSpawn(parent.client, parent.pid, guestRequest({})))
  await f.retire(parent)
  const owner = ownerRows(f).find((row) => row.pid === child.client.processIdentity.pid)
  expect(owner).toBeDefined()
  expect(await procStatus(observer, owner!.pid)).toEqual(owner!)
  // The context key is not a pid: no /proc entry answers to it.
  expect(child.identity.contextKey).not.toBe(owner!.pid)
  await expect(
    observer.lane.readFile(`/proc/${child.identity.contextKey}/status`),
  ).rejects.toThrow()
})

/** `path` under `/proc`, read through `lane`. */
async function procText(lane: VfsGuestClient, path: string): Promise<string> {
  return decoder.decode((await lane.readFile(path)).bytes)
}

test("between registration and resolution /proc shows the requested image and no exe", async () => {
  const f = await ownerVfsFixture()
  fixtures.push(f)
  const parent = await f.source()
  const observer = await f.source()
  const ready = Promise.withResolvers<void>()
  const executable = "a-window-program-name"
  f.registerGuest(executable, ready.promise)
  const pid = await publishHostSpawn(
    parent.client,
    parent.pid,
    guestRequest({ executable, argv: [executable, "--x"] }),
  )
  // Until the page attaches the child, /proc shows its parent; the attach then shows the child's
  // own record while its admission still waits on the program.
  const cmdline = `${executable}\0--x\0`
  const deadline = performance.now() + 10_000
  let shown = await procText(observer.lane, `/proc/${pid}/cmdline`)
  while (shown !== cmdline && performance.now() < deadline)
    shown = await procText(observer.lane, `/proc/${pid}/cmdline`)
  expect(shown).toBe(cmdline)
  expect(await procPids(observer.lane)).toContain(String(pid))
  await expect(observer.lane.readlink(`/proc/${pid}/exe`)).rejects.toMatchObject({
    errno: Errno.ENOENT,
  })
  expect(await procText(observer.lane, `/proc/${pid}/status`)).toContain("Name:\ta-window-progra\n")
  ready.resolve()
  const child = await f.image(pid)
  expect(await procText(child.lane, "/proc/self/cmdline")).toBe(`${executable}\0--x\0`)
})

/** The approved floor for `/proc/<pid>/cmdline`: the record never holds less of argv than this. */
const CMDLINE_FLOOR = 4096

test("a child receives its whole argv while /proc keeps only the cmdline record's bytes", async () => {
  const f = await ownerVfsFixture()
  fixtures.push(f)
  const parent = await f.source()
  const argv = ["guest", "a".repeat(100_000)]
  const child = await f.image(
    await publishHostSpawn(parent.client, parent.pid, guestRequest({ argv })),
  )
  // The child gets every argv byte; only `/proc`'s copy is cut.
  expect((child.worker.request as { args?: readonly string[] }).args).toEqual(argv)
  const cmdline = (await child.lane.readFile("/proc/self/cmdline")).bytes
  expect(cmdline.byteLength).toBe(CMDLINE_FLOOR)
  expect(decoder.decode(cmdline.subarray(0, 6))).toBe("guest\0")
})

test("a guest cannot rewrite its own or another process's /proc image", async () => {
  const f = await ownerVfsFixture()
  fixtures.push(f)
  const parent = await f.source()
  const child = await f.image(
    await publishHostSpawn(parent.client, parent.pid, guestRequest({ argv: ["guest", "--a"] })),
  )
  const targets = [
    "/proc/self/cmdline",
    "/proc/self/status",
    "/proc/self/stat",
    "/proc/self/statm",
    "/proc/sys/kernel/pid_max",
    `/proc/${parent.pid}/cmdline`,
    `/proc/${parent.pid}/status`,
  ]
  for (const path of targets) {
    for (const access of ["write", "readwrite"] as const) {
      await expect(child.lane.open(path, { access })).rejects.toMatchObject({
        errno: Errno.EROFS,
      })
    }
  }
  await expect(child.lane.symlink("/bin/other", "/proc/self/exe")).rejects.toThrow()
  await expect(child.lane.unlink("/proc/self/exe")).rejects.toThrow()
  expect(await procText(child.lane, "/proc/self/cmdline")).toBe("guest\0--a\0")
})

test("the guest lane writes its own comm as bytes and refuses another process's", async () => {
  const f = await ownerVfsFixture()
  fixtures.push(f)
  const parent = await f.source()
  await f.inherit(parent, 5, "/proc/self/comm")
  const request = guestRequest({ fds: [{ parent: 5, child: 3 }] })
  const child = await f.image(await publishHostSpawn(parent.client, parent.pid, request))
  const inherited = child.transport.resources[0] as { kernelFd: number }
  const original = await procText(parent.lane, "/proc/self/comm")
  const other = await child.lane.open(`/proc/${parent.pid}/comm`, { access: "write" })
  const bytes = new TextEncoder().encode("0123456789abcdé")
  const empty = new Uint8Array()
  await expect(child.lane.write(inherited.kernelFd, empty)).rejects.toMatchObject({
    errno: Errno.EINVAL,
  })
  await expect(child.lane.write(inherited.kernelFd, bytes)).rejects.toMatchObject({
    errno: Errno.EINVAL,
  })
  await expect(child.lane.write(other, bytes)).rejects.toMatchObject({ errno: Errno.EINVAL })
  await child.lane.closeFd(other)
  expect(await procText(parent.lane, "/proc/self/comm")).toBe(original)
  const own = await child.lane.open("/proc/self/comm", { access: "write", truncate: true })
  expect(await child.lane.write(own, bytes)).toBe(bytes.byteLength)
  const named = await parent.lane.readFile(`/proc/${child.pid}/comm`)
  // The byte limit cuts the final UTF-8 character in half.
  expect(named.bytes.slice(0, -1)).toEqual(bytes.slice(0, 15))
  expect(named.bytes.at(-1)).toBe(10)
  expect(await child.lane.writev(own, [])).toBe(0)
  expect(await child.lane.writev(own, [empty, empty])).toBe(0)
  expect((await child.lane.readFile("/proc/self/comm")).bytes).toEqual(named.bytes)
  expect(await child.lane.write(own, empty)).toBe(0)
  expect(await procText(parent.lane, `/proc/${child.pid}/comm`)).toBe("\n")
  await child.lane.closeFd(own)
})

test("interrupting a pinned empty comm write before its first frame preserves the name", async () => {
  const f = await ownerVfsFixture()
  fixtures.push(f)
  const { lane, identity } = await f.source()
  const path = "/proc/self/comm"
  const fd = await lane.open(path, { access: "write" })
  await lane.write(fd, new TextEncoder().encode("unchanged"))
  const proc = f.processTable.requireProcess(identity.contextKey)
  const ofd = proc.fds.get(fd)!.ofd
  if (ofd.resource.kind !== OfdResourceKind.VFS) throw new Error("missing comm file")

  // Hold the cursor until the guest write is admitted and its signal has arrived.
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<undefined>()
  const blocker = ofd.resource.file.writeFramed(() => {
    entered.resolve()
    return release.promise
  })
  await entered.promise
  const pending = lane.write(fd, new Uint8Array())
  try {
    await until(() => ofd.pinned, "comm write admission")
    f.processTable.deliverSignal(proc.context, Signal.SIGUSR1)
  } finally {
    release.resolve(undefined)
    await blocker
  }
  await expect(pending).rejects.toMatchObject({ errno: Errno.EINTR })
  expect(await procText(lane, path)).toBe("unchanged\n")
  await lane.closeFd(fd)
})

test("/proc/self names the caller's owner task, and an embedder identity has none", async () => {
  const f = await ownerVfsFixture()
  fixtures.push(f)
  const parent = await f.source()
  const child = await f.image(await publishHostSpawn(parent.client, parent.pid, guestRequest({})))
  expect(decoder.decode(await child.lane.readlink("/proc/self"))).toBe(String(child.pid))
  expect(decoder.decode(await parent.lane.readlink("/proc/self"))).toBe(String(parent.pid))
  // `filesystem.createIdentity()` makes a real context and lane that run for no owner task.
  const connection = f.fs.connect(f.fs.createIdentity())
  const embedder = new VfsGuestClient({
    laneId: connection.laneId,
    sab: connection.sab,
    doorbellPort: connection.port,
    ownerEpoch: connection.ownerEpoch,
    caller: connection.caller,
  })
  try {
    expect(await embedder.readdir("/")).toBeDefined()
    await expect(embedder.readlink("/proc/self")).rejects.toMatchObject({ errno: Errno.ENOENT })
    expect(await procPids(embedder)).not.toContain(String(connection.contextKey))
  } finally {
    embedder.close()
  }
})

/** `status` of `pid` once `ready` accepts it, read through `lane`. */
async function statusWhen(lane: VfsGuestClient, pid: number, ready: (status: string) => boolean) {
  const deadline = performance.now() + 10_000
  let status = ""
  while (performance.now() < deadline) {
    status = await procText(lane, `/proc/${pid}/status`).catch(() => "")
    if (ready(status)) return status
  }
  throw new Error(`/proc/${pid}/status never matched: ${status}`)
}

test("an exited child is a zombie under its own name until its parent reaps it", async () => {
  const f = await ownerVfsFixture()
  fixtures.push(f)
  const parent = await f.source()
  const observer = await f.source()
  const executable = "a-zombie-name"
  f.registerGuest(executable, Promise.resolve())
  const child = await f.image(
    await publishHostSpawn(
      parent.client,
      parent.pid,
      guestRequest({ executable, argv: [executable] }),
    ),
  )
  const exit = f.supervisor.waitForExit(parent.pid, child.pid)
  f.supervisor.kill(child.pid, 9)
  child.unwound()
  await exit
  const zombie = await statusWhen(observer.lane, child.pid, (status) =>
    status.includes("State:\tZ (zombie)\n"),
  )
  expect(zombie).toContain("Name:\ta-zombie-name\n")
  expect(zombie).toContain(`PPid:\t${parent.pid}\n`)
  await expect(observer.lane.readFile(`/proc/${child.pid}/cmdline`)).rejects.toMatchObject({
    errno: Errno.ENOENT,
  })
  parent.client.wait(parent.pid, child.pid)
  await f.flush()
  const deadline = performance.now() + 10_000
  let listed = await procPids(observer.lane)
  while (listed.includes(String(child.pid)) && performance.now() < deadline)
    listed = await procPids(observer.lane)
  expect(listed).not.toContain(String(child.pid))
})

test("/proc lists the adopted root under its pid with the program its embedder named", async () => {
  const f = await ownerVfsFixture({ rootProgram: { executable: "/bin/sh", argv: ["sh", "-i"] } })
  fixtures.push(f)
  const observer = await f.source()
  expect(await procPids(observer.lane)).toContain(String(f.root.pid))
  const status = await procText(observer.lane, `/proc/${f.root.pid}/status`)
  expect(status).toContain("Name:\tsh\n")
  expect(status).toContain(`Pid:\t${f.root.pid}\n`)
  expect(await procText(observer.lane, `/proc/${f.root.pid}/cmdline`)).toBe("sh\0-i\0")
})

/**
 * Hold the page's attach of the next spawned child the kernel creates a record for: the window
 * between the owner publishing the child's row and its record existing.
 */
function holdChildAttach(f: OwnerVfsFixture) {
  const reached = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  f.hooks.onRequest = (req) => {
    if (req.type !== "attachSpawnedLane" || req.mode !== "create") return
    f.hooks.onRequest = undefined
    reached.resolve()
    return release.promise
  }
  heldAttaches.push(() => release.resolve())
  return { reached: reached.promise, release: () => release.resolve() }
}

/** All of an open `/proc` file, read from offset 0 on `fd`. */
async function preadText(lane: VfsGuestClient, fd: number, offset = 0n, size = 4096) {
  const buffer = new Uint8Array(size)
  const count = await lane.readv(fd, [buffer], offset)
  return decoder.decode(buffer.subarray(0, count))
}

/** The descriptor numbers `/proc/<pid>/fd` lists. */
async function fdNames(lane: VfsGuestClient, pid: number): Promise<string[]> {
  const entries = await lane.readdir(`/proc/${pid}/fd`)
  return entries.map((entry) => decoder.decode(entry.name)).filter((name) => /^\d+$/.test(name))
}

/** The `Name:` and `Uid:` lines of `status`. */
function statusIdentity(status: string) {
  return { name: /^Name:\t(.*)$/m.exec(status)?.[1], uid: /^Uid:\t(.*)$/m.exec(status)?.[1] }
}

test("a spawned child shows its parent's name and credentials until the page attaches it", async () => {
  const f = await ownerVfsFixture()
  fixtures.push(f)
  const parent = await f.source()
  const observer = await f.source()
  const executable = "a-child-name"
  f.registerGuest(executable, Promise.resolve())
  const parentStatus = await procText(observer.lane, `/proc/${parent.pid}/status`)
  const parentCmdline = await procText(observer.lane, `/proc/${parent.pid}/cmdline`)
  // The parent holds a descriptor its child does not inherit.
  await parent.lane.open("/", { access: "read", directory: true })
  expect(await fdNames(observer.lane, parent.pid)).not.toEqual([])
  const held = holdChildAttach(f)
  // The spawn returns at the owner's commit, without waiting for the page's attach.
  const pid = await publishHostSpawn(
    parent.client,
    parent.pid,
    guestRequest({ executable, argv: [executable, "--y"] }),
  )
  await held.reached
  // The kernel has no record for the child yet. Every read answers at once from the parent's;
  // none of them waits for the attach, which stays held until the end.
  expect(await procPids(observer.lane)).toContain(String(pid))
  const window = await procText(observer.lane, `/proc/${pid}/status`)
  expect(statusIdentity(window)).toEqual(statusIdentity(parentStatus))
  expect(statusIdentity(window).name).not.toBe("")
  expect(window).toContain(`Pid:\t${pid}\n`)
  expect(window).toContain(`PPid:\t${parent.pid}\n`)
  expect(await procText(observer.lane, `/proc/${pid}/cmdline`)).toBe(parentCmdline)
  // It borrows the parent's program, never the parent's descriptors.
  expect(await fdNames(observer.lane, pid)).toEqual([])
  // One descriptor across the attach: its first read shows the parent, and once the child's own
  // record exists a read at 0 shows the child, under a new content version. A reader that checks
  // the version around its read, as readFileAtomically does, sees the change.
  const fd = await observer.lane.open(`/proc/${pid}/status`, { access: "read" })
  expect(statusIdentity(await preadText(observer.lane, fd))).toEqual(statusIdentity(parentStatus))
  const borrowedVersion = (await observer.lane.fstat(fd)).version.content
  held.release()
  const child = await f.image(pid)
  expect(
    await statusWhen(observer.lane, pid, (status) => status.includes("Name:\ta-child-name\n")),
  ).toContain(`Pid:\t${pid}\n`)
  expect(await preadText(observer.lane, fd)).toContain("Name:\ta-child-name\n")
  expect((await observer.lane.fstat(fd)).version.content).not.toBe(borrowedVersion)
  await observer.lane.closeFd(fd)
  expect(await procText(observer.lane, `/proc/${pid}/cmdline`)).toBe(`${executable}\0--y\0`)
  expect(await procText(child.lane, "/proc/self/cmdline")).toBe(`${executable}\0--y\0`)
})

test("an open status keeps its parent-view render across the attach until a read at 0", async () => {
  const f = await ownerVfsFixture()
  fixtures.push(f)
  const parent = await f.source()
  const observer = await f.source()
  const executable = "a-kept-child"
  f.registerGuest(executable, Promise.resolve())
  const parentName = statusIdentity(
    await procText(observer.lane, `/proc/${parent.pid}/status`),
  ).name
  const held = holdChildAttach(f)
  const pid = await publishHostSpawn(
    parent.client,
    parent.pid,
    guestRequest({ executable, argv: [executable] }),
  )
  await held.reached
  const fd = await observer.lane.open(`/proc/${pid}/status`, { access: "read" })
  const version = async () => (await observer.lane.fstat(fd)).version.content
  // The first read renders the parent's view, which the open file keeps.
  const head = await preadText(observer.lane, fd, 0n, 6)
  expect(head).toBe("Name:\t")
  const borrowed = await version()
  held.release()
  await f.image(pid)
  await statusWhen(observer.lane, pid, (status) => status.includes(`Name:\t${executable}\n`))
  // The version follows the process, not the kept copy: it already names the child's record.
  const attached = await version()
  expect(attached).not.toBe(borrowed)
  // A read at a later offset still serves the parent-view render the head came from.
  const kept = head + (await preadText(observer.lane, fd, BigInt(head.length)))
  expect(statusIdentity(kept).name).toBe(parentName)
  expect(kept).toContain(`Pid:\t${pid}\n`)
  expect(await version()).toBe(attached)
  // A read at 0 renders again and shows the child's own record, under the same version.
  expect(statusIdentity(await preadText(observer.lane, fd)).name).toBe(executable)
  expect(await version()).toBe(attached)
  await observer.lane.closeFd(fd)
})

test("a spawned child whose parent is reaped before the page attaches it is not listed yet", async () => {
  const f = await ownerVfsFixture()
  fixtures.push(f)
  const parent = await f.source()
  const observer = await f.source()
  const executable = "an-orphan-name"
  f.registerGuest(executable, Promise.resolve())
  const held = holdChildAttach(f)
  const pid = await publishHostSpawn(
    parent.client,
    parent.pid,
    guestRequest({ executable, argv: [executable] }),
  )
  await held.reached
  await f.retire(parent)
  // With no record of its own and its parent's row gone, it has nothing to show: no empty name,
  // no default credentials. It is hidden from readdir and its lookup fails.
  expect(await procPids(observer.lane)).not.toContain(String(pid))
  await expect(observer.lane.readFile(`/proc/${pid}/status`)).rejects.toMatchObject({
    errno: Errno.ENOENT,
  })
  await expect(observer.lane.stat(`/proc/${pid}`)).rejects.toMatchObject({ errno: Errno.ENOENT })
  held.release()
  await f.image(pid)
  expect(
    await statusWhen(observer.lane, pid, (status) => status.includes("Name:\tan-orphan-name\n")),
  ).toContain(`Pid:\t${pid}\n`)
})

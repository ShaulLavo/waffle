import { afterEach, expect, test } from "bun:test"
import { controlStore } from "../core/control/cells.js"
import {
  collectDirectoryProcess,
  confirmDirectoryProcess,
  releaseDirectoryStampUnit,
} from "../proc/directory.js"
import { directoryState } from "../proc/directory/state.js"
import { claimOutcome } from "../proc/outcome.js"
import {
  retireForkReservation,
  serveForkCancel,
  serveForkExit,
  serveForkReserve,
  type OwnerForkHost,
} from "../proc/owner/fork.js"
import type { OwnerLaunchPayload } from "../proc/owner/spawn.js"
import { ProcessExitKind } from "../proc/types.js"
import { NO_CONTEXT, RunState } from "../proc/directory/admission.js"
import { encodeBytePath } from "../vfs/bytes.js"
import { Errno } from "../vfs/errno.js"
import { requestedImage } from "../vfs/kernel/image-record.js"
import { CanonicalOfd, OfdResourceKind } from "../vfs/kernel/ofd.js"
import { ForkExitMode } from "../vfs/kernel/fork-exit-mode.js"
import type { FsContextTable } from "../vfs/kernel/process-table.js"
import { ProcfsSource, type ProcIdentity } from "../vfs/kernel/procfs-source.js"
import type { VfsOpenFile } from "../vfs/ofd.js"
import { retainWalkedInode } from "../vfs/walk-retry.js"
import { ROOT_CALLER, type CallerContext } from "../vfs/types.js"
import { procRows } from "./fixtures/proc-rows.js"
import { createKernelEnv } from "./helpers/authority-kernel-env.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.ts"
import {
  kernelText,
  mapProcRows,
  procfsKernelHost,
  type KernelRequestBody,
} from "./helpers/procfs-kernel.js"

// `/proc` renders from the process owner's rows: a row says which process a pid is, what state
// it is in and which filesystem context runs its image. These tests write the rows the way the
// owner does and read `/proc` through the filesystem kernel.

const ROOT = 1
const CHILD = 11
const FIRST = 11
const SECOND = 12
const CALLER: CallerContext = { uid: 1000, gid: 1000, groups: [], contextKey: ROOT, umask: 0o022 }
const decoder = new TextDecoder()
const encoder = new TextEncoder()
const cleanup: (() => unknown)[] = []

afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

/** A kernel whose `/proc` maps one root's rows, with contexts for the root and two images. */
async function kernel() {
  const { host, call, table, engine } = await procfsKernelHost(cleanup)
  table.createProcess({ context: ROOT, caller: CALLER, image: requestedImage("/bin/sh", ["sh"]) })
  for (const [context, name] of [
    [FIRST, "first"],
    [SECOND, "second"],
  ] as const) {
    table.createProcess({
      context,
      caller: { ...CALLER, contextKey: context },
      image: requestedImage(`/bin/${name}`, [name, "--flag"]),
    })
  }
  const rows = await mapProcRows(call, ROOT)
  const child = rows.add(CHILD, FIRST)
  const text = kernelText(call)
  const errno = async (body: KernelRequestBody) => {
    const response = await call(body)
    return response.ok ? undefined : response.errno
  }
  const open = (path: string) =>
    engine.openPath(encodeBytePath(path), { access: "read" }, ROOT_CALLER)
  /** Reads an open directory's first page straight from its driver, past the engine's checks. */
  const listOpen = async (directory: VfsOpenFile) => {
    const mount = engine.wasiOpsHost().getMount(directory.mountId)
    if (!mount) throw new Error("no mount")
    return mount.driver.readDirectory(ROOT_CALLER, directory.inode, {}, 1)
  }
  return { host, table, call, rows, child, text, errno, open, listOpen, engine }
}

/** The names `/proc` lists. */
async function procListing(k: Awaited<ReturnType<typeof kernel>>): Promise<string[]> {
  const listed = await k.call({ type: "lookup", path: "/proc" })
  if (!listed.ok) throw new Error(listed.message)
  return Array.from((listed.result as { children: Map<string, unknown> }).children.keys())
}

/** `State:` from a `status` file. */
const stateLine = (status: string) => /^State:\t(.*)$/m.exec(status)?.[1]

test("status reports the owner's run state, and a zombie keeps only its name, state and counters", async () => {
  const k = await kernel()
  const status = () => k.text(`/proc/${CHILD}/status`)
  expect(stateLine(await status())).toBe("R (running)")
  k.rows.setRunState(k.child, RunState.SLEEPING)
  expect(stateLine(await status())).toBe("S (sleeping)")
  k.rows.setRunState(k.child, RunState.STOPPED)
  expect(stateLine(await status())).toBe("T (stopped)")
  k.rows.setRunState(k.child, RunState.RUNNING)
  expect(stateLine(await status())).toBe("R (running)")

  k.rows.exit(k.child)
  const zombie = await status()
  expect(stateLine(zombie)).toBe("Z (zombie)")
  // A zombie keeps its name and ids while its context lives.
  expect(zombie).toContain("Name:\tfirst\n")
  expect(zombie).toContain(`PPid:\t${ROOT}\n`)
  const listed = await k.call({ type: "lookup", path: `/proc/${CHILD}` })
  if (!listed.ok) throw new Error(listed.message)
  expect(Array.from((listed.result as { children: Map<string, unknown> }).children.keys())).toEqual(
    ["comm", "fd", "stat", "statm", "status", "task"],
  )
  for (const name of ["cmdline", "exe"])
    expect(await k.errno({ type: "stat", path: `/proc/${CHILD}/${name}` })).toBe(Errno.ENOENT)
  // The pid stays listed until its parent reaps it.
  expect(await k.errno({ type: "stat", path: `/proc/${CHILD}` })).toBeUndefined()
})

test("a fork zombie keeps its own identity when its parent replaces the image", async () => {
  const k = await kernel()
  const fork = CHILD + 2
  const child = forkChild(k.table, ROOT, fork)
  k.rows.forkExited(fork, 3, child.context.context)
  await child.exit()
  const status = () => k.text(`/proc/${fork}/status`)
  const zombie = await status()
  expect(stateLine(zombie)).toBe("Z (zombie)")
  expect(zombie).toContain("Name:\tsh\n")
  expect(zombie).toContain(`Uid:\t${CALLER.uid}\t`)
  expect(zombie).toContain(`Pid:\t${fork}\n`)
  expect(zombie).toContain(`PPid:\t${ROOT}\n`)
  expect(await procListing(k)).toContain(String(fork))
  // The parent replaces its own image while the child stays a zombie.
  k.rows.bindContext(k.rows.root, SECOND)
  await k.table.exitProcess(ROOT)
  expect(await k.text(`/proc/${ROOT}/status`)).toContain("Name:\tsecond\n")
  expect(await status()).toContain("Name:\tsh\n")
})

test("a root is not shown until the owner binds its context", async () => {
  const k = await kernel()
  const other = 2
  // The kernel can map a new root's directory before the owner writes its context word.
  const rows = procRows(other, NO_CONTEXT)
  expect(
    (await k.call({ type: "setProcessDirectory", root: other, directory: rows.directory })).ok,
  ).toBe(true)
  expect(await procListing(k)).not.toContain(String(other))
  expect(await k.errno({ type: "readFile", path: `/proc/${other}/status` })).toBe(Errno.ENOENT)
  rows.bindContext(rows.root, SECOND)
  expect(await procListing(k)).toContain(String(other))
  expect(await k.text(`/proc/${other}/status`)).toContain("Name:\tsecond\n")
})

test("a thread's row is not a process: /proc lists only its process's pid", async () => {
  const k = await kernel()
  const tid = CHILD + 1
  const thread = k.rows.thread(k.child, tid)
  const names = await procListing(k)
  expect(names).toContain(String(CHILD))
  expect(names).not.toContain(String(tid))
  const lookup = () => k.errno({ type: "stat", path: `/proc/${tid}` })
  expect(await lookup()).toBe(Errno.ENOENT)
  const member = k.table.createProcess({ context: 23, task: { taskPid: tid } })
  k.rows.bindContext(thread, member.context)
  expect(await lookup()).toBeUndefined()
  expect(await procListing(k)).not.toContain(String(tid))
})

test("a read after reap fails ESRCH, while a path lookup of the gone pid fails ENOENT", async () => {
  const k = await kernel()
  const file = await k.open(`/proc/${CHILD}/status`)
  cleanup.push(() => file.close())
  const head = new Uint8Array(5)
  expect(await file.read(head, { offset: 0n })).toBe(5)
  expect(decoder.decode(head)).toBe("Name:")
  k.rows.exit(k.child)
  k.rows.reap(k.child)
  await expect(file.read(new Uint8Array(16), { offset: 0n })).rejects.toMatchObject({
    errno: Errno.ESRCH,
  })
  expect(await k.errno({ type: "stat", path: `/proc/${CHILD}` })).toBe(Errno.ENOENT)
  expect(await k.errno({ type: "readFile", path: `/proc/${CHILD}/status` })).toBe(Errno.ENOENT)
  await expect(k.open(`/proc/${CHILD}/status`)).rejects.toMatchObject({ errno: Errno.ENOENT })
})

test("an open /proc file of a reaped process still stats and seeks as Linux's does, but reads ESRCH", async () => {
  const k = await kernel()
  const open = async (path: string, directory = false) => {
    const file = await k.engine.openPath(
      encodeBytePath(path),
      { access: "read", ...(directory ? { directory } : {}) },
      ROOT_CALLER,
    )
    cleanup.push(() => file.close())
    return file
  }
  const status = await open(`/proc/${CHILD}/status`)
  const cmdline = await open(`/proc/${CHILD}/cmdline`)
  const directory = await open(`/proc/${CHILD}`, true)
  const fdDirectory = await open(`/proc/${CHILD}/fd`, true)
  expect((await status.stat()).uid).toBe(CALLER.uid)
  // A zombie's open entries keep their owner, as its Linux task does until the reap.
  k.rows.exit(k.child)
  for (const file of [cmdline, fdDirectory]) expect((await file.stat()).uid).toBe(CALLER.uid)
  k.rows.reap(k.child)
  // The pid directory falls back to root. A file keeps the owner of its inode.
  for (const [file, kind, mode] of [
    [status, "file", 0o444],
    [cmdline, "file", 0o444],
    [directory, "directory", 0o555],
  ] as const) {
    const { uid, gid } = kind === "directory" ? ROOT_CALLER : CALLER
    expect(await file.stat()).toMatchObject({ kind, mode, uid, gid, size: 0n })
  }
  // `cmdline` seeks from size 0 with generic_file_llseek; `status` is a seq_file and refuses.
  expect(await cmdline.seek(0n, "end")).toBe(0n)
  await expect(status.seek(0n, "end")).rejects.toMatchObject({ errno: Errno.EINVAL })
  for (const file of [status, cmdline])
    await expect(file.read(new Uint8Array(8), { offset: 0n })).rejects.toMatchObject({
      errno: Errno.ESRCH,
    })
  for (const name of ["status", "cmdline"])
    expect(await k.errno({ type: "stat", path: `/proc/${CHILD}/${name}` })).toBe(Errno.ENOENT)
})

// procfs-links.c on Linux 6.18. Later kernels return ENOENT for held links after reap.
const linuxLinks = (
  await Bun.file(new URL("./fixtures/procfs-links.expected", import.meta.url)).text()
)
  .trimEnd()
  .split("\n")

async function heldLinks() {
  const k = await kernel()
  k.table.publishImage(FIRST, ["first"], "/bin/first")
  const dir = await k.open(`/proc/${CHILD}`)
  const fds = await k.open(`/proc/${CHILD}/fd`)
  cleanup.push(
    () => dir.close(),
    () => fds.close(),
  )
  // The engine opens no symlink itself. Hold the inode as O_PATH | O_NOFOLLOW does.
  const driver = k.engine.wasiOpsHost().getMount(dir.mountId)!.driver
  const hold = async (parent: VfsOpenFile, name: string, label: string, target: string) => {
    const found = await driver.lookup(ROOT_CALLER, parent.inode, encoder.encode(name))
    if (!found) throw new Error(`missing ${name}`)
    const inode = found.inode.ino
    retainWalkedInode(driver, found.inode)
    cleanup.push(() => driver.releaseOpen(inode))
    const stat = () => driver.getattr(ROOT_CALLER, inode)
    const readlink = () => driver.readlink(ROOT_CALLER, inode)
    const live = await stat()
    expect(live).toMatchObject({ kind: "symlink", uid: CALLER.uid, gid: CALLER.gid })
    expect(found.inode).toEqual(live)
    expect(decoder.decode((await readlink()).target)).toBe(target)
    return {
      name,
      inode,
      readlink,
      stat,
      mode: live.mode,
      row: `${label} ${live.mode.toString(8)} ${live.size}`,
    }
  }
  const exe = await hold(dir, "exe", "exe", "/bin/first")
  const links: Awaited<ReturnType<typeof hold>>[] = []
  for (const access of ["read", "write", "readwrite"] as const) {
    const file = await k.engine.openPath("/target", { access, create: true }, ROOT_CALLER)
    const ofd = new CanonicalOfd({ kind: OfdResourceKind.VFS, file }, { label: "/target" })
    const fd = k.table.getProcess(FIRST)!.fds.install(ofd)
    links.push(await hold(fds, String(fd), access, "/target"))
  }
  return { k, driver, dir, fds, exe, links }
}

test("exe reports size zero and readlink still returns the full path", async () => {
  const { k, exe } = await heldLinks()
  expect(exe.row).toBe(linuxLinks[0]!)
  expect(await k.engine.readlinkPath(`/proc/${CHILD}/exe`)).toEqual(encoder.encode("/bin/first"))
})

test("held links and files keep Linux ownership and size after close, exit and reap", async () => {
  const { k, links, exe } = await heldLinks()
  expect(links.map((link) => link.row)).toEqual(linuxLinks.slice(1, 4))
  const status = await k.open(`/proc/${CHILD}/status`)
  const cmdline = await k.open(`/proc/${CHILD}/cmdline`)
  cleanup.push(
    () => status.close(),
    () => cmdline.close(),
  )
  const rows: string[] = []
  const capture = async (state: string) => {
    const fields = [state]
    for (const link of links)
      expect(await link.stat()).toMatchObject({
        mode: link.mode,
        uid: CALLER.uid,
        gid: CALLER.gid,
        size: 64n,
      })
    for (const file of [links[0]!, exe, status, cmdline]) {
      const { uid, gid, size } = await file.stat()
      const owner = uid === CALLER.uid && gid === CALLER.gid ? "user" : "other"
      fields.push(`${owner}:${size}`)
    }
    rows.push(fields.join(" "))
  }
  await capture("live")
  for (const link of links) k.table.requireProcess(FIRST).fds.close(Number(link.name))
  await capture("closed")
  k.rows.exit(k.child)
  await capture("zombie")
  k.rows.reap(k.child)
  await capture("reaped")
  const expected = await Bun.file(
    new URL("./fixtures/procfs-held-stat.expected", import.meta.url),
  ).text()
  expect(rows.join("\n") + "\n").toBe(expected)
})

test("a walk pins the owner it saw even if the row vanishes before retain", async () => {
  const k = await kernel()
  const dir = await k.open(`/proc/${CHILD}`)
  cleanup.push(() => dir.close())
  const driver = k.engine.wasiOpsHost().getMount(dir.mountId)!.driver
  const found = await driver.lookup(ROOT_CALLER, dir.inode, encoder.encode("status"))
  if (!found) throw new Error("missing status")
  k.rows.exit(k.child)
  k.rows.reap(k.child)
  retainWalkedInode(driver, found.inode)
  cleanup.push(() => driver.releaseOpen(found.inode.ino))
  expect(await driver.getattr(ROOT_CALLER, found.inode.ino)).toMatchObject({
    uid: CALLER.uid,
    gid: CALLER.gid,
  })
})

test("a held file and later opens see changed credentials and keep them after reap", async () => {
  const k = await kernel()
  const path = `/proc/${CHILD}/status`
  const first = await k.open(path)
  cleanup.push(() => first.close())
  expect((await first.stat()).uid).toBe(CALLER.uid)
  const owner = { uid: 501, gid: 502 }
  k.table.setCaller(FIRST, { ...CALLER, ...owner })
  expect(await first.stat()).toMatchObject(owner)
  const nextOwner = { uid: 503, gid: 504 }
  k.table.setCaller(FIRST, { ...CALLER, ...nextOwner })
  const later = await k.open(path)
  cleanup.push(() => later.close())
  for (const file of [first, later]) expect(await file.stat()).toMatchObject(nextOwner)
  k.rows.exit(k.child)
  k.rows.reap(k.child)
  for (const file of [first, later]) expect(await file.stat()).toMatchObject(nextOwner)
})

test("only the last close forgets a reaped file's owner", async () => {
  const k = await kernel()
  const path = `/proc/${CHILD}/status`
  const first = await k.open(path)
  const last = await k.open(path)
  cleanup.push(
    () => first.close(),
    () => last.close(),
  )
  const driver = k.engine.wasiOpsHost().getMount(first.mountId)!.driver
  k.rows.exit(k.child)
  k.rows.reap(k.child)
  await first.close()
  expect(await last.stat()).toMatchObject({ uid: CALLER.uid, gid: CALLER.gid })
  await last.close()
  await expect(driver.getattr(ROOT_CALLER, last.inode)).rejects.toMatchObject({
    errno: Errno.ENOENT,
  })
})

test("held links distinguish a zombie from a reaped process", async () => {
  const { k, exe, links } = await heldLinks()
  const check = async (row: string) => {
    const [, exeError, fdError] = row.split(" ")
    await expect(exe.readlink()).rejects.toMatchObject({
      errno: Errno[exeError as keyof typeof Errno],
    })
    for (const link of links)
      await expect(link.readlink()).rejects.toMatchObject({
        errno: Errno[fdError as keyof typeof Errno],
      })
  }
  k.rows.exit(k.child)
  await check(linuxLinks[4]!)
  k.rows.reap(k.child)
  await check(linuxLinks[5]!)
  expect(await k.errno({ type: "readlink", path: `/proc/${CHILD}/exe` })).toBe(Errno.ENOENT)
})

test("a held fd directory counts open descriptors and loses its task on reap", async () => {
  const { k, fds, links, dir } = await heldLinks()
  const rows: string[] = []
  const path = `/proc/${CHILD}/fd`
  const checkCount = async (count: number) => {
    const size = BigInt(count)
    expect((await k.engine.statPath(path)).size).toBe(size)
    expect((await fds.stat()).size).toBe(size)
    expect(await fds.seek(7n, "end")).toBe(7n)
  }
  await checkCount(links.length)
  k.table.requireProcess(FIRST).fds.close(Number(links[0]!.name))
  await checkCount(links.length - 1)
  rows.push("live count")
  k.rows.exit(k.child)
  expect(await fds.seek(4n, "end")).toBe(4n)
  rows.push(`zombie ${(await fds.stat()).size}`)
  k.rows.reap(k.child)
  await expect(fds.stat()).rejects.toMatchObject({ errno: Errno.ENOENT })
  expect(await dir.stat()).toMatchObject({ uid: 0, gid: 0, size: 0n })
  expect(await fds.seek(7n, "end")).toBe(7n)
  rows.push("reaped ENOENT root")
  const expected = await Bun.file(
    new URL("./fixtures/procfs-fd-stat.expected", import.meta.url),
  ).text()
  expect(rows.join("\n") + "\n").toBe(expected)
})

test("SEEK_END uses the current file size unless the driver supplies an origin", async () => {
  const { k, driver, links } = await heldLinks()
  const file = await k.engine.openPath(
    "/regular",
    { access: "readwrite", create: true },
    ROOT_CALLER,
  )
  cleanup.push(() => file.close())
  await file.write(encoder.encode("abcde"))
  expect(await file.seek(-2n, "end")).toBe(3n)
  expect(await file.seek(1n, "current")).toBe(4n)
  expect(await file.seek(2n, "start")).toBe(2n)
  await expect(file.seek(-6n, "end")).rejects.toMatchObject({ errno: Errno.EINVAL })
  const maxOffset = (1n << 63n) - 1n
  await expect(file.seek(maxOffset, "end")).rejects.toMatchObject({ errno: Errno.EOVERFLOW })
  expect(await file.seek(0n, "current")).toBe(2n)
  await file.truncate(8n)
  expect(await file.seek(3n, "end")).toBe(11n)
  // Links cannot be opened directly through the engine. Their size still comes from getattr.
  expect(driver.seekEnd?.(links[0]!.inode)).toBeUndefined()
  expect((await links[0]!.stat()).size).toBe(64n)
})

test("a zombie's fd directory is empty even mid-listing and fails ENOENT after reap", async () => {
  const { k, driver, fds, links } = await heldLinks()
  const live = await k.listOpen(fds)
  expect(live.entries[0]!.ino).toBe(links[0]!.inode)
  k.rows.exit(k.child)
  // Preview 1 supplies . and .. around the driver's entries.
  expect(linuxLinks[4]!.split(" ").slice(3)).toEqual([".", ".."])
  expect(await k.listOpen(fds)).toMatchObject({ entries: [], done: true })
  expect(await driver.readDirectory(ROOT_CALLER, fds.inode, live.nextCursor!, 1)).toMatchObject({
    entries: [],
    done: true,
  })
  k.rows.reap(k.child)
  await expect(k.listOpen(fds)).rejects.toMatchObject({ errno: Errno.ENOENT })
})

test("an open /proc file follows its pid across exec: a ranged read shows the new image", async () => {
  const k = await kernel()
  const file = await k.open(`/proc/${CHILD}/cmdline`)
  cleanup.push(() => file.close())
  const head = new Uint8Array(3)
  expect(await file.read(head, { offset: 0n })).toBe(3)
  expect(decoder.decode(head)).toBe("fir")
  // Until the owner commits the exec, the row names the predecessor's context.
  expect(await k.text(`/proc/${CHILD}/status`)).toContain("Name:\tfirst\n")
  k.rows.bindContext(k.child, SECOND)
  expect(await k.text(`/proc/${CHILD}/status`)).toContain("Name:\tsecond\n")
  const whole = new Uint8Array(64)
  const count = await file.read(whole, { offset: 0n })
  expect(decoder.decode(whole.subarray(0, count))).toBe("second\0--flag\0")
})

test("a row that changes while /proc renders it renders again from one capture", async () => {
  const k = await kernel()
  const source = new ProcfsSource(k.table)
  cleanup.push(() => source.clear())
  await source.setDirectory(ROOT, k.rows.directory)
  const contexts = k.table.getProcess.bind(k.table)
  let writes = 0
  // The owner commits an exec and stops the process while the first render reads the context.
  k.table.getProcess = (context) => {
    if (writes++ === 0) {
      k.rows.bindContext(k.child, SECOND)
      k.rows.setRunState(k.child, RunState.STOPPED)
    }
    return contexts(context)
  }
  const snapshot = source.getProcess(CHILD)!
  expect(writes).toBe(2)
  expect(decoder.decode(snapshot.comm)).toBe("second")
  expect(snapshot.state).toBe("T")
  expect(snapshot.image).toBe(BigInt(SECOND))
})

test("a row reaped while /proc renders it answers no process", async () => {
  const k = await kernel()
  const source = new ProcfsSource(k.table)
  cleanup.push(() => source.clear())
  await source.setDirectory(ROOT, k.rows.directory)
  k.rows.exit(k.child)
  const contexts = k.table.getProcess.bind(k.table)
  let reaped = false
  k.table.getProcess = (context) => {
    if (!reaped) {
      reaped = true
      k.rows.reap(k.child)
    }
    return contexts(context)
  }
  expect(source.getProcess(CHILD)).toBeUndefined()
  expect(source.listPids()).toEqual([ROOT])
})

test("a zombie keeps its name and ids after its context exits, as Linux keeps comm until reap", async () => {
  const k = await kernel()
  await k.table.exitProcess(FIRST)
  k.rows.exit(k.child)
  const zombie = await k.text(`/proc/${CHILD}/status`)
  expect(stateLine(zombie)).toBe("Z (zombie)")
  expect(zombie).toContain("Name:\tfirst\n")
  expect(zombie).toContain("Uid:\t1000\t1000\t1000\t1000\n")
  k.rows.reap(k.child)
  expect(await k.errno({ type: "stat", path: `/proc/${CHILD}` })).toBe(Errno.ENOENT)
})

test("a reaped zombie's kept name goes with the next exit, so fork and exit cycles keep no more", async () => {
  const k = await kernel()
  const left = new Map<number, ProcIdentity>()
  const source = new ProcfsSource(k.table, left)
  cleanup.push(() => source.clear())
  await source.setDirectory(ROOT, k.rows.directory)
  await k.table.exitProcess(FIRST)
  k.rows.exit(k.child)
  expect(left.has(FIRST)).toBe(true)
  k.rows.reap(k.child)
  // The fixture directory holds 8 rows and the root and first child take two.
  for (let cycle = 0; cycle < 6; cycle++) {
    const context = 100 + cycle
    k.table.createProcess({
      context,
      caller: { ...CALLER, contextKey: context },
      image: requestedImage("/bin/true", ["true"]),
    })
    const child = k.rows.add(200 + cycle, context)
    await k.table.exitProcess(context)
    k.rows.exit(child)
    expect(decoder.decode(source.getProcess(200 + cycle)!.comm)).toBe("true")
    k.rows.reap(child)
    // Only the context that just left is kept; every earlier one went when no row named it.
    expect(Array.from(left.keys())).toEqual([context])
  }
})

/** The shell started at boot. */
const SH_STARTED_MS = 0

/** Reserve a subshell through the owner and the kernel's authority lane. */
async function ownerForkReserve() {
  const lanes = await createKernelEnv()
  cleanup.push(() => lanes.dispose())
  const table = lanes.processTable
  const sh = 40
  const sleep = 41
  const context = (key: number, argv: readonly string[], started?: number) =>
    table.createProcess({
      context: key,
      caller: { ...CALLER, contextKey: key },
      image: requestedImage(`/bin/${argv[0]}`, argv),
      ...(started === undefined ? {} : { started }),
    })
  context(sh, ["sh"], SH_STARTED_MS)
  context(sleep, ["sleep", "30"])
  const { laneId } = lanes.attachGuest({ ...CALLER, contextKey: sh })
  const env = makeS2a2OwnerEnv({ contextKey: sh, vfsLaneId: laneId })
  // The owner binds a root's row to its image's context at registration.
  controlStore(directoryState(env.image.handle).context, 0, sh)
  const left = new Map<number, ProcIdentity>()
  const source = new ProcfsSource(table, left)
  cleanup.push(() => source.clear())
  await source.setDirectory(env.root.pid, env.root.directory)
  const launched: OwnerLaunchPayload[] = []
  /** A context that runs and exits, so `/proc` drops every kept identity no row names. */
  const exitAnother = async (key: number) => {
    context(key, ["true"])
    await table.exitProcess(key)
  }
  const host: OwnerForkHost = {
    kernel: (await lanes.attachAuthority()).kernel,
    // An unrelated exit sweeps identities after child retirement but before row publication.
    async resumeForkContext(_image, target) {
      if (target.kind === "parent") await exitAnother(44)
    },
    launch: (payload) => launched.push(payload),
    report(error) {
      throw error
    },
    fault(error): never {
      throw error
    },
  }
  const fork = await serveForkReserve(env.image, host)
  expect(fork).toBeGreaterThan(0)
  const child = Number(env.image.forkReservation!.childContextKey)
  expect(source.getProcess(fork)).toBeUndefined()
  return { table, env, sh, sleep, left, source, fork, child, exitAnother, launched, host }
}

for (const end of ["cancel", "retire"] as const) {
  test(`a fork reservation releases its kept identity after ${end}`, async () => {
    const { table, env, left, source, fork, child, exitAnother, launched, host } =
      await ownerForkReserve()
    if (end === "cancel") {
      expect(await serveForkCancel(env.image, fork, host)).toBe(0)
    } else {
      env.image.retired = true
      expect(await retireForkReservation(env.image, host)).toBe(true)
    }
    expect(table.getProcess(child)).toBeUndefined()
    expect(source.getProcess(fork)).toBeUndefined()
    expect(launched).toHaveLength(0)
    // Retirement ran while the row was still reserved. The next sweep sees it released.
    expect(left.has(child)).toBe(true)
    await exitAnother(45)
    expect(left.has(child)).toBe(false)
  })
}

test("a live thread row cannot retain a departed context's identity", async () => {
  const k = await kernel()
  const thread = k.rows.thread(k.child, CHILD + 2)
  k.rows.bindContext(thread, SECOND)
  const left = new Map<number, ProcIdentity>()
  const source = new ProcfsSource(k.table, left)
  cleanup.push(() => source.clear())
  await source.setDirectory(ROOT, k.rows.directory)
  await k.table.exitProcess(SECOND)
  expect(left.has(SECOND)).toBe(false)
})

/** The subshell in `sh -c '(exit 3) & exec sleep 30'` exits without exec. */
async function ownerForkExit() {
  const { table, env, sh, sleep, left, source, fork, child, exitAnother, launched, host } =
    await ownerForkReserve()
  const record = table.requireProcess(child)
  table.setCaller(child, { ...CALLER, uid: 123, gid: 456 })
  expect(record.started).toBeGreaterThan(SH_STARTED_MS)
  expect(await serveForkExit(env.image, fork, ProcessExitKind.EXITED, 3, host, { id: 1 })).toBe(
    fork,
  )
  const [exited] = launched
  if (exited?.kind !== "preset-outcome") throw new Error("FORK_EXIT launched no preset outcome")
  releaseDirectoryStampUnit(exited.stamp)
  const name = (pid: number) => decoder.decode(source.getProcess(pid)?.comm)
  expect(source.getProcess(fork)?.state).toBe("Z")
  expect(name(fork)).toBe("sh")
  expect(source.getProcess(fork)).toMatchObject({
    started: record.started,
    uid: 123,
    gid: 456,
    image: BigInt(child),
    fds: [],
  })
  expect(source.getProcess(env.root.pid)?.uid).toBe(CALLER.uid)
  return {
    table,
    env,
    sh,
    sleep,
    left,
    source,
    fork,
    child,
    zombie: exited.handle,
    name,
    exitAnother,
  }
}

test("the owner's FORK_EXIT zombie keeps its image's name past the parent's exec, and drops it once reaped", async () => {
  const { table, env, sh, sleep, left, source, fork, child, zombie, name } = await ownerForkExit()
  // The shell execs `sleep`, which never waits: its old context can leave independently.
  controlStore(directoryState(env.image.handle).context, 0, sleep)
  await table.exitProcess(sh)
  expect(name(env.root.pid)).toBe("sleep")
  expect(name(fork)).toBe("sh")
  expect(source.getProcess(fork)?.uid).toBe(123)
  expect(Array.from(left.keys())).toEqual([child])
  // Once the zombie is reaped, the next context exit drops the name only it kept.
  confirmDirectoryProcess(zombie)
  collectDirectoryProcess(zombie)
  expect(source.getProcess(fork)).toBeUndefined()
  await table.exitProcess(sleep)
  expect(Array.from(left.keys())).toEqual([sleep])
})

test("a FORK_EXIT zombie whose parent exits stays listed with its name until the orphan sweep collects it", async () => {
  const { table, env, sh, left, source, fork, zombie, name, exitAnother } = await ownerForkExit()
  // The page confirms the zombie's preset exit; the shell exits without waiting for it.
  confirmDirectoryProcess(zombie)
  claimOutcome(directoryState(env.image.handle).signals.outcome, {
    kind: ProcessExitKind.EXITED,
    code: 0,
  })
  await table.exitProcess(sh)
  expect(name(fork)).toBe("sh")
  expect(source.getProcess(fork)?.ppid).toBe(env.root.pid)
  // Confirming the parent's exit retires its confirmed orphans, the zombie with them.
  confirmDirectoryProcess(env.image.handle)
  expect(source.getProcess(fork)).toBeUndefined()
  expect(source.listPids()).not.toContain(fork)
  // The shell's own exited row still names its context until the page collects it.
  await exitAnother(42)
  expect(left.has(sh)).toBe(true)
  collectDirectoryProcess(env.image.handle)
  await exitAnother(43)
  expect(left.has(sh)).toBe(false)
})

// Each open `/proc` file keeps one render, like Linux's `seq_file`: the read at offset 0 renders,
// later reads serve that copy, and a seek to 0 renders again. Unlike Linux, a ranged read at any
// other offset serves the kept copy too instead of rendering again.

/** Read `file` one byte per call from its cursor, the way a shell's `read` builtin does. */
async function readByteAtATime(
  file: { read(into: Uint8Array): Promise<number> },
  onByte: (count: number) => void = () => {},
): Promise<string> {
  const bytes: number[] = []
  const one = new Uint8Array(1)
  while ((await file.read(one)) === 1) {
    bytes.push(one[0]!)
    onByte(bytes.length)
  }
  return decoder.decode(new Uint8Array(bytes))
}

test("a byte-at-a-time reader sees one render while the process execs and stops", async () => {
  const k = await kernel()
  const before = await k.text(`/proc/${CHILD}/status`)
  const file = await k.open(`/proc/${CHILD}/status`)
  cleanup.push(() => file.close())
  const read = await readByteAtATime(file, (count) => {
    if (count !== 3) return
    k.rows.bindContext(k.child, SECOND)
    k.rows.setRunState(k.child, RunState.STOPPED)
  })
  expect(read).toBe(before)
  expect(stateLine(read)).toBe("R (running)")
  expect(stateLine(await k.text(`/proc/${CHILD}/status`))).toBe("T (stopped)")
})

test("a framed read serves the same render one chunk at a time", async () => {
  const k = await kernel()
  const before = await k.text(`/proc/${CHILD}/status`)
  const file = await k.open(`/proc/${CHILD}/status`)
  cleanup.push(() => file.close())
  const chunks: Uint8Array[] = []
  await file.readFramed(4096, 1, async (chunk) => {
    chunks.push(chunk.slice())
    if (chunks.length === 3) k.rows.setRunState(k.child, RunState.STOPPED)
    return true
  })
  expect(decoder.decode(new Uint8Array(chunks.flatMap((chunk) => Array.from(chunk))))).toBe(before)
})

test("a pread at 0 during a framed read renders again without splicing the framed read", async () => {
  const k = await kernel()
  const before = await k.text(`/proc/${CHILD}/status`)
  const file = await k.open(`/proc/${CHILD}/status`)
  cleanup.push(() => file.close())
  const chunks: Uint8Array[] = []
  let reread = ""
  await file.readFramed(4096, 1, async (chunk) => {
    chunks.push(chunk.slice())
    if (chunks.length !== 3) return true
    k.rows.bindContext(k.child, SECOND)
    const into = new Uint8Array(4096)
    reread = decoder.decode(into.subarray(0, await file.read(into, { offset: 0n })))
    return true
  })
  expect(decoder.decode(new Uint8Array(chunks.flatMap((chunk) => Array.from(chunk))))).toBe(before)
  expect(reread).toContain("Name:\tsecond\n")
})

/**
 * `fork()`'s kernel step: `parent` forks a child whose context and task are both `child`, and
 * `exit` ends it as a fork child that exits without exec.
 */
function forkChild(table: FsContextTable, parent: number, child: number) {
  const { incarnation } = table.getProcess(parent)!
  const fork = table.enterForkChild(parent, incarnation, child, child, 0)
  return {
    context: table.getProcess(fork.childContext)!,
    exit: () => table.exitForkChild(fork.childContextKey, ForkExitMode.EXIT),
  }
}

test("a duplicated and a forked descriptor continue the same render", async () => {
  const k = await kernel()
  const before = await k.text(`/proc/${CHILD}/status`)
  const file = await k.open(`/proc/${CHILD}/status`)
  const ofd = new CanonicalOfd({ kind: OfdResourceKind.VFS, file })
  const fd = k.table.getProcess(ROOT)!.fds.install(ofd)
  const forked = forkChild(k.table, ROOT, 50)
  const dup = await file.duplicate()
  cleanup.push(async () => {
    await dup.close()
    await forked.exit()
  })
  const head = new Uint8Array(4)
  expect(await file.read(head)).toBe(4)
  k.rows.bindContext(k.child, SECOND)
  k.rows.setRunState(k.child, RunState.STOPPED)
  const middle = new Uint8Array(6)
  expect(await dup.read(middle)).toBe(6)
  const child = forked.context.fds.get(fd)!.ofd.resource
  if (child.kind !== OfdResourceKind.VFS) throw new Error("expected a file description")
  const rest = await readByteAtATime(child.file)
  expect(decoder.decode(head) + decoder.decode(middle) + rest).toBe(before)
})

test("the render outlives a closed duplicate: the other descriptor finishes it", async () => {
  const k = await kernel()
  const before = await k.text(`/proc/${CHILD}/status`)
  const file = await k.open(`/proc/${CHILD}/status`)
  const dup = await file.duplicate()
  cleanup.push(() => dup.close())
  const head = new Uint8Array(4)
  expect(await file.read(head)).toBe(4)
  await file.close()
  k.rows.bindContext(k.child, SECOND)
  k.rows.setRunState(k.child, RunState.STOPPED)
  expect(decoder.decode(head) + (await readByteAtATime(dup))).toBe(before)
})

test("the render outlives a forked child that exits: the parent finishes it", async () => {
  const k = await kernel()
  const before = await k.text(`/proc/${CHILD}/status`)
  const file = await k.open(`/proc/${CHILD}/status`)
  const ofd = new CanonicalOfd({ kind: OfdResourceKind.VFS, file })
  const fd = k.table.getProcess(ROOT)!.fds.install(ofd)
  const forked = forkChild(k.table, ROOT, 50)
  const child = forked.context.fds.get(fd)!.ofd.resource
  if (child.kind !== OfdResourceKind.VFS) throw new Error("expected a file description")
  const head = new Uint8Array(4)
  expect(await child.file.read(head)).toBe(4)
  await forked.exit()
  k.rows.bindContext(k.child, SECOND)
  k.rows.setRunState(k.child, RunState.STOPPED)
  expect(decoder.decode(head) + (await readByteAtATime(file))).toBe(before)
})

test("a seek to 0 or a ranged read at 0 renders again; other ranged reads serve the copy", async () => {
  const k = await kernel()
  const file = await k.open(`/proc/${CHILD}/status`)
  cleanup.push(() => file.close())
  const whole = async (offset: bigint) => {
    const into = new Uint8Array(4096)
    return decoder.decode(into.subarray(0, await file.read(into, { offset })))
  }
  const first = await readByteAtATime(file)
  expect(stateLine(first)).toBe("R (running)")
  k.rows.setRunState(k.child, RunState.STOPPED)
  // A ranged read past 0 serves the copy the description already holds.
  expect(await whole(1n)).toBe(first.slice(1))
  await file.seek(0n, "start")
  const second = await readByteAtATime(file)
  expect(stateLine(second)).toBe("T (stopped)")
  k.rows.setRunState(k.child, RunState.RUNNING)
  expect(stateLine(await whole(0n))).toBe("R (running)")
})

test("a reaped process's open file finishes its render, and a new render fails ESRCH", async () => {
  const k = await kernel()
  const before = await k.text(`/proc/${CHILD}/status`)
  const file = await k.open(`/proc/${CHILD}/status`)
  cleanup.push(() => file.close())
  const head = new Uint8Array(5)
  expect(await file.read(head)).toBe(5)
  k.rows.exit(k.child)
  k.rows.reap(k.child)
  // Linux's seq_read hands out what it already rendered; only a new render asks the process.
  expect(decoder.decode(head) + (await readByteAtATime(file))).toBe(before)
  await file.seek(0n, "start")
  await expect(file.read(new Uint8Array(8))).rejects.toMatchObject({ errno: Errno.ESRCH })
})

test("a root dropped while the row reader first loads stays dropped", async () => {
  const k = await kernel()
  const source = new ProcfsSource(k.table)
  cleanup.push(() => source.clear())
  const mapped = source.setDirectory(ROOT, k.rows.directory)
  await source.setDirectory(ROOT, null)
  await mapped
  expect(source.listPids()).toEqual([])
  expect(source.getProcess(CHILD)).toBeUndefined()
})

test("an open cmdline reads empty once its process is a zombie", async () => {
  const k = await kernel()
  const file = await k.open(`/proc/${CHILD}/cmdline`)
  cleanup.push(() => file.close())
  expect(await file.read(new Uint8Array(64), { offset: 0n })).toBeGreaterThan(0)
  k.rows.exit(k.child)
  expect(await file.read(new Uint8Array(64), { offset: 0n })).toBe(0)
})

test("listing a pid directory after its process is reaped fails ENOENT, as Linux's readdir does", async () => {
  const k = await kernel()
  const directory = await k.engine.openPath(
    encodeBytePath(`/proc/${CHILD}`),
    { access: "read", directory: true },
    ROOT_CALLER,
  )
  cleanup.push(() => directory.close())
  expect((await k.listOpen(directory)).entries.length).toBe(1)
  k.rows.exit(k.child)
  k.rows.reap(k.child)
  await expect(k.listOpen(directory)).rejects.toMatchObject({ errno: Errno.ENOENT })
})

test("a /proc file reports size 0, and SEEK_END follows Linux per file", async () => {
  const k = await kernel()
  const status = await k.open(`/proc/${CHILD}/status`)
  cleanup.push(() => status.close())
  expect((await status.stat()).size).toBe(0n)
  // `status` is a `seq_file` on Linux, whose `seq_lseek` refuses SEEK_END.
  await expect(status.seek(3n, "end")).rejects.toMatchObject({ errno: Errno.EINVAL })
  // Reads still return the whole render: its size never bounds them.
  expect(await readByteAtATime(status)).toBe(await k.text(`/proc/${CHILD}/status`))
  // `cmdline` uses `generic_file_llseek`, which seeks from its size of 0.
  const cmdline = await k.open(`/proc/${CHILD}/cmdline`)
  cleanup.push(() => cmdline.close())
  expect((await cmdline.stat()).size).toBe(0n)
  expect(await cmdline.seek(3n, "end")).toBe(3n)
})

test("a whole-file read of a size-0 /proc file returns the render, bounded by its own length", async () => {
  const k = await kernel()
  const whole = await k.text(`/proc/${CHILD}/status`)
  expect(whole).toStartWith("Name:\tfirst\n")
  // The page's whole-file read reads to end of file, up to its limit and no further.
  const bytes = encoder.encode(whole).byteLength
  const hostRead = (maxBytes: number) =>
    k.errno({ type: "readFile", path: `/proc/${CHILD}/status`, maxBytes })
  expect(await hostRead(bytes)).toBeUndefined()
  expect(await hostRead(bytes - 1)).toBe(Errno.ERANGE)
  const proc = await k.engine.openRoot(`/proc/${CHILD}`, {}, ROOT_CALLER)
  cleanup.push(() => proc.close())
  expect(decoder.decode((await proc.readFile("status")).bytes)).toBe(whole)
  const exact = await proc.readFile("status", { maxBytes: bytes })
  expect(decoder.decode(exact.bytes)).toBe(whole)
  await expect(proc.readFile("status", { maxBytes: bytes - 1 })).rejects.toMatchObject({
    errno: Errno.ERANGE,
  })
  const stream = await k.engine.openFusedReadStream(
    encodeBytePath(`/proc/${CHILD}/cmdline`),
    4096,
    ROOT_CALLER,
  )
  cleanup.push(() => stream.close())
  const into = new Uint8Array(64)
  expect(decoder.decode(into.subarray(0, await stream.readChunk(into, 0n)))).toBe("first\0--flag\0")
  await expect(
    k.engine.openFusedReadStream(encodeBytePath(`/proc/${CHILD}/status`), 4, ROOT_CALLER),
  ).rejects.toMatchObject({ errno: Errno.ERANGE })
})

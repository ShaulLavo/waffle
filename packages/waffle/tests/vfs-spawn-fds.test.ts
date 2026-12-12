import { FD_FLAG_CLOEXEC } from "../vfs/fcntl-fd-flags.js"
import { RIGHT_FD_READ, RIGHT_PATH_OPEN } from "../core/rights.js"
import { afterEach, expect, test } from "bun:test"
import { encodeBytePath } from "../vfs/bytes.js"
import { Errno } from "../vfs/errno.js"
import type { VfsOpenFile } from "../vfs/ofd.js"
import {
  CanonicalOfd,
  FD_RIGHT_READ,
  FD_RIGHT_STAT,
  MAX_OPEN_FDS_PER_PROCESS,
} from "../vfs/kernel/ofd.js"
import { LaneKernel } from "../proc/owner/kernel-lane.js"
import { CMDLINE_RECORD_BYTES, COMM_BYTES, requestedImage } from "../vfs/kernel/image-record.js"
import { ProcessErrno } from "../core/control/errors.js"
import {
  AuthorityOpcode,
  LaneState,
  LANE_TOTAL_BYTES,
  MAX_ADMITTED_LANES,
  MAX_SPAWN_FDS,
  VfsOpcode,
  WORD_OWNER_EPOCH,
  WORD_STATE,
} from "../vfs/transport/lane-layout.js"
import { ROOT_CALLER, type CallerContext } from "../vfs/types.js"
import { procRows } from "./fixtures/proc-rows.js"
import type { Entry, KernelWorkerResponse } from "../vfs/worker/protocol.js"
import { procfsKernelHost, type KernelRequestBody } from "./helpers/procfs-kernel.js"

const PARENT = 10
const CHILD = 11
const CALLER: CallerContext = {
  uid: 1000,
  gid: 1000,
  groups: [27, 44],
  contextKey: PARENT,
  umask: 0o022,
}
const cleanup: (() => unknown)[] = []

afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

async function kernel() {
  const { host, call, table, engine } = await procfsKernelHost(cleanup)
  table.createProcess({ context: PARENT, caller: CALLER })
  // `/proc` lists the processes the owner's rows hold; the parent's row is the root's.
  const rows = procRows(PARENT, PARENT)
  const mapped = await call({
    type: "setProcessDirectory",
    root: PARENT,
    directory: rows.directory,
  })
  expect(mapped.ok).toBe(true)
  const open = async (path: string, rights?: bigint): Promise<number> => {
    const file = await engine.openPath(
      encodeBytePath(path),
      { access: "readwrite", create: true, mode: 0o644 },
      ROOT_CALLER,
    )
    const ofd = new CanonicalOfd({ kind: "vfs", file }, { label: path })
    return table.requireProcess(PARENT).fds.install(ofd, rights === undefined ? {} : { rights })
  }
  return { host, table, engine, call, open, rows }
}

function errno(response: KernelWorkerResponse): number | undefined {
  return response.ok ? undefined : response.errno
}

function lane(laneId: number) {
  const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
  const channel = new MessageChannel()
  cleanup.push(() => channel.port2.close())
  return { laneId, sab, doorbellPort: channel.port1 }
}

function laneReleased(sab: SharedArrayBuffer): boolean {
  return Atomics.load(new Int32Array(sab, 0, 64), WORD_STATE) === LaneState.OWNER_LOST
}

async function procNames(
  call: (body: KernelRequestBody) => Promise<KernelWorkerResponse>,
): Promise<string[]> {
  const listed = await call({ type: "lookup", path: "/proc" })
  if (!listed.ok) throw new Error(listed.message)
  const directory = listed.result as Entry | undefined
  if (directory?.kind !== "dir") throw new Error("Expected /proc directory")
  return Array.from(directory.children.keys())
}

async function populate(k: Awaited<ReturnType<typeof kernel>>) {
  const attached = await k.call({
    type: "attachSpawnedLane",
    ...lane(45),
    context: CHILD,
    mode: "adopt",
    sourceContext: PARENT,
    parentCaller: CALLER,
  })
  expect(attached.ok).toBe(true)
  expect((await k.call({ type: "populateExec", context: CHILD })).ok).toBe(true)
}

test("exec reserves a pending record and clones listed fds only at populate", async () => {
  const k = await kernel()
  const first = await k.open("/a")
  const second = await k.open("/b")
  const response = await k.call({
    type: "reserveExec",
    sourceContext: PARENT,
    childContext: CHILD,
    fds: [second, first],
  })
  expect(response).toMatchObject({ ok: true, result: [0, 1] })
  const parent = k.table.requireProcess(PARENT)
  const child = k.table.requireProcess(CHILD)
  expect(child.pendingPort).toBe(0)
  expect(child.fds.listEntries()).toHaveLength(0)
  expect(parent.fds.require(first).ofd.refCount).toBe(1)
  await populate(k)
  expect(child.fds.require(0).ofd).toBe(parent.fds.require(second).ofd)
  expect(child.fds.require(1).ofd).toBe(parent.fds.require(first).ofd)
  expect(parent.fds.require(first).ofd.refCount).toBe(2)
  expect(child.staged).toBe(true)
  expect(child.pendingPort).toBeUndefined()
  // A page-port clone is an exec successor: it keeps its source's task, here none.
  expect(child.taskPid).toBe(parent.taskPid)
  expect(child.caller).toEqual({ ...CALLER, contextKey: CHILD })
  expect(child.caller.groups).not.toBe(parent.caller.groups)
})

test("exact exec compacts the live preopen, preserves its grant and consumes the reservation once", async () => {
  const k = await kernel()
  const parent = k.table.requireProcess(PARENT)
  const file = await k.open("/survivor")
  parent.fds.dup2(file, 3)
  parent.fds.dup2(file, 4)
  const root = await k.engine.openPath(
    encodeBytePath("/"),
    { access: "read", directory: true },
    ROOT_CALLER,
  )
  const grant = { base: RIGHT_PATH_OPEN, inheriting: RIGHT_FD_READ, preopen: "/" }
  parent.fds.installAt(5, new CanonicalOfd({ kind: "vfs", file: root }), { grant })
  const reserved = await k.call({
    type: "reserveExec",
    sourceContext: PARENT,
    childContext: CHILD,
    fds: [],
    streams: [],
  })
  expect(reserved.ok).toBe(true)
  parent.fds.setFdFlags(3, FD_FLAG_CLOEXEC)
  await populate(k)
  const child = k.table.requireProcess(CHILD)
  expect(child.fds.require(3).grant).toEqual(grant)
  expect(child.fds.require(4).ofd).toBe(parent.fds.require(file).ofd)
  expect(child.fds.get(5)).toBeUndefined()
  expect(errno(await k.call({ type: "populateExec", context: CHILD }))).toBe(Errno.ESRCH)
})

test("exec copies the kernel entry's rights and ignores any rights the request names", async () => {
  const k = await kernel()
  const fd = await k.open("/narrow", FD_RIGHT_READ | FD_RIGHT_STAT)
  const widened = {
    type: "reserveExec",
    sourceContext: PARENT,
    childContext: CHILD,
    fds: [fd],
    rights: [-1n],
  }
  expect((await k.call(widened as KernelRequestBody)).ok).toBe(true)
  await populate(k)
  expect(k.table.requireProcess(CHILD).fds.require(0).rights).toBe(FD_RIGHT_READ | FD_RIGHT_STAT)
})

test("a refused exec reservation retains nothing and leaves no record, not even a tombstone", async () => {
  const k = await kernel()
  const fd = await k.open("/kept")
  const ofd = k.table.requireProcess(PARENT).fds.require(fd).ofd
  const pipeEndOfd = new CanonicalOfd({ kind: "pipe-end", endpointId: 1, direction: "write" })
  const pipeEndFd = k.table.requireProcess(PARENT).fds.install(pipeEndOfd)
  const tooMany = Array.from({ length: MAX_OPEN_FDS_PER_PROCESS + 1 }, () => fd)
  const refusals: [readonly number[], number][] = [
    [[fd, 99], Errno.EBADF],
    [[fd, pipeEndFd], Errno.EBADF],
    [tooMany, Errno.EMFILE],
  ]
  for (const [fds, expected] of refusals) {
    const response = await k.call({
      type: "reserveExec",
      sourceContext: PARENT,
      childContext: CHILD,
      fds,
    })
    expect(errno(response)).toBe(expected)
    expect(ofd.refCount).toBe(1)
    expect(pipeEndOfd.refCount).toBe(1)
    expect(k.table.getProcess(CHILD)).toBeUndefined()
  }
  // No tombstone: a create-mode attach for the same pid still succeeds.
  const attach = await k.call({
    type: "attachSpawnedLane",
    ...lane(40),
    context: CHILD,
    mode: "create",
    sourceContext: PARENT,
    parentCaller: CALLER,
  })
  expect(attach.ok).toBe(true)
})

test("exec reservation refuses a pid in use and a parent that already exited", async () => {
  const k = await kernel()
  const fd = await k.open("/f")
  k.table.createProcess({ context: CHILD })
  expect(
    errno(
      await k.call({ type: "reserveExec", sourceContext: PARENT, childContext: CHILD, fds: [fd] }),
    ),
  ).toBe(Errno.EEXIST)
  expect(k.table.requireProcess(PARENT).fds.require(fd).ofd.refCount).toBe(1)
  await k.call({ type: "exitProcess", context: PARENT })
  expect(
    errno(
      await k.call({ type: "reserveExec", sourceContext: PARENT, childContext: 12, fds: [fd] }),
    ),
  ).toBe(Errno.ESRCH)
  expect(k.table.getProcess(12)).toBeUndefined()
})

test("a committed clone outlives its source's exit and shares its offset", async () => {
  const k = await kernel()
  const fd = await k.open("/kept")
  expect(
    (await k.call({ type: "reserveExec", sourceContext: PARENT, childContext: CHILD, fds: [fd] }))
      .ok,
  ).toBe(true)
  await populate(k)
  const source = k.table.requireProcess(PARENT).fds.require(fd).ofd
  if (source.resource.kind !== "vfs") throw new Error("expected a file")
  await source.resource.file.write(new TextEncoder().encode("still here"))
  const ofd = k.table.requireProcess(CHILD).fds.require(0).ofd
  await k.call({ type: "exitProcess", context: PARENT })
  expect(ofd.isClosed).toBe(false)
  expect(ofd.refCount).toBe(1)
  if (ofd.resource.kind !== "vfs") throw new Error("expected a file")
  expect(await ofd.resource.file.seek(0n, "current")).toBe(10n)
  const bytes = new Uint8Array(10)
  await ofd.resource.file.read(bytes, { offset: 0n })
  expect(new TextDecoder().decode(bytes)).toBe("still here")
})

test("adopt attaches a lane to a pending record, keeps its caller and exit releases the lane", async () => {
  const k = await kernel()
  const fd = await k.open("/f")
  await k.call({ type: "reserveExec", sourceContext: PARENT, childContext: CHILD, fds: [fd] })
  const stranger: CallerContext = { uid: 1, gid: 1, groups: [], contextKey: PARENT, umask: 0 }
  const attached = lane(41)
  const attach = await k.call({
    type: "attachSpawnedLane",
    ...attached,
    context: CHILD,
    mode: "adopt",
    sourceContext: PARENT,
    parentCaller: stranger,
  })
  expect(attach.ok).toBe(true)
  const child = k.table.requireProcess(CHILD)
  expect(child.pendingPort).toBeUndefined()
  expect(child.caller).toEqual({ ...CALLER, contextKey: CHILD })
  expect(laneReleased(attached.sab)).toBe(false)
  // The rollback of a staged exec is this exit: it releases the lane registration too.
  await k.call({ type: "exitProcess", context: CHILD })
  expect(laneReleased(attached.sab)).toBe(true)
})

test("adopt refuses a missing or exited record and releases the lane registration", async () => {
  const k = await kernel()
  const fd = await k.open("/f")
  const missing = lane(42)
  const refused = await k.call({
    type: "attachSpawnedLane",
    ...missing,
    context: CHILD,
    mode: "adopt",
    sourceContext: PARENT,
    parentCaller: CALLER,
  })
  expect(errno(refused)).toBe(Errno.ESRCH)
  expect(laneReleased(missing.sab)).toBe(true)
  await k.call({ type: "reserveExec", sourceContext: PARENT, childContext: CHILD, fds: [fd] })
  await k.call({ type: "exitProcess", context: CHILD })
  const exited = lane(43)
  const late = await k.call({
    type: "attachSpawnedLane",
    ...exited,
    context: CHILD,
    mode: "adopt",
    sourceContext: PARENT,
    parentCaller: CALLER,
  })
  expect(errno(late)).toBe(Errno.ESRCH)
  expect(laneReleased(exited.sab)).toBe(true)
})

test("create keeps the parent's exact caller after the parent exits and refuses a tombstone", async () => {
  const k = await kernel()
  await k.call({ type: "exitProcess", context: PARENT })
  const first = await k.call({
    type: "attachSpawnedLane",
    ...lane(44),
    context: CHILD,
    mode: "create",
    sourceContext: PARENT,
    parentCaller: CALLER,
  })
  expect(first.ok).toBe(true)
  const child = k.table.requireProcess(CHILD)
  expect(child.caller).toEqual({
    uid: 1000,
    gid: 1000,
    groups: [27, 44],
    contextKey: CHILD,
    umask: 0o022,
  })
  expect(child.staged).toBe(true)
  expect(child.pendingPort).toBeUndefined()
  await k.call({ type: "exitProcess", context: CHILD })
  const late = lane(45)
  const revived = await k.call({
    type: "attachSpawnedLane",
    ...late,
    context: CHILD,
    mode: "create",
    sourceContext: PARENT,
    parentCaller: CALLER,
  })
  expect(errno(revived)).toBe(Errno.EEXIST)
  expect(laneReleased(late.sab)).toBe(true)
  expect(k.table.getProcess(CHILD)).toBeUndefined()
})

test("a pid retired before any record existed refuses a late create attach and a clone", async () => {
  const k = await kernel()
  // The successor's cleanup reaches the kernel before its create-mode attach does.
  expect((await k.call({ type: "exitProcess", context: CHILD })).ok).toBe(true)
  const late = lane(46)
  const attached = await k.call({
    type: "attachSpawnedLane",
    ...late,
    context: CHILD,
    mode: "create",
    sourceContext: PARENT,
    parentCaller: CALLER,
  })
  expect(errno(attached)).toBe(Errno.EEXIST)
  expect(laneReleased(late.sab)).toBe(true)
  const fd = await k.open("/retired")
  const cloned = await k.call({
    type: "reserveExec",
    sourceContext: PARENT,
    childContext: CHILD,
    fds: [fd],
  })
  expect(errno(cloned)).toBe(Errno.EEXIST)
  expect(k.table.getProcess(CHILD)).toBeUndefined()
  expect(k.table.requireProcess(PARENT).fds.require(fd).ofd.refCount).toBe(1)
  expect(Reflect.get(k.host, "supervisor").lanes.size).toBe(0)
})

test("procfs lists a spawned child only once the owner publishes its row", async () => {
  const k = await kernel()
  const fd = await k.open("/f")
  const pid = String(CHILD)
  const hidden = async () => {
    expect(await procNames(k.call)).not.toContain(pid)
    expect(errno(await k.call({ type: "stat", path: `/proc/${pid}` }))).toBe(Errno.ENOENT)
    expect(errno(await k.call({ type: "readlink", path: `/proc/${pid}/exe` }))).toBe(Errno.ENOENT)
  }
  // `/proc` names a context by its task; the clone runs for task `CHILD`.
  const task = { taskPid: CHILD }
  const image = requestedImage("/bin/child", ["child", "-x"])
  // A spawn names its child's task over the owner's authority lane.
  const auth = await authorityLane(k)
  await auth.owner.spawnFds(PARENT, CHILD, [fd], task, undefined, undefined, image)
  await hidden()
  await k.call({
    type: "attachSpawnedLane",
    ...lane(46),
    context: CHILD,
    mode: "adopt",
    sourceContext: PARENT,
    parentCaller: CALLER,
  })
  await hidden()
  expect((await k.call({ type: "publishProcess", context: CHILD })).ok).toBe(true)
  await hidden()
  // The owner's commit turn publishes the child's row, bound to its context.
  k.rows.add(CHILD, CHILD)
  expect(await procNames(k.call)).toContain(pid)
  expect((await k.call({ type: "stat", path: `/proc/${pid}` })).ok).toBe(true)
  // Until the page resolves the image there is no file to name.
  expect(errno(await k.call({ type: "readlink", path: `/proc/${pid}/exe` }))).toBe(Errno.ENOENT)
  const argv = ["child", "-x"]
  await k.call({ type: "publishImage", context: CHILD, argv, exePath: "/bin/child" })
  expect(await k.call({ type: "readlink", path: `/proc/${pid}/exe` })).toMatchObject({ ok: true })
})

test("/proc shows a spawn's requested image until the page publishes the resolved one", async () => {
  const k = await kernel()
  const pid = String(CHILD)
  // A name longer than `comm` holds and an argv longer than the cmdline record.
  const executable = "/usr/bin/a-program-with-a-long-name"
  const argv = ["a-program-with-a-long-name", "x".repeat(CMDLINE_RECORD_BYTES)]
  const task = { taskPid: CHILD }
  const image = requestedImage(executable, argv)
  // A spawn names its child's task over the owner's authority lane.
  const auth = await authorityLane(k)
  await auth.owner.spawnFds(PARENT, CHILD, [], task, undefined, undefined, image)
  await k.call({
    type: "attachSpawnedLane",
    ...lane(47),
    context: CHILD,
    mode: "adopt",
    sourceContext: PARENT,
    parentCaller: CALLER,
  })
  await k.call({ type: "publishProcess", context: CHILD })
  k.rows.add(CHILD, CHILD)
  const read = async (name: string) => {
    const response = await k.call({ type: "readFile", path: `/proc/${pid}/${name}` })
    if (!response.ok) throw new Error(response.message)
    return response.result as Uint8Array
  }
  const cmdline = await read("cmdline")
  // The record keeps at least 4,096 bytes of argv, the approved floor.
  expect(cmdline.byteLength).toBe(4096)
  expect(new TextDecoder().decode(cmdline.subarray(0, argv[0]!.length + 1))).toBe(`${argv[0]}\0`)
  expect(new TextDecoder().decode(await read("status"))).toContain("Name:\ta-program-with-\n")
  expect(errno(await k.call({ type: "readlink", path: `/proc/${pid}/exe` }))).toBe(Errno.ENOENT)

  // A script resolves to its interpreter's argv; `comm` keeps the name it was asked for.
  const resolved = ["/bin/sh", executable, "arg"]
  await k.call({ type: "publishImage", context: CHILD, argv: resolved, exePath: executable })
  expect(new TextDecoder().decode(await read("cmdline"))).toBe(`${resolved.join("\0")}\0`)
  expect(new TextDecoder().decode(await read("status"))).toContain("Name:\ta-program-with-\n")
  const link = await k.call({ type: "readlink", path: `/proc/${pid}/exe` })
  expect(link).toMatchObject({ ok: true, result: executable })
})

test("a reader racing the resolved image's publish sees one image, never a mix", async () => {
  const k = await kernel()
  const pid = String(CHILD)
  const requested = ["a-raced-program"]
  const resolved = ["/bin/interpreter", "/bin/a-raced-program"]
  const task = { taskPid: CHILD }
  const image = requestedImage("/bin/a-raced-program", requested)
  // A spawn names its child's task over the owner's authority lane.
  const auth = await authorityLane(k)
  await auth.owner.spawnFds(PARENT, CHILD, [], task, undefined, undefined, image)
  await k.call({
    type: "attachSpawnedLane",
    ...lane(48),
    context: CHILD,
    mode: "adopt",
    sourceContext: PARENT,
    parentCaller: CALLER,
  })
  await k.call({ type: "publishProcess", context: CHILD })
  k.rows.add(CHILD, CHILD)
  const cmdline = (argv: readonly string[]) => `${argv.join("\0")}\0`
  // Each reader reads `exe`, then `cmdline`: once a reader sees `exe`, its argv is the resolved one.
  const reader = async () => {
    const link = await k.call({ type: "readlink", path: `/proc/${pid}/exe` })
    const read = await k.call({ type: "readFile", path: `/proc/${pid}/cmdline` })
    if (!read.ok) throw new Error(read.message)
    return { exe: link.ok, cmdline: new TextDecoder().decode(read.result as Uint8Array) }
  }
  const before = Array.from({ length: 16 }, reader)
  const publish = k.call({
    type: "publishImage",
    context: CHILD,
    argv: resolved,
    exePath: "/bin/interpreter",
  })
  const after = Array.from({ length: 16 }, reader)
  const seen = await Promise.all(before.concat(after))
  await publish
  for (const view of seen) {
    expect([cmdline(requested), cmdline(resolved)]).toContain(view.cmdline)
    if (view.exe) expect(view.cmdline).toBe(cmdline(resolved))
  }
  expect(await reader()).toEqual({ exe: true, cmdline: cmdline(resolved) })
})

test("a stale publish after exit does not revive the record", async () => {
  const k = await kernel()
  const fd = await k.open("/f")
  await k.call({ type: "reserveExec", sourceContext: PARENT, childContext: CHILD, fds: [fd] })
  await k.call({ type: "exitProcess", context: CHILD })
  expect((await k.call({ type: "publishProcess", context: CHILD })).ok).toBe(true)
  expect(k.table.getProcess(CHILD)).toBeUndefined()
  expect(await procNames(k.call)).not.toContain(String(CHILD))
})

let nextAuthorityLane = 900

/** The process owner's authority lane on this kernel, driven by the owner's own client. */
async function authorityLane(k: Awaited<ReturnType<typeof kernel>>) {
  const laneId = nextAuthorityLane++
  const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
  Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, 1)
  const attached = await k.call({ type: "attachAuthorityLane", laneId, sab })
  if (!attached.ok) throw new Error(attached.message)
  return { tag: laneId, sab, owner: new LaneKernel(sab, 1) }
}

/** One raw request on `client`'s lane, framed as the owner frames its requests. */
async function rawRequest(client: LaneKernel, opcode: number, fds: number[] = []) {
  const call = Reflect.get(client, "call") as (
    opcode: number,
    options: {
      readonly flags: number
      readonly arg0: bigint
      readonly arg1: bigint
      readonly arg2: bigint
      readonly fds?: readonly number[]
      readonly readReply: "none" | "ints" | "bytes"
    },
  ) => Promise<{ kind: string; errno?: number }>
  return call.call(client, opcode, {
    flags: 0,
    arg0: BigInt(PARENT),
    arg1: BigInt(CHILD),
    arg2: 0n,
    fds,
    readReply: "none",
  })
}

test("an authority lane tags its pending records and its fence reaps only them", async () => {
  const k = await kernel()
  const fd = await k.open("/f")
  const lane = await authorityLane(k)
  expect(await lane.owner.spawnFds(PARENT, CHILD, [fd], { taskPid: CHILD })).toEqual([fd])
  expect(k.table.requireProcess(CHILD).pendingPort).toBe(lane.tag)
  // The page's own pending record is not the lane's to reap.
  await k.call({ type: "reserveExec", sourceContext: PARENT, childContext: 12, fds: [fd] })
  const ofd = k.table.requireProcess(PARENT).fds.require(fd).ofd
  expect(ofd.refCount).toBe(2)
  expect((await k.call({ type: "fenceSpawnLane", laneId: lane.tag })).ok).toBe(true)
  expect(k.table.getProcess(CHILD)).toBeUndefined()
  expect(k.table.getProcess(12)).toBeDefined()
  expect(ofd.refCount).toBe(1)
})

test("an authority lane may only spawn and exit, and serves nothing after its fence", async () => {
  const k = await kernel()
  const fd = await k.open("/f")
  const lane = await authorityLane(k)
  expect(await rawRequest(lane.owner, VfsOpcode.STAT_AT)).toMatchObject({ errno: Errno.EBADF })
  await k.call({ type: "fenceSpawnLane", laneId: lane.tag })
  // The fence released the lane: the owner sees the loss before it publishes.
  await expect(lane.owner.spawnFds(PARENT, CHILD, [fd], { taskPid: CHILD })).rejects.toMatchObject({
    errno: 29,
    published: false,
  })
  expect(k.table.getProcess(CHILD)).toBeUndefined()
  expect(k.table.requireProcess(PARENT).fds.require(fd).ofd.refCount).toBe(1)
})

test("a guest lane is refused both authority requests and changes nothing", async () => {
  const k = await kernel()
  const fd = await k.open("/f")
  const guest = lane(60)
  Atomics.store(new Int32Array(guest.sab), WORD_OWNER_EPOCH, 1)
  const attached = await k.call({ type: "attachLane", ...guest, context: PARENT, caller: CALLER })
  expect(attached.ok).toBe(true)
  const client = new LaneKernel(guest.sab, 1)
  expect(await rawRequest(client, AuthorityOpcode.SPAWN_FDS, [fd])).toMatchObject({
    errno: Errno.EBADF,
  })
  expect(await rawRequest(client, AuthorityOpcode.EXIT_PROCESS)).toMatchObject({
    errno: Errno.EBADF,
  })
  expect(k.table.getProcess(CHILD)).toBeUndefined()
  expect(k.table.requireProcess(PARENT).alive).toBe(true)
})

test("an authority lane refuses more than 1,024 descriptions before it changes anything", async () => {
  const k = await kernel()
  const fd = await k.open("/f")
  const lane = await authorityLane(k)
  const fds = Array.from({ length: MAX_SPAWN_FDS + 1 }, () => fd)
  expect(await rawRequest(lane.owner, AuthorityOpcode.SPAWN_FDS, fds)).toMatchObject({
    errno: Errno.E2BIG,
  })
  expect(k.table.getProcess(CHILD)).toBeUndefined()
  expect(k.table.requireProcess(PARENT).fds.require(fd).ofd.refCount).toBe(1)
  // The lane still serves a clone within the bound.
  expect(await lane.owner.spawnFds(PARENT, CHILD, [fd], { taskPid: CHILD })).toEqual([fd])
})

test("a spawnFds in flight when the fence arrives lands wholly and is reaped by it", async () => {
  const k = await kernel()
  const fd = await k.open("/f")
  const lane = await authorityLane(k)
  const clone = lane.owner
    .spawnFds(PARENT, CHILD, [fd], { taskPid: CHILD })
    .catch((error: unknown) => error)
  // The fence waits for the dispatcher's request on the lane, whichever side wins.
  const fence = k.call({ type: "fenceSpawnLane", laneId: lane.tag })
  expect((await fence).ok).toBe(true)
  await clone
  expect(k.table.getProcess(CHILD)).toBeUndefined()
  expect(k.table.requireProcess(PARENT).fds.require(fd).ofd.refCount).toBe(1)
})

test("the fence acknowledges only after the lane's in-flight descriptor release finishes", async () => {
  const k = await kernel()
  const parked = await parkedClose(k)
  // The exit is already releasing on the lane when the fence arrives. The fence then loses the
  // lane, so this owner's exit waits for a kernel stop the test never sends.
  void parked.lane.owner.exitProcess(CHILD)
  await parked.entered
  let acknowledged = false
  const fence = k.call({ type: "fenceSpawnLane", laneId: parked.lane.tag }).then((response) => {
    acknowledged = true
    return response
  })
  // A later request is answered while the fence still waits for the release.
  await procNames(k.call)
  expect(acknowledged).toBe(false)
  parked.release()
  expect((await fence).ok).toBe(true)
  expect(parked.closed()).toBe(true)
})

/** A pending child that solely holds an OFD whose last close parks until `release`. */
async function parkedClose(k: Awaited<ReturnType<typeof kernel>>) {
  const entered = Promise.withResolvers<void>()
  const closing = Promise.withResolvers<void>()
  // Released in teardown too, so a failed assertion cannot strand the parked close.
  cleanup.push(() => closing.resolve())
  let closed = false
  const slow = {
    mountId: "slow",
    inode: 1n,
    close: async () => {
      entered.resolve()
      await closing.promise
      closed = true
    },
  } as unknown as VfsOpenFile
  const parent = k.table.requireProcess(PARENT)
  const fd = parent.fds.install(new CanonicalOfd({ kind: "vfs", file: slow }))
  const lane = await authorityLane(k)
  await lane.owner.spawnFds(PARENT, CHILD, [fd], { taskPid: CHILD })
  await parent.fds.close(fd)
  return { lane, entered: entered.promise, release: closing.resolve, closed: () => closed }
}

for (const first of ["fence", "page exit"] as const)
  test(`a fence after a ${first} that is still closing joins that release`, async () => {
    const k = await kernel()
    const parked = await parkedClose(k)
    const started =
      first === "fence"
        ? k.call({ type: "fenceSpawnLane", laneId: parked.lane.tag })
        : k.call({ type: "exitProcess", context: CHILD })
    await parked.entered
    // The child is already dead; only its last close is still running.
    expect(k.table.getProcess(CHILD)).toBeUndefined()
    let acknowledged = false
    const fence = k.call({ type: "fenceSpawnLane", laneId: parked.lane.tag }).then((reply) => {
      acknowledged = true
      return reply
    })
    // A later request is answered while the fence still waits for the release.
    await procNames(k.call)
    expect(acknowledged).toBe(false)
    parked.release()
    expect((await fence).ok).toBe(true)
    expect(parked.closed()).toBe(true)
    expect((await started).ok).toBe(true)
  })

test("an exit for a reused pid settles alone while a fence still joins the old record's close", async () => {
  const k = await kernel()
  const parked = await parkedClose(k)
  const started = k.call({ type: "exitProcess", context: CHILD })
  await parked.entered
  // The pid is free once the old record exited; explicit kernel reuse takes it.
  const reused = k.table.createProcess({
    context: CHILD,
    caller: { ...CALLER, contextKey: CHILD },
  })
  let acknowledged = false
  const fence = k.call({ type: "fenceSpawnLane", laneId: parked.lane.tag }).then((reply) => {
    acknowledged = true
    return reply
  })
  // The new record's exit is its own: it settles while the old close is still parked.
  expect((await k.call({ type: "exitProcess", context: CHILD })).ok).toBe(true)
  expect(reused.alive).toBe(false)
  expect(parked.closed()).toBe(false)
  // Later requests are answered while the fence still waits for the old record's release.
  expect(await procNames(k.call)).not.toContain(String(CHILD))
  expect(acknowledged).toBe(false)
  parked.release()
  expect((await fence).ok).toBe(true)
  expect(parked.closed()).toBe(true)
  expect((await started).ok).toBe(true)
})

test("a late clone into a successor whose record already exited is refused", async () => {
  const k = await kernel()
  const fd = await k.open("/late")
  const clone = {
    type: "reserveExec",
    sourceContext: PARENT,
    childContext: CHILD,
    fds: [fd],
  } as const
  expect((await k.call(clone)).ok).toBe(true)
  expect((await k.call({ type: "exitProcess", context: CHILD })).ok).toBe(true)
  // The same request delivered again must not stage a live record an adopt could claim.
  expect(errno(await k.call(clone))).toBe(Errno.EEXIST)
  expect(k.table.getProcess(CHILD)).toBeUndefined()
  expect(k.table.requireProcess(PARENT).fds.require(fd).ofd.refCount).toBe(1)
  const adopt = lane(47)
  const adopted = await k.call({
    type: "attachSpawnedLane",
    ...adopt,
    context: CHILD,
    mode: "adopt",
    sourceContext: PARENT,
    parentCaller: CALLER,
  })
  expect(errno(adopted)).toBe(Errno.ESRCH)
  // Explicit kernel reuse of the pid still works.
  expect(
    k.table.createProcess({ context: CHILD, caller: { ...CALLER, contextKey: CHILD } }).alive,
  ).toBe(true)
})

test("a refused duplicate attach leaves the accepted lane and child untouched", async () => {
  const k = await kernel()
  const create = {
    context: CHILD,
    mode: "create",
    sourceContext: PARENT,
    parentCaller: CALLER,
  } as const
  const first = lane(50)
  expect((await k.call({ type: "attachSpawnedLane", ...first, ...create })).ok).toBe(true)
  // The same lane id with a fresh doorbell, then a fresh lane id, for the same pid.
  const sameLane = { ...lane(50), sab: new SharedArrayBuffer(LANE_TOTAL_BYTES) }
  const duplicate = await k.call({ type: "attachSpawnedLane", ...sameLane, ...create })
  expect(errno(duplicate)).toBe(Errno.EEXIST)
  const otherLane = lane(51)
  const second = await k.call({ type: "attachSpawnedLane", ...otherLane, ...create })
  expect(errno(second)).toBe(Errno.EEXIST)
  expect(laneReleased(otherLane.sab)).toBe(true)
  expect(laneReleased(first.sab)).toBe(false)
  expect(k.table.getProcess(CHILD)).toBeDefined()
  const lanes = Reflect.get(Reflect.get(k.host, "supervisor"), "lanes") as Map<number, unknown>
  expect(Array.from(lanes.keys())).toEqual([50])
  // The accepted lane is still the child's: its exit releases it.
  await k.call({ type: "exitProcess", context: CHILD })
  expect(laneReleased(first.sab)).toBe(true)
})

test("authority opcodes are numerically disjoint from guest VFS opcodes", async () => {
  const guestValues = new Set<number>(Object.values(VfsOpcode))
  for (const [name, value] of Object.entries(AuthorityOpcode)) {
    expect(
      guestValues.has(value),
      `AuthorityOpcode.${name} (${value}) collides with VfsOpcode`,
    ).toBe(false)
  }
  const k = await kernel()
  const guest = lane(61)
  Atomics.store(new Int32Array(guest.sab), WORD_OWNER_EPOCH, 1)
  expect((await k.call({ type: "attachLane", ...guest, context: PARENT, caller: CALLER })).ok).toBe(
    true,
  )
  const client = new LaneKernel(guest.sab, 1)
  // Guest UMASK (70) must reach the guest path handler instead of an authority refusal.
  expect(await rawRequest(client, VfsOpcode.UMASK)).toMatchObject({ errno: 0 })
  expect(await rawRequest(client, AuthorityOpcode.SPAWN_FDS)).toMatchObject({
    errno: Errno.EBADF,
  })
  expect(await rawRequest(client, AuthorityOpcode.EXIT_PROCESS)).toMatchObject({
    errno: Errno.EBADF,
  })
})

test("an authority lane's SPAWN_FDS and STAGE_CONTEXT carry the child's requested image", async () => {
  const k = await kernel()
  const fd = await k.open("/image-frame")
  const auth = await authorityLane(k)
  const task = { taskPid: CHILD }
  const spawned = requestedImage("/bin/spawned", ["spawned", "one"])
  // The words follow the frame at a word boundary: a 3-byte name leaves the frame unaligned.
  const odd = requestedImage("/bin/abc", ["abc"])
  const targets = [7]
  expect(await auth.owner.spawnFds(PARENT, CHILD, [fd], task, [0], targets, odd)).toEqual(targets)
  expect(k.table.requireProcess(CHILD).image).toEqual(odd)
  expect(k.table.requireProcess(CHILD).fds.require(7)).toBeDefined()
  await auth.owner.exitProcess(CHILD)
  // A context number is never reused, so each child takes its own.
  const bare = CHILD + 2
  const bareTask = { taskPid: bare }
  expect(
    await auth.owner.spawnFds(PARENT, bare, [], bareTask, undefined, undefined, spawned),
  ).toEqual([])
  expect(k.table.requireProcess(bare).image).toEqual(spawned)
  await auth.owner.exitProcess(bare)
  const staged = requestedImage("staged", ["staged", "two"])
  await auth.owner.stageContext({
    parentContext: PARENT,
    childContext: CHILD + 1,
    task: { taskPid: CHILD + 1 },
    image: staged,
  })
  expect(k.table.requireProcess(CHILD + 1).image).toEqual(staged)
  await auth.owner.exitProcess(CHILD + 1)
})

test("an image frame that overruns its limits or names a NUL is refused before any record", async () => {
  const k = await kernel()
  const auth = await authorityLane(k)
  const task = { taskPid: CHILD }
  const malformed = [
    { comm: new Uint8Array(COMM_BYTES + 1).fill(0x61), cmdline: new Uint8Array(0) },
    { comm: new Uint8Array([0x61, 0, 0x62]), cmdline: new Uint8Array(0) },
    { comm: new Uint8Array([0x61]), cmdline: new Uint8Array(CMDLINE_RECORD_BYTES + 1) },
  ]
  for (const image of malformed) {
    const spawn = auth.owner.spawnFds(PARENT, CHILD, [], task, undefined, undefined, image)
    expect(
      await spawn.then(
        () => 0,
        (error: { errno: number }) => error.errno,
      ),
    ).toBe(ProcessErrno.INVAL)
    const stage = auth.owner.stageContext({
      parentContext: PARENT,
      childContext: CHILD,
      task,
      image,
    })
    expect(
      await stage.then(
        () => 0,
        (error: { errno: number }) => error.errno,
      ),
    ).toBe(ProcessErrno.INVAL)
    expect(k.table.getProcess(CHILD)).toBeUndefined()
  }
})

test("a page attach that would create a record with a malformed image is refused, its lane released", async () => {
  const k = await kernel()
  const task = { taskPid: CHILD }
  const attach = (image: { comm: Uint8Array; cmdline: Uint8Array }) =>
    k.call({
      type: "attachSpawnedLane",
      ...lane(40),
      context: CHILD,
      mode: "create",
      sourceContext: PARENT,
      parentCaller: CALLER,
      task,
      image,
    })
  // The same limits the kernel lane's frame obeys: one answer for every path that creates a record.
  const malformed = [
    { comm: new Uint8Array(COMM_BYTES + 1).fill(0x61), cmdline: new Uint8Array(0) },
    { comm: new Uint8Array([0x61, 0, 0x62]), cmdline: new Uint8Array(0) },
    { comm: new Uint8Array([0x61]), cmdline: new Uint8Array(CMDLINE_RECORD_BYTES + 1) },
  ]
  for (const image of malformed) {
    expect(errno(await attach(image))).toBe(Errno.EINVAL)
    expect(k.table.getProcess(CHILD)).toBeUndefined()
  }
  const image = { comm: new Uint8Array([0x61]), cmdline: new Uint8Array([0x61, 0]) }
  expect((await attach(image)).ok).toBe(true)
  expect(k.table.requireProcess(CHILD).image?.comm).toEqual(image.comm)
})

test("an authority lane admits and clones fds even when all guest lane slots are full", async () => {
  const k = await kernel()
  const fd = await k.open("/full-table")
  const guestIds: number[] = []
  for (let i = 0; i < MAX_ADMITTED_LANES; i++) {
    const id = 500 + i
    const g = lane(id)
    Atomics.store(new Int32Array(g.sab), WORD_OWNER_EPOCH, 1)
    expect((await k.call({ type: "attachLane", ...g, context: PARENT, caller: CALLER })).ok).toBe(
      true,
    )
    guestIds.push(id)
  }
  // One more guest lane hits the guest cap.
  const overflow = lane(600)
  expect(
    errno(await k.call({ type: "attachLane", ...overflow, context: PARENT, caller: CALLER })),
  ).toBe(Errno.ENOMEM)
  // Authority admission does not compete with guest slots and clones fds both while full and after freeing.
  const auth = await authorityLane(k)
  expect(await auth.owner.spawnFds(PARENT, CHILD, [fd], { taskPid: CHILD })).toEqual([fd])
  await auth.owner.exitProcess(CHILD)
  for (const id of guestIds) {
    expect((await k.call({ type: "detachLane", laneId: id })).ok).toBe(true)
  }
  expect(await auth.owner.spawnFds(PARENT, CHILD + 1, [fd], { taskPid: CHILD + 1 })).toEqual([fd])
  await auth.owner.exitProcess(CHILD + 1)
})

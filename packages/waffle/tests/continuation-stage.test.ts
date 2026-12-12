import { afterEach, expect, test } from "bun:test"
import { RIGHT_FD_READ, RIGHT_PATH_OPEN, RIGHT_PATH_CREATE_FILE } from "../core/rights.js"
import { Errno } from "../vfs/errno.js"
import { FD_FLAG_CLOEXEC } from "../vfs/fcntl-fd-flags.js"
import { requestedImage } from "../vfs/kernel/image-record.js"
import { STATUS_FLAG_NONBLOCK } from "../vfs/kernel/index.js"
import { FcntlFdCmd } from "../vfs/transport/lane-layout.js"
import { createKernelEnv, type KernelEnv } from "./helpers/authority-kernel-env.js"
import { FORK_TASK, forkStage } from "./fixtures/continuation-stage.js"

const PARENT = 40
const CHILD = 41
const PARENT_PID = 17
const caller = { contextKey: PARENT, uid: 101, gid: 202, groups: [303], umask: 0o027 }
const createFile = { access: "readwrite", create: true } as const
const envs: KernelEnv[] = []

afterEach(async () => {
  for (const env of envs.splice(0)) await env.dispose()
})

async function fixture() {
  const env = await createKernelEnv()
  envs.push(env)
  const table = env.processTable
  const source = table.createProcess({
    context: PARENT,
    caller,
    task: { taskPid: PARENT_PID },
    image: requestedImage("/bin/sh", ["sh", "-i"]),
  })
  const parent = env.attachGuest(source.caller).client
  const { kernel } = await env.attachAuthority()
  const stage = async () => {
    const staged = await kernel.stageContext(forkStage(PARENT, CHILD))
    const copy = table.requireProcess(CHILD)
    expect(copy.staged).toBe(true)
    expect(copy.taskPid).toBe(FORK_TASK.taskPid)
    expect(copy.fds.lockOwnerPid).toBe(FORK_TASK.taskPid)
    const child = env.attachGuest(copy.caller).client
    expect(child.slotTableCells?.buffer).not.toBe(parent.slotTableCells?.buffer)
    table.publishProcess(CHILD)
    return { child, copy, staged }
  }
  return { env, table, source, parent, kernel, stage }
}

test("fd-table: fork keeps holes, flags and aliases until exec, with independent closes", async () => {
  const { parent, source, kernel, stage } = await fixture()
  const fd = await parent.open("/data", createFile)
  const alias = await parent.dup(fd, { minFd: 8, cloexec: true })
  await parent.write(fd, Uint8Array.of(11, 22))
  await parent.seek(fd, 0n, "set")
  const { child, copy } = await stage()
  expect(child.listSlots()).toEqual([fd, alias])
  expect(copy.fds.require(alias).ofd).toBe(source.fds.require(fd).ofd)
  expect(await child.fcntlFd(alias, FcntlFdCmd.F_GETFD)).toBe(BigInt(FD_FLAG_CLOEXEC))
  const byte = new Uint8Array(1)
  await child.read(alias, byte)
  expect(byte[0]).toBe(11)
  await parent.read(fd, byte)
  expect(byte[0]).toBe(22)
  copy.fds.setStatusFlags(alias, STATUS_FLAG_NONBLOCK)
  expect(parent.readSlot(fd)!.nonBlock).toBe(true)
  await parent.closeFd(alias)
  expect(child.listSlots()).toEqual([fd, alias])
  const exec = await kernel.stageContext({
    parentContext: CHILD,
    childContext: CHILD + 1,
    sameTask: true,
  })
  expect(exec.vfsEntries.map((entry) => entry.fd)).toEqual([fd])
  await kernel.retireContext({ contextKey: exec.childContextKey })
  await child.closeFd(fd)
  expect(parent.listSlots()).toEqual([fd])
})

test("namespace: the child retains the renamed cwd, restricted preopen, image and credentials", async () => {
  const { parent, source, table, stage } = await fixture()
  await parent.mkdir("/old")
  await parent.chdir("/old")
  const opened = await parent.open("/old", { directory: true, access: "read" })
  const directory = await parent.dup(opened, { minFd: 9 })
  await parent.closeFd(opened)
  const grant = { base: RIGHT_PATH_OPEN, inheriting: RIGHT_FD_READ, preopen: "/limited" }
  source.fds.narrowGrant(directory, grant.base, grant.inheriting, { preopen: grant.preopen })
  await parent.rename("/old", "/renamed")
  const { child, copy, staged } = await stage()
  expect(staged.stagedCwd).toBe("/renamed")
  await parent.chdir("/")
  await parent.rename("/renamed", "/again")
  expect(await table.reconstructCwd(CHILD)).toBe("/again")
  expect(child.listSlots()).toEqual([directory])
  const inherited = copy.fds.require(directory)
  expect(inherited.grant).toEqual(grant)
  expect(() => copy.fds.requireWasiRight(inherited, RIGHT_PATH_CREATE_FILE)).toThrow(
    expect.objectContaining({ errno: Errno.ENOTCAPABLE }),
  )
  expect(copy.caller).toEqual({ ...caller, contextKey: CHILD })
  expect(copy.caller.groups).not.toBe(source.caller.groups)
  expect(copy.image).toEqual(source.image)
  await child.open("/created", { ...createFile, mode: 0o666 })
  const stat = await parent.stat("/created")
  expect(stat.mode & 0o777).toBe(0o640)
  expect(stat.uid).toBe(caller.uid)
  expect(stat.gid).toBe(caller.gid)
})

test("locks: child competes for POSIX locks but owns the same OFD and flock locks", async () => {
  const { parent, stage } = await fixture()
  const fd = await parent.open("/locked", createFile)
  const other = await parent.open("/locked", { access: "readwrite" })
  const posix = { style: "posix", type: "exclusive", length: 1n } as const
  const ofd = { style: "ofd", type: "exclusive", start: 1n } as const
  await parent.fcntlLock(fd, posix)
  await parent.fcntlLock(fd, ofd)
  await parent.flock(fd, "exclusive")
  const { child } = await stage()
  expect((await child.fcntlGetLock(fd, posix))?.pid).toBe(PARENT_PID)
  await expect(child.fcntlLock(fd, posix)).rejects.toMatchObject({ errno: Errno.EAGAIN })
  expect(await child.fcntlGetLock(fd, ofd)).toBeUndefined()
  expect(await child.fcntlGetLock(other, ofd)).toBeDefined()
  await child.fcntlLock(fd, { ...ofd, type: "unlock" })
  expect(await parent.fcntlGetLock(other, ofd)).toBeUndefined()
  await expect(parent.flock(other, "exclusive", true)).rejects.toMatchObject({
    errno: Errno.EAGAIN,
  })
  await child.flock(fd, "unlock")
  await parent.flock(other, "exclusive", true)
  await child.closeFd(other)
  expect((await child.fcntlGetLock(fd, posix))?.pid).toBe(PARENT_PID)
})

test("host-binding: child allocation skips the host call and excludes private runtime slots", async () => {
  const { parent, source, stage } = await fixture()
  const reserved = 4
  source.fds.reserveFd(reserved)
  const privateFd = await parent.open("/private", { ...createFile, runtime: true })
  const { child, copy } = await stage()
  expect(Array.from(copy.fds.heldEntries())).toEqual([])
  const file = await child.open("/fresh", createFile)
  expect(await child.dup(file, { minFd: reserved })).toBe(reserved + 1)
  expect(await child.open("/child", { ...createFile, runtime: true })).toBe(privateFd)
  expect(copy.fds.require(privateFd).ofd).not.toBe(source.fds.require(privateFd).ofd)
})

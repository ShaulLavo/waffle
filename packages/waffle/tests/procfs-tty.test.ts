import { afterEach, expect, test } from "bun:test"
import { controlStore } from "../core/control/cells.js"
import { ptsDeviceNumber } from "../core/filesystem.js"
import {
  reserveDirectoryProcess,
  confirmDirectoryProcess,
  collectDirectoryProcess,
} from "../proc/directory.js"
import { claimOutcome } from "../proc/outcome.js"
import { reconcileOwnerGroupLifecycles } from "../proc/owner/groups.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.js"
import { directoryState } from "../proc/directory/state.js"
import { captureProcRow, procRowCurrent } from "../proc/directory/procfs-rows.js"
import { allocateTtyTable, TtyTableWriter } from "../proc/tty/table.js"
import { requestedImage } from "../vfs/kernel/image-record.js"
import { kernelText, mapProcRows, procfsKernelHost } from "./helpers/procfs-kernel.js"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

test("stat reads the target's terminal, including slot zero, and rejects a recycled slot", async () => {
  const { call, table } = await procfsKernelHost(cleanup)
  const leader = 10
  const child = 11
  const context = 41
  table.createProcess({ context: leader, task: { taskPid: leader } })
  table.createProcess({
    context,
    task: { taskPid: child },
    image: requestedImage("/bin/sh", ["sh"]),
  })
  const rows = await mapProcRows(call, leader)
  const handle = rows.add(child, context)
  rows.setMembership(handle, child, leader)
  const text = kernelText(call)
  const terminal = async () => {
    const stat = await text(`/proc/${child}/stat`)
    return stat
      .slice(stat.lastIndexOf(")") + 2)
      .split(" ")
      .slice(4, 6)
      .map(Number)
  }
  const buffer = allocateTtyTable()
  const writer = new TtyTableWriter(buffer)
  expect((await call({ type: "setTtyTable", context, buffer })).ok).toBe(true)
  const detached = captureProcRow(rows.directory, child)!
  writer.publishForeground(0, leader, leader)
  const cell = directoryState(handle).controllingTty
  expect(await terminal()).toEqual([0, -1])
  controlStore(cell, 0, 1)
  expect(procRowCurrent(rows.directory, detached)).toBe(false)
  expect(await terminal()).toEqual([Number(ptsDeviceNumber(0)), leader])
  writer.publishForeground(0, leader, child)
  expect(await terminal()).toEqual([Number(ptsDeviceNumber(0)), child])
  // The former session's captured row is still visible while the PTY already has another user.
  writer.publishForeground(0, 22, 23)
  expect(await terminal()).toEqual([0, -1])
  const attached = captureProcRow(rows.directory, child)!
  controlStore(cell, 0, 0)
  expect(procRowCurrent(rows.directory, attached)).toBe(false)
  writer.publishForeground(5, leader, child)
  controlStore(cell, 0, 6)
  expect(await terminal()).toEqual([Number(ptsDeviceNumber(5)), child])
  expect((await call({ type: "setTtyTable", context, buffer: null })).ok).toBe(true)
  expect(await terminal()).toEqual([0, -1])
})

test("an unreaped member reads the live session's group after losing its filesystem context", async () => {
  const { call, table } = await procfsKernelHost(cleanup)
  const rows = await mapProcRows(call, 1)
  const child = rows.add(2, 2)
  table.createProcess({ context: 1, task: { taskPid: 1 } })
  table.createProcess({ context: 2, task: { taskPid: 2 } })
  const buffer = allocateTtyTable()
  const writer = new TtyTableWriter(buffer)
  for (const context of [1, 2])
    expect((await call({ type: "setTtyTable", context, buffer })).ok).toBe(true)
  controlStore(directoryState(rows.root).controllingTty, 0, 1)
  controlStore(directoryState(child).controllingTty, 0, 1)
  writer.publishForeground(0, 1, 1)
  rows.exit(child)
  await table.exitProcess(2)
  const text = kernelText(call)
  const fields = async () => (await text("/proc/2/stat")).split(" ").slice(6, 8)
  expect(await fields()).toEqual(["34816", "1"])
  writer.publishForeground(0, 1, 3)
  expect(await fields()).toEqual(["34816", "3"])
  rows.exit(rows.root)
  expect(await fields()).toEqual(["0", "-1"])
  expect((await text("/proc/1/stat")).split(" ").slice(6, 8)).toEqual(["0", "-1"])
})

test("the controller clears a zombie's numeric association on detach or reap", () => {
  const env = makeS2a2OwnerEnv()
  const { ttys, root, image } = env
  cleanup.push(() => ttys.dispose())
  const state = directoryState(root)
  const pid = root.pid
  const caller = {
    pid,
    logicalPid: pid,
    sid: pid,
    pgid: pid,
    uid: 0,
    gid: 0,
    imageKey: 1,
    holder: 1,
  }
  const master = ttys.openPtmx(caller, 0)
  expect(ttys.attachSessionControllingTty(master.slot, master.generation, pid)).toBe(true)
  const member = (id: number) => {
    const handle = reserveDirectoryProcess(root, id, pid, state.job, pid, state.jobSlot)
    ttys.onSpawnProcess(pid, id, false)
    claimOutcome(directoryState(handle).signals.outcome, { kind: "exited", code: 0 })
    confirmDirectoryProcess(handle)
    reconcileOwnerGroupLifecycles(image.root)
    expect(ttys.controllingSlotOf(id)).toBe(master.slot)
    return handle
  }
  const first = member(pid + 1)
  collectDirectoryProcess(first)
  reconcileOwnerGroupLifecycles(image.root)
  expect(ttys.controllingSlotOf(first.pid)).toBeUndefined()
  const second = member(pid + 2)
  ttys.closeHold(caller.holder, master.endpointId)
  expect(ttys.controllingSlotOf(second.pid)).toBeUndefined()
  const next = ttys.openPtmx(caller, 0)
  expect(next.slot).toBe(master.slot)
  expect(ttys.attachSessionControllingTty(next.slot, next.generation, pid)).toBe(true)
  expect(ttys.controllingSlotOf(second.pid)).toBeUndefined()
})

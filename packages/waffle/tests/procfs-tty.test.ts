import { afterEach, expect, test } from "bun:test"
import { controlStore } from "../core/control/cells.js"
import { ptsDeviceNumber } from "../core/filesystem.js"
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

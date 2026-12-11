import { afterEach, expect, test } from "bun:test"
import { controlStore } from "../core/control/cells.js"
import { captureProcRow, procRowCurrent } from "../proc/directory/procfs-rows.js"
import { directoryState, returnDirectoryProcess } from "../proc/directory/state.js"
import { encodeOwnerMemoryPages } from "../proc/owner/request-codec.js"
import { serveExecCommit } from "../proc/owner/signals.js"
import { ProcessErrno } from "../proc/types.js"
import { procRows } from "./fixtures/proc-rows.js"
import { makeS2a2OwnerEnv, mountS2a2OwnerService } from "./fixtures/s2a2-harness.js"
import { kernelText, mapProcRows, procfsKernelHost } from "./helpers/procfs-kernel.js"
import { ROOT_CALLER } from "../vfs/types.js"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

test("linear pages reach stat and statm without wrapping a 4 GiB memory", async () => {
  const { call, table } = await procfsKernelHost(cleanup)
  const pid = 1
  table.createProcess({ context: pid, caller: { ...ROOT_CALLER, contextKey: pid } })
  const rows = await mapProcRows(call, pid)
  const text = kernelText(call)
  const before = captureProcRow(rows.directory, pid)!
  const state = directoryState(rows.root)
  controlStore(state.memoryPages, 0, 65536)
  expect(procRowCurrent(rows.directory, before)).toBe(false)
  expect(await text("/proc/1/statm")).toBe("65536 65536 0 0 0 0 0\n")
  const stat = await text("/proc/1/stat")
  expect(
    stat
      .slice(stat.lastIndexOf(")") + 2)
      .split(" ")
      .slice(20, 22),
  ).toEqual(["4294967296", "65536"])
  rows.exit(rows.root)
  expect(await text("/proc/1/statm")).toBe("0 0 0 0 0 0 0\n")
})

test("late writes and captures from a reaped image cannot follow its reused slot", () => {
  const rows = procRows(1, 1, 2)
  const child = rows.add(2, 2)
  const old = directoryState(child).memoryPages
  controlStore(old, 0, 7)
  const before = captureProcRow(rows.directory, 2)!
  rows.exit(child)
  rows.reap(child)
  returnDirectoryProcess(child)
  const next = rows.add(3, 3)
  expect(next.slot).toBe(child.slot)
  expect(procRowCurrent(rows.directory, before)).toBe(false)
  expect(() => controlStore(old, 0, 12)).toThrow()
  expect(captureProcRow(rows.directory, 3)?.memoryPages).toBe(0)
})

test("the owner accepts only current image sizes and clears them at exec", async () => {
  const env = makeS2a2OwnerEnv()
  const { service } = mountS2a2OwnerService(env, { includeTtyTable: true })
  cleanup.push(() => service.stop())
  const { root, guestLane } = env
  const size = () => captureProcRow(root.directory, root.pid)?.memoryPages
  const send = async (pages: number) => {
    const id = guestLane.publish(encodeOwnerMemoryPages(pages))
    const deadline = performance.now() + 8000
    while (guestLane.result(id) === undefined && performance.now() < deadline) await Bun.sleep(1)
    return guestLane.result(id)
  }
  expect(await send(3)).toBe(0)
  expect(size()).toBe(3)
  expect(await send(65537)).toBe(-ProcessErrno.INVAL)
  expect(size()).toBe(3)
  controlStore(directoryState(root).imageAdmission, 0, -1)
  expect(serveExecCommit(env.image.root, root.slot, root.pid, 1, 2).ok).toBe(true)
  controlStore(directoryState(root).imageAdmission, 0, 2)
  expect(await send(5)).toBe(-ProcessErrno.SRCH)
  expect(size()).toBe(0)
}, 30_000)

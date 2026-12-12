import { afterEach, expect, test } from "bun:test"
import { startWorkerClock } from "../browser/worker/job-stop.js"
import { controlStore, OWNER_DOORBELL_BYTES } from "../core/control/cells.js"
import { PARK_LANE_BYTES, parkLaneUserTicks } from "../core/control/park-lane.js"
import { clockTicks } from "../core/control/clock-ticks.js"
import { waitIdDirectory } from "../proc/abi/waitid.js"
import {
  confirmDirectoryProcess,
  confirmDirectoryProcessWithPolicy,
  directoryState,
  reserveDirectoryProcess,
  returnDirectoryProcess,
} from "../proc/directory.js"
import { captureProcRow, procRowCurrent } from "../proc/directory/procfs-rows.js"
import { atomicsWait } from "../proc/intrinsics/core.js"
import { allocateOwnerRequestArea } from "../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import { encodeOwnerThreadSpawn } from "../proc/owner/thread-codec.js"
import { imageUsage } from "../proc/owner/procfs.js"
import { claimArbiterExecing, MAIN_THREAD_ID } from "../proc/directory/arbiter.js"
import { serveExecCommit } from "../proc/owner/signals.js"
import { WaitIdOptions, WaitIdType } from "../proc/types.js"
import { ProcLoad } from "../vfs/kernel/proc-load.js"
import { ProcfsSource } from "../vfs/kernel/procfs-source.js"
import { procRows } from "./fixtures/proc-rows.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { makeS2a2OwnerEnv, mountS2a2OwnerService } from "./fixtures/s2a2-harness.js"
import { kernelText, mapProcRows, procfsKernelHost } from "./helpers/procfs-kernel.js"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

function image(handle: Parameters<typeof imageUsage>[0]) {
  const lane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const read = imageUsage(handle, lane)
  return (ticks: number) => {
    Atomics.store(parkLaneUserTicks(lane), 0, ticks)
    read()
  }
}

test("a worker carries fractions across waits and excludes parked wall time", () => {
  const lane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES)
  const times = [0, 17, 5017, 5024]
  const finish = startWorkerClock(lane, 1, doorbell, undefined, () => times.shift()!)
  try {
    const wait = new Int32Array(new SharedArrayBuffer(4))
    expect(atomicsWait(wait, 0, 0, 0)).toBe("timed-out")
    expect(Atomics.load(parkLaneUserTicks(lane), 0)).toBe(1)
  } finally {
    finish()
  }
  expect(Atomics.load(parkLaneUserTicks(lane), 0)).toBe(2)
})

test(
  "owner retirement drains a thread before its last doorbell and drops the lane",
  async () => {
    const env = makeS2a2OwnerEnv()
    const main = new SharedArrayBuffer(PARK_LANE_BYTES)
    const thread = new SharedArrayBuffer(PARK_LANE_BYTES)
    const { service, messages } = mountS2a2OwnerService(env, {
      parkLane: main,
      includeTtyTable: true,
    })
    cleanup.push(() => service.stop())
    const launch = () => messages.find((message) => message.type === OwnerPageType.THREAD_LAUNCH)
    const spawn = env.guestLane.publish(encodeOwnerThreadSpawn(0))
    await eventually(
      () => launch() !== undefined || env.guestLane.result(spawn) !== undefined,
      true,
    )
    const request = launch()
    if (!request) throw new Error("thread spawn did not request an image")
    const { mainImage, ticket, tid } = request.payload
    const threadImage = 3
    service.handle({
      type: OwnerControlType.ADMIT_THREAD,
      key: threadImage,
      mainImage,
      ticket,
      parkLane: thread,
      ...allocateOwnerRequestArea(),
    })
    service.handle({ type: OwnerControlType.THREAD_READY, key: threadImage })
    await eventually(() => env.guestLane.result(spawn), tid)
    const ticks = () => captureProcRow(env.root.directory, env.root.pid)?.userTicks
    Atomics.store(parkLaneUserTicks(thread), 0, 11)
    service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: threadImage })
    expect(ticks()).toBe(11)
    Atomics.store(parkLaneUserTicks(thread), 0, 25)
    Atomics.store(parkLaneUserTicks(main), 0, 7)
    service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: mainImage })
    expect(ticks()).toBe(18)
  },
  TEST_CAP_MS,
)

test("typed thread rows charge their logical process even with separate memories", () => {
  const rows = procRows(1, 1)
  const member = rows.thread(rows.root, 2)
  image(rows.root)(5)
  image(member)(7)
  rows.exit(member)
  rows.reap(member)
  expect(captureProcRow(rows.directory, 1)?.userTicks).toBe(12)
})

test("one process retains each thread's final sample through exec without double counting", () => {
  const env = makeS2a2OwnerEnv()
  const { root } = env
  const capture = () => captureProcRow(root.directory, root.pid)!
  const main = image(root)
  const thread = image(root)
  const before = capture()
  main(5)
  thread(7)
  thread(7)
  thread(3) // A late, older sample must not roll back the total.
  expect(procRowCurrent(root.directory, before)).toBe(false)
  expect(capture().userTicks).toBe(12)
  const state = directoryState(root)
  expect(claimArbiterExecing(state.signals.arbiter, MAIN_THREAD_ID)).toBe(true)
  controlStore(state.imageAdmission, 0, -1)
  expect(serveExecCommit(env.image.root, root.slot, root.pid, 1, 2, false).ok).toBe(true)
  expect(capture().userTicks).toBe(12)
  const next = image(root)
  next(3)
  expect(capture().userTicks).toBe(15)
})

function waitForExit(
  parent: Parameters<typeof imageUsage>[0],
  pid: number,
  options: number = WaitIdOptions.WEXITED,
) {
  return waitIdDirectory(
    parent.directory,
    parent.pid,
    WaitIdType.P_PID,
    pid,
    options,
    () => 1,
    () => {},
  )
}

test("only the winning consuming wait joins a zombie and its reaped descendants", () => {
  const rows = procRows(1, 1)
  const child = rows.add(2, 2)
  const state = directoryState(child)
  const grandchild = reserveDirectoryProcess(child, 3, 2, state.job, 1, state.jobSlot)
  const parent = () => captureProcRow(rows.directory, 1)!
  image(child)(31)
  image(grandchild)(17)
  rows.exit(grandchild)
  confirmDirectoryProcess(grandchild)
  expect(waitForExit(child, 3)?.pid).toBe(3)
  expect(captureProcRow(rows.directory, 2)?.childTicks).toBe(17)
  rows.exit(child)
  confirmDirectoryProcess(child)
  const before = parent()
  expect(before.childTicks).toBe(0)
  expect(waitForExit(rows.root, 2, WaitIdOptions.WEXITED | WaitIdOptions.WNOWAIT)?.pid).toBe(2)
  expect(parent().childTicks).toBe(0)
  expect(waitForExit(rows.root, 2)?.pid).toBe(2)
  expect(procRowCurrent(rows.directory, before)).toBe(false)
  expect(parent().childTicks).toBe(48)
  expect(() => waitForExit(rows.root, 2)).toThrow()
  expect(parent().childTicks).toBe(48)
})

test("automatic reaping and orphan cleanup do not credit another process", () => {
  const rows = procRows(1, 1)
  const ignored = rows.add(2, 2)
  image(ignored)(13)
  rows.exit(ignored)
  expect(confirmDirectoryProcessWithPolicy(ignored, { autoReap: true }).autoReaped).toBe(true)
  const parent = rows.add(3, 3)
  const state = directoryState(parent)
  const orphan = reserveDirectoryProcess(parent, 4, 3, state.job, 1, state.jobSlot)
  image(parent)(5)
  image(orphan)(19)
  rows.exit(parent)
  confirmDirectoryProcess(parent)
  rows.exit(orphan)
  confirmDirectoryProcess(orphan)
  expect(captureProcRow(rows.directory, 4)).toBeUndefined()
  expect(captureProcRow(rows.directory, 3)?.childTicks).toBe(0)
  expect(captureProcRow(rows.directory, 1)?.childTicks).toBe(0)
  expect(waitForExit(rows.root, 3)?.pid).toBe(3)
  expect(captureProcRow(rows.directory, 1)?.childTicks).toBe(5)
})

test("machine ticks survive reap, slot reuse and root removal while late samples are ignored", async () => {
  const { table } = await procfsKernelHost(cleanup)
  const source = new ProcfsSource(table)
  cleanup.push(() => source.clear())
  const rows = procRows(1, 1, 2)
  await source.setDirectory(1, rows.directory)
  const child = rows.add(2, 2)
  const report = image(child)
  image(rows.root)(7)
  report(11)
  expect(source.cpuTicks(2)).toEqual([7, 11])
  rows.exit(child)
  rows.reap(child)
  returnDirectoryProcess(child)
  expect(source.cpuTicks(2)).toEqual([7, 11])
  const next = rows.add(3, 3)
  expect(next.slot).toBe(child.slot)
  report(60)
  image(next)(3)
  expect(captureProcRow(rows.directory, 3)?.userTicks).toBe(3)
  expect(source.cpuTicks(2)).toEqual([7, 14])
  await source.setDirectory(1, null)
  expect(source.cpuTicks(1)).toEqual([21])
})

test("machine totals include both live and reaped CPU time once, in the same 100 Hz ticks", async () => {
  const { call, table } = await procfsKernelHost(cleanup)
  table.createProcess({ context: 1, task: { taskPid: 1 } })
  table.createProcess({ context: 2, task: { taskPid: 2 } })
  const rows = await mapProcRows(call, 1)
  const text = kernelText(call)
  const taskTimes = async (pid: number) => {
    const line = await text(`/proc/${pid}/stat`)
    return line
      .slice(line.lastIndexOf(")") + 2)
      .split(" ")
      .slice(11, 15)
      .map(Number)
  }
  const checkMachine = async () => {
    const machine = (await text("/proc/stat")).split("\n")
    expect(machine[0]).toStartWith("cpu  118 0 0 ")
    const cpus = machine.filter((line) => /^cpu\d+ /.test(line))
    expect(cpus.reduce((sum, line) => sum + Number(line.split(" ")[1]), 0)).toBe(118)
  }
  const child = rows.add(2, 2)
  image(rows.root)(clockTicks(1000))
  image(child)(clockTicks(180))
  expect(await taskTimes(1)).toEqual([100, 0, 0, 0])
  expect(await taskTimes(2)).toEqual([18, 0, 0, 0])
  await checkMachine()
  rows.exit(child)
  confirmDirectoryProcess(child)
  expect(await taskTimes(2)).toEqual([18, 0, 0, 0])
  expect(await taskTimes(1)).toEqual([100, 0, 0, 0])
  await checkMachine()
  expect(waitForExit(rows.root, 2)?.pid).toBe(2)
  expect(await taskTimes(1)).toEqual([100, 0, 18, 0])
  await checkMachine()
})

test("load samples runnable rows once per kernel period and decays while idle", () => {
  let now = 0
  let running = 4
  const load = new ProcLoad({ bootEpochMs: 0, sinceBoot: () => now }, () => running)
  load.start()
  cleanup.push(() => load.stop())
  now = 4999
  expect(load.read()).toBe("0.00 0.00 0.00")
  now = 5000
  expect(load.read()).toBe("0.32 0.07 0.02")
  running = 0
  expect(load.read()).toBe("0.32 0.07 0.02")
  now = 10000
  expect(load.read()).toBe("0.29 0.06 0.02")
  now = 3600_000
  expect(load.read()).toBe("0.00 0.00 0.00")
})

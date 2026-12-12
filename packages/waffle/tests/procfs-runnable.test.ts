import { afterEach, expect, test } from "bun:test"
import { TcpReplyCell, TcpReplyDone } from "../browser/net/net-constants.js"
import { createRing, RingReader } from "../browser/net/ring.js"
import {
  IMAGE_INACTIVE,
  PARK_LANE_BYTES,
  ParkLaneWord,
  parkLaneUserTicks,
} from "../core/control/park-lane.js"
import { RunState } from "../proc/directory/admission.js"
import { VfsEngine } from "../vfs/engine.js"
import { FsContextTable } from "../vfs/kernel/process-table.js"
import { ProcfsSource } from "../vfs/kernel/procfs-source.js"
import { ProcfsDriver } from "../vfs/procfs.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { VfsKernelDispatcher, LaneSupervisor } from "../vfs/transport/index.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { procRows } from "./fixtures/proc-rows.js"
import { readAllBytes } from "./support/driver-conformance.js"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

async function machine() {
  const time = new Int32Array(new SharedArrayBuffer(8))
  const clock = { sinceBoot: () => Atomics.load(time, 0), bootEpochMs: 0 }
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) })
  const table = new FsContextTable(engine, { clock })
  const supervisor = new LaneSupervisor()
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable: table })
  cleanup.push(() => dispatcher.close())
  const source = new ProcfsSource(table, undefined, undefined, clock, () =>
    dispatcher.executionCounts(),
  )
  cleanup.push(() => source.clear())
  const rows = procRows(1, 1)
  table.createProcess({
    context: 1,
    task: { taskPid: 1 },
    caller: { ...ROOT_CALLER, contextKey: 1 },
  })
  await source.setDirectory(1, rows.directory)
  const system = { clock, cpus: 2, memoryBytes: 65536, pidMax: 65536, release: "0.0.0" }
  await engine.mount({
    at: "/proc",
    driver: new ProcfsDriver(source, { system }),
    createMountPoint: true,
  })
  const text = async (file: string) => {
    const fd = await engine.openPath(`/proc/${file}`, { access: "read" }, ROOT_CALLER)
    try {
      return new TextDecoder().decode(await readAllBytes(fd))
    } finally {
      await fd.close()
    }
  }
  const attach = (park?: SharedArrayBuffer) => {
    const { view } = supervisor.admitLane()
    const { port1, port2 } = new MessageChannel()
    cleanup.push(() => port2.close())
    dispatcher.attachLane(view, port1, { caller: { ...ROOT_CALLER, contextKey: 1 }, park })
    return view.laneId
  }
  return { time, table, rows, source, text, attach, dispatcher }
}

async function activity(lane: SharedArrayBuffer, expected: number) {
  const words = new Int32Array(lane)
  const deadline = performance.now() + 10000
  while (Atomics.load(words, ParkLaneWord.ACTIVITY) !== expected && performance.now() < deadline)
    await Bun.sleep(1)
  expect(Atomics.load(words, ParkLaneWord.ACTIVITY)).toBe(expected)
}

test("a held network reply, busy loop and blocked ring contribute zero, one and zero runnable tasks", async () => {
  const m = await machine()
  const lane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const laneId = m.attach(lane)
  const ring = createRing()
  const worker = new Worker(new URL("./fixtures/procfs-network-wait.ts", import.meta.url))
  const response = Promise.withResolvers<SharedArrayBuffer>()
  worker.onmessage = (event) => response.resolve(event.data)
  worker.onerror = (event) => response.reject(event.error)
  const release = () => Atomics.store(m.time, 1, 1)
  cleanup.push(() => {
    release()
    new RingReader(ring).wake()
    return worker.terminate()
  })
  worker.postMessage({ time: m.time, laneId, lane, ring })
  const reply = new Int32Array(await response.promise)
  await activity(lane, -laneId)
  Atomics.store(m.time, 0, 5000)
  expect(await m.text("loadavg")).toBe("0.00 0.00 0.00 0/1 1\n")
  expect(await m.text("stat")).toContain("\nprocs_running 0\n")
  Atomics.store(reply, TcpReplyCell.Done, TcpReplyDone.Ready)
  Atomics.notify(reply, TcpReplyCell.Done)
  await activity(lane, laneId)
  Atomics.store(m.time, 0, 10000)
  expect(await m.text("loadavg")).toBe("0.08 0.02 0.01 1/1 1\n")
  expect(await m.text("stat")).toContain("\nprocs_running 1\n")
  release()
  await activity(lane, -laneId)
  Atomics.store(m.time, 0, 15000)
  expect(await m.text("loadavg")).toBe("0.07 0.02 0.00 0/1 1\n")
  new RingReader(ring).wake()
  await activity(lane, IMAGE_INACTIVE)
  expect(Atomics.load(parkLaneUserTicks(lane), 0)).toBe(500)
}, 30000)

test("two runnable siblings count twice while aliases, short words and retired lanes do not", async () => {
  const m = await machine()
  m.attach()
  m.attach(new SharedArrayBuffer(4))
  const first = new SharedArrayBuffer(PARK_LANE_BYTES)
  const second = new SharedArrayBuffer(PARK_LANE_BYTES)
  const a = m.attach(first)
  const b = m.attach(second)
  m.attach(structuredClone(first))
  Atomics.store(new Int32Array(first), ParkLaneWord.ACTIVITY, a)
  Atomics.store(new Int32Array(second), ParkLaneWord.ACTIVITY, b)
  expect(m.source.taskCounts()).toEqual({ running: 2, tasks: 2 })
  expect(await m.text("loadavg")).toContain(" 2/2 1\n")
  m.rows.setRunState(m.rows.root, RunState.STOPPED)
  expect(m.source.taskCounts()).toEqual({ running: 0, tasks: 2 })
  m.rows.setRunState(m.rows.root, RunState.RUNNING)
  await m.dispatcher.detachLaneSettled(a)
  expect(m.source.taskCounts()).toEqual({ running: 1, tasks: 1 })
  m.rows.exit(m.rows.root)
  expect(m.source.taskCounts()).toEqual({ running: 0, tasks: 1 })
  await m.table.exitProcess(1)
  expect(m.dispatcher.executionCounts().size).toBe(0)
})
